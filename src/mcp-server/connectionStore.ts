import { installAdapter, isAdapterInstalled } from '../adapters/adapterManager';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { AgentAccessMode, ConnectionConfig, ConnectionFolder, StandaloneMcpSettings } from '../types/connection';
import { agentAccessError, isAgentOpAllowed, parseAgentAccess, resolveAgentAccess, type AgentOp } from '../mcp/agentAccess';
import { DatabaseDriver } from '../types/driver';
import { createDriver } from '../drivers';
import { AnonymizationPolicy, resolveAnonymizationPolicy } from '../mcp/anonymizer';

const USER_CONFIG_DIR = path.join(os.homedir(), '.viewstor');
const USER_CONFIG_FILE = path.join(USER_CONFIG_DIR, 'connections.json');
const PROJECT_CONFIG_FILE = '.vscode/viewstor.json';
type FileSnapshot = fs.BigIntStats | null | undefined;
const statOptions = { bigint: true, throwIfNoEntry: false } as const;

export const reloadAccessRequired = { error: 'Connection settings changed. Reload connections and try again.', kind: 'reload_required' };

interface ConfigData {
  connections: ConnectionConfig[];
  folders?: ConnectionFolder[];
  settings?: StandaloneMcpSettings;
  [key: string]: unknown;
}

export class ConnectionStore {
  private connections = new Map<string, ConnectionConfig>();
  private folders = new Map<string, ConnectionFolder>();
  private drivers = new Map<string, DatabaseDriver>();
  private dbDrivers = new Map<string, DatabaseDriver>();
  private dbDriverLocks = new Map<string, Promise<DatabaseDriver>>();
  private settings: StandaloneMcpSettings = {};
  private generation = 0;
  private listingVersion = 0;
  private listDependsOnProject = false;

  get versionOfConnectionList(): number {
    return this.listingVersion;
  }
  private userConfigSnapshot: FileSnapshot;
  private projectConfigSnapshot: FileSnapshot;
  private readonly projectFile = path.join(process.cwd(), PROJECT_CONFIG_FILE);
  private defaultAgentAccess: AgentAccessMode = 'full';

  constructor() {
    this.reload();
  }

  reload() {
    this.listingVersion++;
    this.connections.clear();
    this.folders.clear();
    this.settings = {};
    this.userConfigSnapshot = this.loadFile(USER_CONFIG_FILE, 'user');
    this.projectConfigSnapshot = this.loadFile(this.projectFile, 'project');
    this.listDependsOnProject = this.getAll().some(config => !isPersonalWithoutFolder(config));
    const value = this.settings.defaultAgentAccess;
    this.defaultAgentAccess = value === undefined ? 'full' : parseAgentAccess(value);
  }

  getSettings(): StandaloneMcpSettings {
    return this.settings;
  }

  private loadFile(filePath: string, scope: 'user' | 'project'): FileSnapshot {
    try {
      const before = fs.statSync(filePath, statOptions);
      if (!before) return null;
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!isRecord(parsed) || !validEntries(parsed.connections) || !validEntries(parsed.folders) ||
          (scope === 'user' && parsed.settings !== undefined && !isRecord(parsed.settings))) return undefined;
      const data = parsed as ConfigData;
      const after = fs.statSync(filePath, { bigint: true });
      if (!sameFileVersion(before, after)) return undefined;

      for (const config of data.connections || []) {
        config.scope = scope;
        if (!this.connections.has(config.id)) this.connections.set(config.id, config);
      }
      for (const folder of data.folders || []) {
        folder.scope = scope;
        if (!this.folders.has(folder.id)) this.folders.set(folder.id, folder);
      }
      if (scope === 'user' && data.settings) this.settings = { ...data.settings };
      return after;
    } catch {
      return undefined;
    }
  }

  /** Writes still require a readable user file with explicit authorization. */
  isUserConfigCurrent(): boolean {
    return !!this.userConfigSnapshot && isFileCurrent(USER_CONFIG_FILE, this.userConfigSnapshot);
  }

  isAccessConfigCurrent(): boolean {
    return isFileCurrent(USER_CONFIG_FILE, this.userConfigSnapshot) &&
      isFileCurrent(this.projectFile, this.projectConfigSnapshot);
  }

  isListAccessCurrent(): boolean {
    return this.isScopedAccessCurrent(this.listDependsOnProject);
  }

  isConnectionAccessCurrent(config: ConnectionConfig | undefined): boolean {
    return this.isScopedAccessCurrent(!config || !isPersonalWithoutFolder(config));
  }

  private isScopedAccessCurrent(dependsOnProject: boolean): boolean {
    // A personal connection without folder ancestry takes policy only from its user file.
    // Changes to a project are seen when it is explicitly reloaded.
    return this.projectConfigSnapshot !== undefined &&
      (dependsOnProject ? this.isAccessConfigCurrent() : isFileCurrent(USER_CONFIG_FILE, this.userConfigSnapshot));
  }

  getAgentAccess(id: string) {
    const config = this.connections.get(id);
    return config ? resolveAgentAccess(config, fid => this.folders.get(fid), this.defaultAgentAccess) : 'none';
  }

  getAgentAccessError(id: string, operation: AgentOp) {
    return agentAccessError(this.getAgentAccess(id), operation);
  }

  getVisibleConnections() {
    return this.getAll().flatMap(config => {
      const access = this.getAgentAccess(config.id);
      return isAgentOpAllowed(access, 'list') ? [{ config, access }] : [];
    });
  }

  getFolder(id: string): ConnectionFolder | undefined {
    return this.folders.get(id);
  }

  /** Resolve the effective anonymization policy for a connection. */
  getAnonymizationPolicy(id: string): AnonymizationPolicy {
    const config = this.connections.get(id);
    if (!config) return { mode: 'off', strategy: 'hash' };
    return resolveAnonymizationPolicy(config, fid => this.folders.get(fid));
  }

  getAll(): ConnectionConfig[] {
    return Array.from(this.connections.values());
  }

  get(id: string): ConnectionConfig | undefined {
    return this.connections.get(id);
  }

  getDriver(id: string): DatabaseDriver | undefined {
    return this.drivers.get(id);
  }

  async connect(id: string): Promise<DatabaseDriver> {
    const existing = this.drivers.get(id);
    if (existing) return existing;

    const config = this.connections.get(id);
    if (!config) throw new Error(`Connection "${id}" not found`);

    const generation = this.generation;
    if (!isAdapterInstalled(config.type)) {
      await installAdapter(config.type);
      if (generation !== this.generation || this.connections.get(id) !== config) {
        throw new Error('Connection changed while installing adapter.');
      }
    }
    const driver = createDriver(config.type);
    await driver.connect(config);
    if (generation !== this.generation || this.connections.get(id) !== config) {
      await driver.disconnect();
      throw new Error('Connection changed while connecting. Submit the query again.');
    }
    this.drivers.set(id, driver);
    this.listingVersion++;
    return driver;
  }

  async ensureDriver(id: string): Promise<DatabaseDriver> {
    return this.drivers.get(id) || this.connect(id);
  }

  /**
   * Get a driver for a specific database on the same server as an existing connection.
   * Reuses the connection's host/user/password/ssl to avoid re-entering credentials.
   * If database matches the connection's primary database, returns the primary driver.
   */
  async ensureDriverForDatabase(id: string, database: string): Promise<DatabaseDriver> {
    const config = this.connections.get(id);
    if (!config) throw new Error(`Connection "${id}" not found`);

    if (config.database === database) {
      return this.ensureDriver(id);
    }

    const generation = this.generation;
    const cacheKey = `${id}:${database}`;
    const cached = this.dbDrivers.get(cacheKey);
    if (cached) {
      const connected = await cached.ping().catch(() => false);
      if (generation !== this.generation || this.connections.get(id) !== config) {
        throw new Error('Connection changed while connecting. Submit the query again.');
      }
      if (connected) return cached;
      this.dbDrivers.delete(cacheKey);
    }

    const inflight = this.dbDriverLocks.get(cacheKey);
    if (inflight) return inflight;

    const promise = (async () => {
      if (!isAdapterInstalled(config.type)) {
        await installAdapter(config.type);
        if (generation !== this.generation || this.connections.get(id) !== config) {
          throw new Error('Connection changed while installing adapter.');
        }
      }
      const driver = createDriver(config.type);
      await driver.connect({ ...config, database });
      if (generation !== this.generation || this.connections.get(id) !== config) {
        await driver.disconnect();
        throw new Error('Connection changed while connecting. Submit the query again.');
      }
      this.dbDrivers.set(cacheKey, driver);
      return driver;
    })();
    this.dbDriverLocks.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (this.dbDriverLocks.get(cacheKey) === promise) this.dbDriverLocks.delete(cacheKey);
    }
  }

  async add(config: ConnectionConfig): Promise<void> {
    const project = config.scope === 'project';
    const targetFile = project ? this.projectFile : USER_CONFIG_FILE;
    const snapshot = project ? this.projectConfigSnapshot : this.userConfigSnapshot;
    const before = fs.statSync(targetFile, statOptions) ?? null;
    const updateSnapshot = isFileCurrent(targetFile, snapshot);

    // The process may have been running while VS Code or another MCP client changed
    // the file. Merge into a fresh snapshot instead of serializing our stale Map.
    let existing: ConfigData = { connections: [] };
    if (fs.existsSync(targetFile)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid connection config: ${targetFile}`);
      }
      const data = parsed as Partial<ConfigData>;
      if (data.connections !== undefined && !Array.isArray(data.connections)) {
        throw new Error(`Invalid connections array: ${targetFile}`);
      }
      existing = { ...data, connections: data.connections || [] };
    }

    let persisted = config;
    if (project) {
      const { password, ...withoutPassword } = config;
      persisted = withoutPassword;
    }
    existing.connections = [
      ...existing.connections.filter(item => item.id !== config.id),
      persisted,
    ];

    if (!isFileCurrent(targetFile, before)) throw new Error('Connection file changed before saving. Reload connections and try again.');
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const serialized = JSON.stringify(existing, null, 2);
    fs.writeFileSync(targetFile, serialized, 'utf8');
    // A failed write must not expose a connection that was never persisted.
    this.connections.set(config.id, config);
    this.listingVersion++;
    if (!isPersonalWithoutFolder(config)) this.listDependsOnProject = true;
    if (updateSnapshot) {
      const next = fs.statSync(targetFile, statOptions);
      const stable = next && fs.readFileSync(targetFile, 'utf8') === serialized &&
        isFileCurrent(targetFile, next) ? next : undefined;
      if (project) this.projectConfigSnapshot = stable;
      else this.userConfigSnapshot = stable;
    }
  }

  async disconnectAll() {
    this.generation++;
    this.listingVersion++;
    const drivers = [...this.drivers.values(), ...this.dbDrivers.values()];
    this.drivers.clear();
    this.dbDrivers.clear();
    this.dbDriverLocks.clear();
    await Promise.allSettled(drivers.map(driver => driver.disconnect()));
  }
}

function sameFileVersion(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function isFileCurrent(file: string, snapshot: FileSnapshot): boolean {
  if (snapshot === undefined) return false;
  try {
    const current = fs.statSync(file, statOptions);
    if (!current || !snapshot) return !current && snapshot === null;
    return sameFileVersion(current, snapshot);
  } catch {
    return false;
  }
}

function isPersonalWithoutFolder(config: ConnectionConfig): boolean {
  return config.scope === 'user' && !config.folderId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validEntries(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) &&
    value.every(entry => isRecord(entry) && typeof entry.id === 'string'));
}
