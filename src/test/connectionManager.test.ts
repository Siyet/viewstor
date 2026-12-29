/**
 * Unit tests for ConnectionManager — connection CRUD, lifecycle,
 * folder management, color/readonly inheritance, driver caching, dispose.
 */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// vi.hoisted runs before vi.mock hoisting, so shared state is available in mock factories
const {
  globalStateStore,
  mockGlobalState,
  watcherListeners,
  mockFileSystemWatcher,
  readFileHolder,
  writtenProjectFile,
  writeDelay,
  readDelay,
} = vi.hoisted(() => {
  const globalStateStore = new Map<string, unknown>();
  const mockGlobalState = {
    get: (key: string, defaultValue?: unknown) => globalStateStore.get(key) ?? defaultValue,
    update: async (key: string, value: unknown) => { globalStateStore.set(key, value); },
  };

  const watcherListeners = {
    onChange: [] as Array<() => void>,
    onCreate: [] as Array<() => void>,
    onDelete: [] as Array<() => void>,
  };

  const mockFileSystemWatcher = {
    onDidChange: (listener: () => void) => {
      watcherListeners.onChange.push(listener);
      return { dispose: () => {} };
    },
    onDidCreate: (listener: () => void) => {
      watcherListeners.onCreate.push(listener);
      return { dispose: () => {} };
    },
    onDidDelete: (listener: () => void) => {
      watcherListeners.onDelete.push(listener);
      return { dispose: () => {} };
    },
    dispose: () => {},
  };

  const readFileHolder = { result: null as Uint8Array | null };
  const writtenProjectFile = { last: null as string | null };
  // Lets one test hold back individual writeFile() completions, to check that
  // overlapping saves can't land on disk out of the order they were issued.
  const writeDelay = { forContent: null as ((content: string) => Promise<void> | undefined) | null };
  // Same idea for reads, so a test can hold a guard-check read open across a save.
  const readDelay = { gate: null as (() => Promise<void> | undefined) | null };

  return { globalStateStore, mockGlobalState, watcherListeners, mockFileSystemWatcher, readFileHolder, writtenProjectFile, writeDelay, readDelay };
});

function createFreshMockDriver() {
  return {
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    ping: vi.fn(async () => true),
    execute: vi.fn(async () => ({ columns: [], rows: [] })),
    getSchema: vi.fn(async () => []),
    getTableInfo: vi.fn(async () => ({ columns: [] })),
    getTableData: vi.fn(async () => ({ columns: [], rows: [] })),
  };
}

vi.mock('vscode', () => {
  const mockWorkspaceFolderUri = { fsPath: '/workspace', toString: () => 'file:///workspace' };
  const mockFileUri = {
    fsPath: '/workspace/.vscode/viewstor.json',
    toString: () => 'file:///workspace/.vscode/viewstor.json',
  };

  return {
    CancellationError: class extends Error {},
    l10n: { t: (text: string) => text },
    window: { showInformationMessage: vi.fn() },
    EventEmitter: class {
      private listeners: Array<(...args: unknown[]) => void> = [];
      event = (listener: (...args: unknown[]) => void) => {
        this.listeners.push(listener);
        return { dispose: () => { this.listeners = this.listeners.filter(item => item !== listener); } };
      };
      fire(...args: unknown[]) {
        for (const listener of this.listeners) listener(...args);
      }
      dispose() { this.listeners = []; }
    },
    Uri: {
      joinPath: () => mockFileUri,
      file: (filePath: string) => ({ fsPath: filePath }),
    },
    RelativePattern: class {
      constructor(public base: unknown, public pattern: string) {}
    },
    workspace: {
      workspaceFolders: [{ uri: mockWorkspaceFolderUri }],
      fs: {
        readFile: async () => {
          // Snapshot first, like a real read: a write that lands while this call is
          // in flight doesn't retroactively change what it returns.
          const snapshot = readFileHolder.result;
          await readDelay.gate?.();
          if (snapshot) return snapshot;
          throw new Error('File not found');
        },
        writeFile: async (_uri: unknown, content: Uint8Array) => {
          const text = Buffer.from(content).toString('utf8');
          await writeDelay.forContent?.(text);
          writtenProjectFile.last = text;
        },
      },
      createFileSystemWatcher: () => mockFileSystemWatcher,
      getConfiguration: (_section?: string) => ({
        get: (_key: string) => undefined,
      }),
    },
  };
});

// createDriver mock — factory returns vi.fn() spies so individual tests can override with mockReturnValueOnce
vi.mock('../drivers', () => ({
  createDriver: vi.fn(() => ({
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    ping: vi.fn(async () => true),
    execute: vi.fn(async () => ({ columns: [], rows: [] })),
    getSchema: vi.fn(async () => []),
    getTableInfo: vi.fn(async () => ({ columns: [] })),
    getTableData: vi.fn(async () => ({ columns: [], rows: [] })),
  })),
}));

vi.mock('fs', () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => '{}'),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

import * as vscode from 'vscode';
import * as adapterManager from '../adapters/adapterManager';
import { connectAgentDriver } from '../mcp/queryApproval';
import { ConnectionManager } from '../connections/connectionManager';
import { ConnectionConfig } from '../types/connection';
import { createDriver } from '../drivers';
import * as fs from 'fs';

// --- Helpers ---

function makeConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'test-conn-1',
    name: 'Test PG',
    type: 'postgresql',
    host: 'localhost',
    port: 5432,
    database: 'testdb',
    ...overrides,
  };
}

function makeContext() {
  return {
    globalState: mockGlobalState,
    subscriptions: [],
  } as never;
}

function createManager(): ConnectionManager {
  return new ConnectionManager(makeContext());
}

// --- Test suites ---

beforeEach(() => {
  globalStateStore.clear();
  readFileHolder.result = null;
  writtenProjectFile.last = null;
  writeDelay.forContent = null;
  readDelay.gate = null;
  watcherListeners.onChange = [];
  watcherListeners.onCreate = [];
  watcherListeners.onDelete = [];
  vi.clearAllMocks();
  (fs.existsSync as Mock).mockReturnValue(false);
});

describe('ConnectionManager', () => {
  // -----------------------------------------------------------------------
  // Loading from globalState
  // -----------------------------------------------------------------------
  describe('loadConnections / loadFolders', () => {
    it('loads connections from globalState and sets scope to \'user\'', () => {
      const stored = [makeConfig({ id: 'stored-1', scope: undefined as unknown as 'user' })];
      globalStateStore.set('viewstor.connections', stored);

      const manager = createManager();
      const all = manager.getAll();

      expect(all).toHaveLength(1);
      expect(all[0].config.id).toBe('stored-1');
      expect(all[0].config.scope).toBe('user');
      expect(all[0].connected).toBe(false);
    });

    it('loads folders from globalState and sets scope to \'user\'', () => {
      const stored = [{ id: 'f1', name: 'Dev', sortOrder: 0 }];
      globalStateStore.set('viewstor.connectionFolders', stored);

      const manager = createManager();
      const folders = manager.getAllFolders();

      expect(folders).toHaveLength(1);
      expect(folders[0].name).toBe('Dev');
      expect(folders[0].scope).toBe('user');
    });

    it('returns empty arrays when globalState has no data', () => {
      const manager = createManager();
      expect(manager.getAll()).toHaveLength(0);
      expect(manager.getAllFolders()).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // User config file (~/.viewstor/connections.json)
  // -----------------------------------------------------------------------
  describe('loadUserConfigFile', () => {
    it('loads connections from user config file when it exists', () => {
      const fileConnections = [makeConfig({ id: 'file-conn' })];
      (fs.existsSync as Mock).mockReturnValue(true);
      (fs.readFileSync as Mock).mockReturnValue(
        JSON.stringify({ connections: fileConnections, folders: [] })
      );

      const manager = createManager();
      const conn = manager.get('file-conn');

      expect(conn).toBeDefined();
      expect(conn!.config.scope).toBe('user');
    });

    it('does not overwrite existing connections with same id', () => {
      const existing = makeConfig({ id: 'dup-id', name: 'GlobalState Version' });
      globalStateStore.set('viewstor.connections', [existing]);

      const fileConnections = [makeConfig({ id: 'dup-id', name: 'File Version' })];
      (fs.existsSync as Mock).mockReturnValue(true);
      (fs.readFileSync as Mock).mockReturnValue(
        JSON.stringify({ connections: fileConnections, folders: [] })
      );

      const manager = createManager();
      expect(manager.get('dup-id')!.config.name).toBe('GlobalState Version');
    });

    it('handles missing config file gracefully', () => {
      (fs.existsSync as Mock).mockReturnValue(false);
      const manager = createManager();
      expect(manager.getAll()).toHaveLength(0);
    });

    it('handles invalid JSON gracefully', () => {
      (fs.existsSync as Mock).mockReturnValue(true);
      (fs.readFileSync as Mock).mockReturnValue('not valid json {{');
      // Should not throw
      const manager = createManager();
      expect(manager.getAll()).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Project data (.vscode/viewstor.json)
  // -----------------------------------------------------------------------
  describe('loadProjectData', () => {
    it('loads project connections and folders from workspace file', async () => {
      const projectData = {
        connections: [makeConfig({ id: 'proj-conn', name: 'Project DB' })],
        folders: [{ id: 'proj-f1', name: 'Project Folder', sortOrder: 0 }],
      };
      readFileHolder.result = Buffer.from(JSON.stringify(projectData), 'utf8');

      const manager = createManager();
      await vi.waitFor(() => {
        expect(manager.get('proj-conn')).toBeDefined();
      });

      expect(manager.get('proj-conn')!.config.scope).toBe('project');
      expect(manager.getFolder('proj-f1')!.scope).toBe('project');
    });

    it('does not overwrite existing connections from globalState', async () => {
      const existing = makeConfig({ id: 'shared-id', name: 'User Version' });
      globalStateStore.set('viewstor.connections', [existing]);

      const projectData = {
        connections: [makeConfig({ id: 'shared-id', name: 'Project Version' })],
        folders: [],
      };
      readFileHolder.result = Buffer.from(JSON.stringify(projectData), 'utf8');

      const manager = createManager();
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(manager.get('shared-id')!.config.name).toBe('User Version');
    });
  });

  describe('saveProjectData — secret stripping', () => {
    it('strips the DB password and every SSH/proxy secret on every hop before writing the project file', async () => {
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-secret',
        scope: 'project',
        password: 'db-secret',
        proxy: {
          type: 'ssh',
          sshHost: 'bastion.example.com',
          sshUsername: 'u1',
          sshPassword: 'hop1-secret',
          sshPrivateKey: 'hop1-key',
          sshPassphrase: 'hop1-passphrase',
          sshHops: [{
            host: 'internal.example.com',
            username: 'u2',
            password: 'hop2-secret',
            privateKey: 'hop2-key',
            passphrase: 'hop2-passphrase',
          }],
        },
      }));

      expect(writtenProjectFile.last).not.toBeNull();
      const written = JSON.parse(writtenProjectFile.last!);
      const savedConn = written.connections.find((c: { id: string }) => c.id === 'proj-secret');

      expect(savedConn.password).toBeUndefined();
      expect(savedConn.proxy.sshUsername).toBe('u1'); // non-secret fields survive
      expect(savedConn.proxy.sshPassword).toBeUndefined();
      expect(savedConn.proxy.sshPrivateKey).toBeUndefined();
      expect(savedConn.proxy.sshPassphrase).toBeUndefined();
      expect(savedConn.proxy.sshHops[0].host).toBe('internal.example.com'); // non-secret fields survive
      expect(savedConn.proxy.sshHops[0].password).toBeUndefined();
      expect(savedConn.proxy.sshHops[0].privateKey).toBeUndefined();
      expect(savedConn.proxy.sshHops[0].passphrase).toBeUndefined();

      // None of the secret values appear anywhere in the written file, under any key.
      expect(writtenProjectFile.last).not.toContain('db-secret');
      expect(writtenProjectFile.last).not.toContain('hop1-secret');
      expect(writtenProjectFile.last).not.toContain('hop1-key');
      expect(writtenProjectFile.last).not.toContain('hop1-passphrase');
      expect(writtenProjectFile.last).not.toContain('hop2-secret');
      expect(writtenProjectFile.last).not.toContain('hop2-key');
      expect(writtenProjectFile.last).not.toContain('hop2-passphrase');
    });
  });

  // -----------------------------------------------------------------------
  // Connection CRUD
  // -----------------------------------------------------------------------
  describe('connection CRUD', () => {
    it('add() stores connection and fires onDidChange', async () => {
      const manager = createManager();
      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      const config = makeConfig({ id: 'new-1' });
      await manager.add(config);

      expect(manager.get('new-1')).toBeDefined();
      expect(manager.get('new-1')!.connected).toBe(false);
      expect(changeHandler).toHaveBeenCalled();
      // Verify persisted to globalState
      const saved = globalStateStore.get('viewstor.connections') as ConnectionConfig[];
      expect(saved.some(conn => conn.id === 'new-1')).toBe(true);
    });

    it('getAll() returns all connections', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'a' }));
      await manager.add(makeConfig({ id: 'b' }));

      expect(manager.getAll()).toHaveLength(2);
    });

    it('get() returns undefined for nonexistent id', () => {
      const manager = createManager();
      expect(manager.get('nonexistent')).toBeUndefined();
    });

    it('update() replaces config, disconnects if connected, and fires change', async () => {
      const manager = createManager();
      const config = makeConfig({ id: 'upd-1', name: 'Original' });
      await manager.add(config);
      await manager.connect('upd-1');

      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      await manager.update(makeConfig({ id: 'upd-1', name: 'Updated' }));

      expect(manager.get('upd-1')!.config.name).toBe('Updated');
      expect(manager.get('upd-1')!.connected).toBe(false);
      expect(changeHandler).toHaveBeenCalled();
    });

    it('update() works on disconnected connection without errors', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'upd-2' }));
      await manager.update(makeConfig({ id: 'upd-2', name: 'New Name' }));

      expect(manager.get('upd-2')!.config.name).toBe('New Name');
    });

    it('remove() deletes connection, disconnects if connected, fires change', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'rm-1' }));
      await manager.connect('rm-1');

      const driver = manager.getDriver('rm-1')!;
      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      await manager.remove('rm-1');

      expect(manager.get('rm-1')).toBeUndefined();
      expect(driver.disconnect).toHaveBeenCalled();
      expect(changeHandler).toHaveBeenCalled();
    });

    it('remove() persists deletion to globalState', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'rm-2' }));
      await manager.remove('rm-2');

      const savedConnections = globalStateStore.get('viewstor.connections') as ConnectionConfig[];
      expect(savedConnections.find(conn => conn.id === 'rm-2')).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // Connection lifecycle (connect, disconnect)
  // -----------------------------------------------------------------------
  describe('connection lifecycle', () => {
    it('connect() creates driver, connects, sets connected=true', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'lc-1' }));

      await manager.connect('lc-1');

      expect(manager.get('lc-1')!.connected).toBe(true);
      expect(createDriver).toHaveBeenCalledWith('postgresql');
      expect(manager.getDriver('lc-1')).toBeDefined();
    });

    it('connect() fires onDidChange', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'lc-2' }));
      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      await manager.connect('lc-2');

      expect(changeHandler).toHaveBeenCalled();
    });

    it('connect() throws for nonexistent connection', async () => {
      const manager = createManager();
      await expect(manager.connect('ghost')).rejects.toThrow('not found');
    });

    it('disconnect() cleans up driver and sets connected=false', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'lc-3' }));
      await manager.connect('lc-3');

      const driver = manager.getDriver('lc-3')!;
      await manager.disconnect('lc-3');

      expect(manager.get('lc-3')!.connected).toBe(false);
      expect(driver.disconnect).toHaveBeenCalled();
      expect(manager.getDriver('lc-3')).toBeUndefined();
    });

    it('disconnect() cleans up cached multi-DB drivers', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'lc-4', database: 'maindb' }));
      await manager.connect('lc-4');

      // Create a multi-DB cached driver
      const dbDriver = await manager.getDriverForDatabase('lc-4', 'otherdb');
      await manager.disconnect('lc-4');

      // Multi-DB driver should have been disconnected
      expect(dbDriver.disconnect).toHaveBeenCalled();
    });

    it('disconnect() fires onDidChange', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'lc-5' }));
      await manager.connect('lc-5');
      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      await manager.disconnect('lc-5');

      expect(changeHandler).toHaveBeenCalled();
    });

    it('disconnect() is safe to call on already-disconnected connection', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'lc-6' }));

      // Should not throw
      await manager.disconnect('lc-6');
      expect(manager.get('lc-6')!.connected).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Multi-DB driver caching (getDriverForDatabase)
  // -----------------------------------------------------------------------
  describe('getDriverForDatabase', () => {
    it('offers the missing adapter before opening a secondary database or isolated Redis driver', async () => {
      const manager = createManager();
      const pg = makeConfig({ id: 'cold-pg' });
      const redis = makeConfig({ id: 'cold-redis', type: 'redis' });
      await manager.add(pg);
      await manager.add(redis);
      const installed = vi.spyOn(adapterManager, 'isAdapterInstalled').mockReturnValue(false);
      try {
        const before = vi.mocked(createDriver).mock.calls.length;
        await expect(manager.ensureDriver(pg.id, 'analytics')).rejects.toBeInstanceOf(vscode.CancellationError);
        await expect(manager.getSchemaForDatabase(pg.id, 'analytics')).rejects.toBeInstanceOf(vscode.CancellationError);
        await expect(connectAgentDriver(manager, redis, '1', '1')).rejects.toBeInstanceOf(vscode.CancellationError);
        expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(3);
        expect(createDriver).toHaveBeenCalledTimes(before);
      } finally {
        installed.mockRestore();
      }
    });

    it('does not open a driver if disconnected while the adapter prompt is open', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'stale' }));
      vi.mocked(vscode.window.showInformationMessage).mockImplementationOnce(async () => {
        await manager.disconnect('stale');
        return 'Install';
      });
      const installed = vi.spyOn(adapterManager, 'isAdapterInstalled').mockReturnValueOnce(false);
      try {
        const before = vi.mocked(createDriver).mock.calls.length;
        await expect(manager.ensureDriver('stale', 'analytics')).rejects.toThrow('Connection changed');
        expect(createDriver).toHaveBeenCalledTimes(before);
      } finally {
        installed.mockRestore();
      }
    });

    it('keeps the adapter in use until a secondary-only connection is disconnected', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'secondary' }));
      await manager.ensureDriver('secondary', 'analytics');
      expect(manager.isAdapterInUse('postgresql')).toBe(true);
      expect(manager.isAdapterInUse('redis')).toBe(false);
      await manager.disconnect('secondary');
      expect(manager.isAdapterInUse('postgresql')).toBe(false);
    });

    it('returns primary driver when requesting the main database', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'mdb-1', database: 'maindb' }));
      await manager.connect('mdb-1');

      const primaryDriver = manager.getDriver('mdb-1');
      const result = await manager.getDriverForDatabase('mdb-1', 'maindb');

      expect(result).toBe(primaryDriver);
    });

    it('creates and caches a new driver for a different database', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'mdb-2', database: 'maindb' }));
      await manager.connect('mdb-2');

      const initialCreateCount = (createDriver as Mock).mock.calls.length;
      const driver = await manager.getDriverForDatabase('mdb-2', 'analytics');

      expect((createDriver as Mock).mock.calls.length).toBe(initialCreateCount + 1);
      expect(driver.connect).toHaveBeenCalled();
    });

    it('reuses cached driver when ping succeeds', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'mdb-3', database: 'maindb' }));
      await manager.connect('mdb-3');

      const firstDriver = await manager.getDriverForDatabase('mdb-3', 'analytics');
      const createCountAfterFirst = (createDriver as Mock).mock.calls.length;

      const secondDriver = await manager.getDriverForDatabase('mdb-3', 'analytics');

      expect(secondDriver).toBe(firstDriver);
      expect((createDriver as Mock).mock.calls.length).toBe(createCountAfterFirst);
    });

    it('creates new driver when cached driver ping fails', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'mdb-4', database: 'maindb' }));
      await manager.connect('mdb-4');

      const firstDriver = await manager.getDriverForDatabase('mdb-4', 'analytics');
      // Make ping fail on the cached driver
      (firstDriver.ping as Mock).mockRejectedValueOnce(new Error('connection lost'));

      const secondDriver = await manager.getDriverForDatabase('mdb-4', 'analytics');

      expect(secondDriver).not.toBe(firstDriver);
      expect(secondDriver.connect).toHaveBeenCalled();
    });

    it('throws for nonexistent connection', async () => {
      const manager = createManager();
      await expect(manager.getDriverForDatabase('ghost', 'db')).rejects.toThrow('Connection not found');
    });
  });

  describe('ensureDriver', () => {
    it('reconnects a disconnected connection before returning its primary driver', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'ensure-1' }));

      const driver = await manager.ensureDriver('ensure-1');

      expect(driver).toBe(manager.getDriver('ensure-1'));
      expect(manager.get('ensure-1')?.connected).toBe(true);
      expect(driver.connect).toHaveBeenCalledOnce();
    });

    it('reuses an existing primary driver without reconnecting', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'ensure-2' }));
      await manager.connect('ensure-2');
      const existing = manager.getDriver('ensure-2')!;

      const driver = await manager.ensureDriver('ensure-2');

      expect(driver).toBe(existing);
      expect(existing.connect).toHaveBeenCalledOnce();
    });

    it('shares one reconnect across concurrent callers', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'ensure-concurrent' }));

      const [left, right] = await Promise.all([
        manager.ensureDriver('ensure-concurrent'),
        manager.ensureDriver('ensure-concurrent'),
      ]);

      expect(left).toBe(right);
      expect((createDriver as Mock).mock.calls).toHaveLength(1);
      expect(left.connect).toHaveBeenCalledOnce();
    });

    it('throws for an unknown connection', async () => {
      const manager = createManager();
      await expect(manager.ensureDriver('ghost')).rejects.toThrow('Connection not found');
    });
  });

  // -----------------------------------------------------------------------
  // testConnection
  // -----------------------------------------------------------------------
  describe('testConnection', () => {
    it('returns true when ping succeeds', async () => {
      const manager = createManager();
      const result = await manager.testConnection(makeConfig());

      expect(result).toBe(true);
      expect(createDriver).toHaveBeenCalledWith('postgresql');
    });

    it.each(['connect', 'ping'] as const)('preserves the %s error if cleanup also fails', async stage => {
      const driver = createFreshMockDriver();
      const failure = new Error('ECONNREFUSED');
      (driver[stage] as Mock).mockRejectedValueOnce(failure);
      (driver.disconnect as Mock).mockRejectedValueOnce(new Error('cleanup failed'));
      (createDriver as Mock).mockReturnValueOnce(driver);

      await expect(createManager().testConnection(makeConfig())).rejects.toBe(failure);
      expect(driver.disconnect).toHaveBeenCalledOnce();
    });

    it('disconnects after an unsuccessful ping', async () => {
      const driver = createFreshMockDriver();
      (driver.ping as Mock).mockResolvedValueOnce(false);
      (createDriver as Mock).mockReturnValueOnce(driver);

      await expect(createManager().testConnection(makeConfig())).resolves.toBe(false);
      expect(driver.disconnect).toHaveBeenCalledOnce();
    });

    it('disconnects driver after successful test', async () => {
      const testDriver = createFreshMockDriver();
      (createDriver as Mock).mockReturnValueOnce(testDriver);

      const manager = createManager();
      await manager.testConnection(makeConfig());

      expect(testDriver.disconnect).toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Folder management
  // -----------------------------------------------------------------------
  describe('folder CRUD', () => {
    it('addFolder() creates folder with generated id and fires change', async () => {
      const manager = createManager();
      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      const folder = await manager.addFolder('Production', '#ff0000', true);

      expect(folder.name).toBe('Production');
      expect(folder.color).toBe('#ff0000');
      expect(folder.readonly).toBe(true);
      expect(folder.id).toBeTruthy();
      expect(manager.getFolder(folder.id)).toBe(folder);
      expect(changeHandler).toHaveBeenCalled();
    });

    it('addFolder() with parentFolderId creates nested folder', async () => {
      const manager = createManager();
      const parent = await manager.addFolder('Parent');
      const child = await manager.addFolder('Child', undefined, undefined, parent.id);

      expect(child.parentFolderId).toBe(parent.id);
    });

    it('getAllFolders() returns folders sorted by sortOrder', async () => {
      const manager = createManager();
      const folderB = await manager.addFolder('B');
      const folderA = await manager.addFolder('A');
      await manager.updateFolder(folderA.id, { sortOrder: 0 });
      await manager.updateFolder(folderB.id, { sortOrder: 1 });

      const folders = manager.getAllFolders();
      expect(folders[0].name).toBe('A');
      expect(folders[1].name).toBe('B');
    });

    it('updateFolder() modifies folder properties', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('Old Name');
      await manager.updateFolder(folder.id, { name: 'New Name', color: '#00ff00' });

      expect(manager.getFolder(folder.id)!.name).toBe('New Name');
      expect(manager.getFolder(folder.id)!.color).toBe('#00ff00');
    });

    it('updateFolder() is no-op for nonexistent folder', async () => {
      const manager = createManager();
      // Should not throw
      await manager.updateFolder('nonexistent', { name: 'Whatever' });
    });

    it('removeFolder() reparents child folders to deleted folder\'s parent', async () => {
      const manager = createManager();
      const grandparent = await manager.addFolder('Grandparent');
      const parent = await manager.addFolder('Parent', undefined, undefined, grandparent.id);
      const child = await manager.addFolder('Child', undefined, undefined, parent.id);

      await manager.removeFolder(parent.id);

      expect(manager.getFolder(parent.id)).toBeUndefined();
      expect(manager.getFolder(child.id)!.parentFolderId).toBe(grandparent.id);
    });

    it('removeFolder() reparents connections to deleted folder\'s parent', async () => {
      const manager = createManager();
      const parent = await manager.addFolder('Root');
      const child = await manager.addFolder('Child', undefined, undefined, parent.id);

      await manager.add(makeConfig({ id: 'conn-in-child', folderId: child.id }));
      await manager.removeFolder(child.id);

      expect(manager.get('conn-in-child')!.config.folderId).toBe(parent.id);
    });

    it('removeFolder() reparents to undefined when deleted folder has no parent', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('TopLevel');
      const child = await manager.addFolder('ChildFolder', undefined, undefined, folder.id);
      await manager.add(makeConfig({ id: 'conn-orphan', folderId: folder.id }));

      await manager.removeFolder(folder.id);

      expect(manager.getFolder(child.id)!.parentFolderId).toBeUndefined();
      expect(manager.get('conn-orphan')!.config.folderId).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // Circular nesting prevention (moveFolderToFolder)
  // -----------------------------------------------------------------------
  describe('moveFolderToFolder — circular nesting prevention', () => {
    it('allows valid move to unrelated folder', async () => {
      const manager = createManager();
      const folderA = await manager.addFolder('A');
      const folderB = await manager.addFolder('B');

      await manager.moveFolderToFolder(folderA.id, folderB.id);

      expect(manager.getFolder(folderA.id)!.parentFolderId).toBe(folderB.id);
    });

    it('prevents moving folder into its own child (direct cycle)', async () => {
      const manager = createManager();
      const parent = await manager.addFolder('Parent');
      const child = await manager.addFolder('Child', undefined, undefined, parent.id);

      await manager.moveFolderToFolder(parent.id, child.id);

      // Should not have changed — cycle prevented
      expect(manager.getFolder(parent.id)!.parentFolderId).toBeUndefined();
    });

    it('prevents moving folder into a deeply nested descendant', async () => {
      const manager = createManager();
      const level0 = await manager.addFolder('L0');
      const level1 = await manager.addFolder('L1', undefined, undefined, level0.id);
      const level2 = await manager.addFolder('L2', undefined, undefined, level1.id);

      // Try to move L0 into L2 — would create L0 -> L1 -> L2 -> L0
      await manager.moveFolderToFolder(level0.id, level2.id);

      expect(manager.getFolder(level0.id)!.parentFolderId).toBeUndefined();
    });

    it('allows moving folder to root (undefined parent)', async () => {
      const manager = createManager();
      const parent = await manager.addFolder('Parent');
      const child = await manager.addFolder('Child', undefined, undefined, parent.id);

      await manager.moveFolderToFolder(child.id, undefined);

      expect(manager.getFolder(child.id)!.parentFolderId).toBeUndefined();
    });

    it('fires onDidChange on valid move', async () => {
      const manager = createManager();
      const folderA = await manager.addFolder('A');
      const folderB = await manager.addFolder('B');
      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      await manager.moveFolderToFolder(folderA.id, folderB.id);

      expect(changeHandler).toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Color and readonly inheritance
  // -----------------------------------------------------------------------
  describe('getConnectionColor', () => {
    it('returns connection\'s own color when set', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'cc-1', color: '#ff0000' }));

      expect(manager.getConnectionColor('cc-1')).toBe('#ff0000');
    });

    it('falls back to folder color when connection has no color', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('Colored', '#00ff00');
      await manager.add(makeConfig({ id: 'cc-2', folderId: folder.id }));

      expect(manager.getConnectionColor('cc-2')).toBe('#00ff00');
    });

    it('returns undefined when neither connection nor folder has color', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('NoColor');
      await manager.add(makeConfig({ id: 'cc-3', folderId: folder.id }));

      expect(manager.getConnectionColor('cc-3')).toBeUndefined();
    });

    it('returns undefined for nonexistent connection', () => {
      const manager = createManager();
      expect(manager.getConnectionColor('ghost')).toBeUndefined();
    });

    it('prefers connection color over folder color', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('Blue', '#0000ff');
      await manager.add(makeConfig({ id: 'cc-4', color: '#ff0000', folderId: folder.id }));

      expect(manager.getConnectionColor('cc-4')).toBe('#ff0000');
    });
  });

  describe('isConnectionReadonly', () => {
    it('returns true when connection is readonly', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'ro-1', readonly: true }));

      expect(manager.isConnectionReadonly('ro-1')).toBe(true);
    });

    it('returns false when connection is explicitly not readonly', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('RO Folder', undefined, true);
      await manager.add(makeConfig({ id: 'ro-2', readonly: false, folderId: folder.id }));

      // Connection explicitly says readonly=false
      expect(manager.isConnectionReadonly('ro-2')).toBe(false);
    });

    it('falls back to folder readonly when connection has no setting', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('RO Folder', undefined, true);
      await manager.add(makeConfig({ id: 'ro-3', folderId: folder.id }));

      expect(manager.isConnectionReadonly('ro-3')).toBe(true);
    });

    it('returns false when neither connection nor folder is readonly', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'ro-4' }));

      expect(manager.isConnectionReadonly('ro-4')).toBe(false);
    });

    it('returns false for nonexistent connection', () => {
      const manager = createManager();
      expect(manager.isConnectionReadonly('ghost')).toBe(false);
    });
  });

  describe('getAgentAccess', () => {
    it('returns connection\'s own agentAccess when set', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'a1', agentAccess: 'schema-only' }));
      expect(manager.getAgentAccess('a1')).toBe('schema-only');
    });

    it('defaults to "full" when nothing overrides it', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'a2' }));
      expect(manager.getAgentAccess('a2')).toBe('full');
    });

    it('inherits from direct folder', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('Locked', undefined, false, undefined, { agentAccess: 'none' });
      await manager.add(makeConfig({ id: 'a3', folderId: folder.id }));
      expect(manager.getAgentAccess('a3')).toBe('none');
    });

    it('walks up the folder chain (grandparent wins when parent is unset)', async () => {
      const manager = createManager();
      const grand = await manager.addFolder('Grand', undefined, false, undefined, { agentAccess: 'schema-only' });
      const parent = await manager.addFolder('Parent', undefined, false, grand.id);
      await manager.add(makeConfig({ id: 'a4', folderId: parent.id }));
      expect(manager.getAgentAccess('a4')).toBe('schema-only');
    });

    it('connection override wins over folder', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('Locked', undefined, false, undefined, { agentAccess: 'none' });
      await manager.add(makeConfig({ id: 'a5', folderId: folder.id, agentAccess: 'full' }));
      expect(manager.getAgentAccess('a5')).toBe('full');
    });

    it('hides an unknown connection', () => {
      const manager = createManager();
      expect(manager.getAgentAccess('ghost')).toBe('none');
    });
  });

  // -----------------------------------------------------------------------
  // Additional operations
  // -----------------------------------------------------------------------
  describe('setConnectionColor', () => {
    it('updates connection color and fires change', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'sc-1' }));
      const changeHandler = vi.fn();
      manager.onDidChange(changeHandler);

      await manager.setConnectionColor('sc-1', '#abcdef');

      expect(manager.get('sc-1')!.config.color).toBe('#abcdef');
      expect(changeHandler).toHaveBeenCalled();
    });

    it('clears color when undefined is passed', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'sc-2', color: '#ff0000' }));

      await manager.setConnectionColor('sc-2', undefined);

      expect(manager.get('sc-2')!.config.color).toBeUndefined();
    });
  });

  describe('moveConnectionToFolder', () => {
    it('assigns connection to a folder and fires change', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('Target');
      await manager.add(makeConfig({ id: 'mcf-1' }));

      await manager.moveConnectionToFolder('mcf-1', folder.id);

      expect(manager.get('mcf-1')!.config.folderId).toBe(folder.id);
    });

    it('removes folder assignment when undefined is passed', async () => {
      const manager = createManager();
      const folder = await manager.addFolder('Source');
      await manager.add(makeConfig({ id: 'mcf-2', folderId: folder.id }));

      await manager.moveConnectionToFolder('mcf-2', undefined);

      expect(manager.get('mcf-2')!.config.folderId).toBeUndefined();
    });
  });

  describe('toggleHiddenSchema', () => {
    it('adds schema to hidden list', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'hs-1' }));

      await manager.toggleHiddenSchema('hs-1', 'mydb', 'pg_catalog');

      expect(manager.get('hs-1')!.config.hiddenSchemas).toEqual({ mydb: ['pg_catalog'] });
    });

    it('removes schema from hidden list on second toggle', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'hs-2' }));

      await manager.toggleHiddenSchema('hs-2', 'mydb', 'pg_catalog');
      await manager.toggleHiddenSchema('hs-2', 'mydb', 'pg_catalog');

      expect(manager.get('hs-2')!.config.hiddenSchemas!['mydb']).toEqual([]);
    });
  });

  describe('toggleHiddenDatabase', () => {
    it('adds database to hidden list', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'hd-1' }));

      await manager.toggleHiddenDatabase('hd-1', 'template0');

      expect(manager.get('hd-1')!.config.hiddenDatabases).toContain('template0');
    });

    it('removes database from hidden list on second toggle', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'hd-2' }));

      await manager.toggleHiddenDatabase('hd-2', 'template0');
      await manager.toggleHiddenDatabase('hd-2', 'template0');

      expect(manager.get('hd-2')!.config.hiddenDatabases).not.toContain('template0');
    });
  });

  // -----------------------------------------------------------------------
  // Saving behavior
  // -----------------------------------------------------------------------
  describe('persistence', () => {
    it('saves only user-scoped connections to globalState', async () => {
      const projectData = {
        connections: [makeConfig({ id: 'proj-only', scope: 'project' as const })],
        folders: [],
      };
      readFileHolder.result = Buffer.from(JSON.stringify(projectData), 'utf8');

      const manager = createManager();
      await vi.waitFor(() => {
        expect(manager.get('proj-only')).toBeDefined();
      });

      await manager.add(makeConfig({ id: 'user-only', scope: 'user' }));

      const savedToGlobalState = globalStateStore.get('viewstor.connections') as ConnectionConfig[];
      const ids = savedToGlobalState.map(conn => conn.id);
      expect(ids).toContain('user-only');
      expect(ids).not.toContain('proj-only');
    });

    it('writes user config file on connection save', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'ucf-1' }));

      expect(fs.writeFileSync).toHaveBeenCalled();
    });

    it('creates config directory if it does not exist', async () => {
      (fs.existsSync as Mock).mockReturnValue(false);
      const manager = createManager();
      await manager.add(makeConfig({ id: 'ucf-2' }));

      expect(fs.mkdirSync).toHaveBeenCalled();
    });

    it('preserves standalone settings, folders, and unknown keys on ordinary saves', async () => {
      const existing = {
        connections: [],
        settings: { allowAddConnection: 'off', futureSetting: 'keep' },
        folders: [{ id: 'folder-1', name: 'Keep me', sortOrder: 0 }],
        futureTopLevel: { enabled: true },
      };
      (fs.existsSync as Mock).mockReturnValue(true);
      (fs.readFileSync as Mock).mockReturnValue(JSON.stringify(existing));
      const manager = createManager();

      await manager.add(makeConfig({ id: 'ordinary-save' }));

      const calls = (fs.writeFileSync as Mock).mock.calls;
      const data = JSON.parse(calls[calls.length - 1][1] as string);
      expect(data.settings).toEqual(existing.settings);
      expect(data.folders).toEqual(existing.folders);
      expect(data.futureTopLevel).toEqual(existing.futureTopLevel);
      expect(data.connections[0].id).toBe('ordinary-save');
    });

    it('does not overwrite a manual JSON policy when the VS Code value is only a default', () => {
      const manager = createManager();
      expect(manager.syncStandaloneMcpSettings('allowAddConnection', undefined)).toBe(true);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('syncs an explicit global VS Code policy without dropping other keys', () => {
      (fs.existsSync as Mock).mockReturnValue(true);
      (fs.readFileSync as Mock).mockReturnValue(JSON.stringify({
        connections: [],
        settings: { allowAddConnection: 'restricted', futureSetting: 42 },
        futureTopLevel: 'keep',
      }));
      const manager = createManager();

      expect(manager.syncStandaloneMcpSettings('allowAddConnection', 'off')).toBe(true);

      const calls = (fs.writeFileSync as Mock).mock.calls;
      const data = JSON.parse(calls[calls.length - 1][1] as string);
      expect(data.settings).toEqual({ allowAddConnection: 'off', futureSetting: 42 });
      expect(data.futureTopLevel).toBe('keep');
    });

    it('reports a failed standalone policy write so the reset marker can be retained', () => {
      (fs.existsSync as Mock).mockReturnValue(true);
      (fs.readFileSync as Mock).mockReturnValue(JSON.stringify({ connections: [] }));
      (fs.writeFileSync as Mock).mockImplementationOnce(() => { throw new Error('disk full'); });
      const manager = createManager();

      expect(manager.syncStandaloneMcpSettings('allowAddConnection', 'unrestricted')).toBe(false);
    });

    it('persists agentCreated for project-scoped connections', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'agent-project', scope: 'project', agentCreated: true }));
      const data = JSON.parse(writtenProjectFile.last!);
      expect(data.connections[0].agentCreated).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // getSchemaForDatabase
  // -----------------------------------------------------------------------
  describe('getSchemaForDatabase', () => {
    it('creates temp driver, fetches schema, disconnects', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'sdb-1' }));

      const schemaDriver = createFreshMockDriver();
      (schemaDriver.getSchema as Mock).mockResolvedValueOnce([
        { name: 'public', type: 'schema', children: [] },
      ]);
      (createDriver as Mock).mockReturnValueOnce(schemaDriver);

      const schema = await manager.getSchemaForDatabase('sdb-1', 'otherdb');

      expect(schema).toHaveLength(1);
      expect(schemaDriver.connect).toHaveBeenCalled();
      expect(schemaDriver.disconnect).toHaveBeenCalled();
    });

    it('disconnects driver even when getSchema throws', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'sdb-2' }));

      const failDriver = createFreshMockDriver();
      (failDriver.getSchema as Mock).mockRejectedValueOnce(new Error('permission denied'));
      (createDriver as Mock).mockReturnValueOnce(failDriver);

      await expect(manager.getSchemaForDatabase('sdb-2', 'forbidden')).rejects.toThrow('permission denied');
      expect(failDriver.disconnect).toHaveBeenCalled();
    });

    it('throws for nonexistent connection', async () => {
      const manager = createManager();
      await expect(manager.getSchemaForDatabase('ghost', 'db')).rejects.toThrow('Connection not found');
    });
  });

  // -----------------------------------------------------------------------
  // File system watcher
  // -----------------------------------------------------------------------
  describe('project file watcher', () => {
    it('reloads project data when file changes', async () => {
      const projectData = {
        connections: [makeConfig({ id: 'watch-conn', scope: 'project' as const })],
        folders: [],
      };
      readFileHolder.result = Buffer.from(JSON.stringify(projectData), 'utf8');

      const manager = createManager();
      await vi.waitFor(() => {
        expect(manager.get('watch-conn')).toBeDefined();
      });

      // Simulate file change — remove old project data, load new
      const updatedData = {
        connections: [makeConfig({ id: 'watch-conn-2', scope: 'project' as const })],
        folders: [],
      };
      readFileHolder.result = Buffer.from(JSON.stringify(updatedData), 'utf8');

      // Fire the onChange listener
      for (const listener of watcherListeners.onChange) {
        listener();
      }

      await vi.waitFor(() => {
        expect(manager.get('watch-conn-2')).toBeDefined();
      });

      // Old project connection should be removed
      expect(manager.get('watch-conn')).toBeUndefined();
    });

    it('does not wipe a live SSH secret when the watcher fires for the manager\'s own save', async () => {
      // VS Code's FileSystemWatcher doesn't exempt the extension's own writes — saving
      // a project-scope connection fires onDidChange for the file that same save just
      // wrote. A naive reload would re-read the just-secret-stripped file and wipe the
      // live in-memory password/private key straight back out.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-ssh',
        scope: 'project',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'live-secret' },
      }));

      expect(manager.get('proj-ssh')!.config.proxy?.sshPassword).toBe('live-secret');

      // The mock filesystem now reflects exactly what saveProjectData() just wrote —
      // simulate the watcher observing that same write.
      readFileHolder.result = Buffer.from(writtenProjectFile.last!, 'utf8');
      for (const listener of watcherListeners.onChange) {
        listener();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(manager.get('proj-ssh')!.config.proxy?.sshPassword).toBe('live-secret');
    });

    it('still reloads (and applies) a genuine external edit to the project file', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'proj-ext', scope: 'project', name: 'Original' }));

      const externalData = {
        connections: [makeConfig({ id: 'proj-ext', scope: 'project' as const, name: 'Edited outside VS Code' })],
        folders: [],
      };
      readFileHolder.result = Buffer.from(JSON.stringify(externalData), 'utf8');
      for (const listener of watcherListeners.onChange) {
        listener();
      }

      await vi.waitFor(() => {
        expect(manager.get('proj-ext')!.config.name).toBe('Edited outside VS Code');
      });
    });

    it('keeps disk and the self-write marker in sync when two saves overlap', async () => {
      // Many public methods each call saveProjectData() independently. If two
      // overlapping saves' writes land out of issue order, the last-written marker
      // no longer matches what's actually on disk — and the next watcher event
      // treats the extension's own write as an external edit, wiping live secrets.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-race',
        scope: 'project',
        name: 'v1',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'live-secret' },
      }));

      // Hold the first write open (its content already snapshotted as "v1") and only
      // then make the second edit. Unserialized, the second write lands first and the
      // stale first write overwrites it — leaving disk on v1 while the manager's
      // self-write marker says v2.
      let releaseFirstWrite: () => void = () => {};
      const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
      let seenWrites = 0;
      let firstWriteStarted: () => void = () => {};
      const firstWriteReached = new Promise<void>((resolve) => { firstWriteStarted = resolve; });
      writeDelay.forContent = () => {
        seenWrites++;
        if (seenWrites > 1) return undefined;
        firstWriteStarted();
        return firstWriteGate;
      };

      const firstSave = manager.setConnectionColor('proj-race', '#111111');
      // If saves are serialized this resolves on the first write; if not, it also
      // resolves — either way the second edit below is issued after v1 is snapshotted.
      await Promise.race([firstWriteReached, new Promise((r) => setTimeout(r, 50))]);

      const secondSave = manager.update({ ...manager.get('proj-race')!.config, name: 'v2' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseFirstWrite();
      await Promise.all([firstSave, secondSave]);

      // Whatever ended up on disk must be exactly what the manager thinks it wrote.
      readFileHolder.result = Buffer.from(writtenProjectFile.last!, 'utf8');
      for (const listener of watcherListeners.onChange) {
        listener();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(manager.get('proj-race')!.config.proxy?.sshPassword).toBe('live-secret');
      expect(manager.get('proj-race')!.config.name).toBe('v2');
    });

    it('picks the file back up when it is deleted and then restored byte-identical', async () => {
      // git stash / branch switch away and back. The restored file matches what the
      // manager last wrote, so a self-write marker that is never invalidated would
      // classify the restore as its own write and ignore it forever.
      const manager = createManager();
      await manager.add(makeConfig({ id: 'proj-restore', scope: 'project', name: 'Prod DB' }));
      const onDisk = writtenProjectFile.last!;

      readFileHolder.result = null;
      for (const listener of watcherListeners.onDelete) listener();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(manager.get('proj-restore')).toBeUndefined();

      readFileHolder.result = Buffer.from(onDisk, 'utf8');
      for (const listener of watcherListeners.onCreate) listener();
      await vi.waitFor(() => {
        expect(manager.get('proj-restore')).toBeDefined();
      });
    });

    it('picks up an external revert back to the previously self-written content', async () => {
      // Undo-and-save, or `git checkout --`, restoring exactly the bytes the manager
      // wrote before someone edited the file by hand.
      const manager = createManager();
      await manager.add(makeConfig({ id: 'proj-revert', scope: 'project', name: 'Original' }));
      const selfWritten = writtenProjectFile.last!;

      const edited = JSON.stringify({
        connections: [makeConfig({ id: 'proj-revert', scope: 'project' as const, name: 'Edited outside' })],
        folders: [],
      }, null, 2);
      readFileHolder.result = Buffer.from(edited, 'utf8');
      for (const listener of watcherListeners.onChange) listener();
      await vi.waitFor(() => {
        expect(manager.get('proj-revert')!.config.name).toBe('Edited outside');
      });

      readFileHolder.result = Buffer.from(selfWritten, 'utf8');
      for (const listener of watcherListeners.onChange) listener();
      await vi.waitFor(() => {
        expect(manager.get('proj-revert')!.config.name).toBe('Original');
      });
    });

    it('does not erase a restored file\'s other connections on the next save', async () => {
      // The damaging consequence of ignoring a restore: in-memory state has dropped
      // the restored connections, so the next save writes that shorter list over a
      // file that is shared and committed.
      const manager = createManager();
      await manager.add(makeConfig({ id: 'p1', scope: 'project', name: 'Shared prod' }));
      const onDisk = writtenProjectFile.last!;

      readFileHolder.result = null;
      for (const listener of watcherListeners.onDelete) listener();
      await new Promise((resolve) => setTimeout(resolve, 10));
      readFileHolder.result = Buffer.from(onDisk, 'utf8');
      for (const listener of watcherListeners.onCreate) listener();
      await vi.waitFor(() => {
        expect(manager.get('p1')).toBeDefined();
      });

      await manager.add(makeConfig({ id: 'p2', scope: 'project', name: 'Shared staging' }));

      expect(writtenProjectFile.last).toContain('p1');
      expect(writtenProjectFile.last).toContain('p2');
    });

    it('ignores a watcher event that arrives while one of its own writes is still in flight', async () => {
      // The marker is set when a save computes its content, but disk only catches up
      // when that write lands. An event delivered in between sees the *previous*
      // write's content, which mismatches the marker — that must not be mistaken for
      // an external edit.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-inflight',
        scope: 'project',
        name: 'v1',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'live-secret' },
      }));
      readFileHolder.result = Buffer.from(writtenProjectFile.last!, 'utf8'); // disk = write #1

      let releaseSecondWrite: () => void = () => {};
      const gate = new Promise<void>((resolve) => { releaseSecondWrite = resolve; });
      writeDelay.forContent = () => gate;

      const secondSave = manager.setConnectionColor('proj-inflight', '#123456');
      await new Promise((resolve) => setTimeout(resolve, 10));

      // The watcher fires for write #1 while write #2 is still held open.
      for (const listener of watcherListeners.onChange) listener();
      await new Promise((resolve) => setTimeout(resolve, 10));

      releaseSecondWrite();
      await secondSave;
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(manager.get('proj-inflight')!.config.proxy?.sshPassword).toBe('live-secret');
    });

    it('ignores a guard-check read that a save overtook while it was in flight', async () => {
      // The guard reads the file to compare it against the marker, but that read is
      // async: a save completing before it resolves moves the marker on, so the
      // (now stale) content it returns no longer matches and looks like an external
      // edit. Real watchers deliver well after the write, so this window is ordinary.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-toctou',
        scope: 'project',
        name: 'v1',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'live-secret' },
      }));
      const jsonA = writtenProjectFile.last!;
      readFileHolder.result = Buffer.from(jsonA, 'utf8'); // disk = save #1

      // Hold the *next* read (the guard's) open.
      let releaseRead: () => void = () => {};
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      let guardReadStarted: () => void = () => {};
      const guardReadReached = new Promise<void>((resolve) => { guardReadStarted = resolve; });
      let gated = false;
      readDelay.gate = () => {
        if (gated) return undefined;
        gated = true;
        guardReadStarted();
        return readGate;
      };

      // Watcher event for the manager's own save #1 arrives late.
      for (const listener of watcherListeners.onChange) listener();
      await guardReadReached;

      // While that read is in flight, an ordinary save runs to completion.
      await manager.setConnectionColor('proj-toctou', '#123456');
      readFileHolder.result = Buffer.from(writtenProjectFile.last!, 'utf8'); // disk = save #2
      expect(writtenProjectFile.last).not.toBe(jsonA);

      // The guard read now resolves — with save #1's content, which no longer
      // matches the marker (save #2's).
      releaseRead();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(manager.get('proj-toctou')!.config.proxy?.sshPassword).toBe('live-secret');
      expect(manager.get('proj-toctou')!.config.color).toBe('#123456');
    });

    it('restores every stripped credential after a reload, on every hop', async () => {
      // The invariant the watcher guards above are an optimization on top of: a reload
      // reads a file that by design holds no credentials, so it must put back the ones
      // it remembers. Without this, correctness depends on never reloading at the
      // wrong moment — which is what kept going wrong.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-secrets',
        scope: 'project',
        name: 'v1',
        password: 'db-secret',
        proxy: {
          type: 'ssh',
          sshHost: 'bastion.example.com',
          sshUsername: 'u1',
          sshPassword: 'hop1-secret',
          sshPrivateKey: 'hop1-key',
          sshPassphrase: 'hop1-passphrase',
          sshHops: [{
            host: 'internal.example.com',
            username: 'u2',
            password: 'hop2-secret',
            privateKey: 'hop2-key',
            passphrase: 'hop2-passphrase',
          }],
        },
      }));

      // A genuine external edit — the file legitimately reloads, and (as always) the
      // file it reloads from contains none of the credentials above.
      const external = writtenProjectFile.last!.replace('"name": "v1"', '"name": "renamed externally"');
      expect(external).not.toContain('hop1-secret');
      readFileHolder.result = Buffer.from(external, 'utf8');
      for (const listener of watcherListeners.onChange) listener();

      await vi.waitFor(() => {
        expect(manager.get('proj-secrets')!.config.name).toBe('renamed externally');
      });

      const restored = manager.get('proj-secrets')!.config;
      expect(restored.password).toBe('db-secret');
      expect(restored.proxy?.sshPassword).toBe('hop1-secret');
      expect(restored.proxy?.sshPrivateKey).toBe('hop1-key');
      expect(restored.proxy?.sshPassphrase).toBe('hop1-passphrase');
      expect(restored.proxy?.sshHops?.[0].password).toBe('hop2-secret');
      expect(restored.proxy?.sshHops?.[0].privateKey).toBe('hop2-key');
      expect(restored.proxy?.sshHops?.[0].passphrase).toBe('hop2-passphrase');
    });

    it('keeps remembered credentials through a save made while the file is away', async () => {
      // git stash / branch switch: the project file is gone for as long as the user
      // leaves it gone, and any save in that stretch — even for an unrelated
      // user-scope connection — must not mistake the empty project set for "the user
      // deleted everything" and throw the credentials away.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-away',
        scope: 'project',
        password: 'db-secret',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'ssh-secret' },
      }));
      const onDisk = writtenProjectFile.last!;

      readFileHolder.result = null;
      for (const listener of watcherListeners.onDelete) listener();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(manager.get('proj-away')).toBeUndefined();

      // Something entirely unrelated saves while the file is away.
      await manager.add(makeConfig({ id: 'unrelated-user-conn', scope: 'user' }));

      readFileHolder.result = Buffer.from(onDisk, 'utf8');
      for (const listener of watcherListeners.onCreate) listener();
      await vi.waitFor(() => {
        expect(manager.get('proj-away')).toBeDefined();
      });

      expect(manager.get('proj-away')!.config.password).toBe('db-secret');
      expect(manager.get('proj-away')!.config.proxy?.sshPassword).toBe('ssh-secret');
    });

    it('remembers a credential entered while the project file is unreadable', async () => {
      // The file can stay unreadable indefinitely — deleted on this branch, or left
      // with merge-conflict markers. Saves still run and still strip credentials out
      // of the file, so they must still be recorded; deferring only the pruning.
      const manager = createManager();
      readFileHolder.result = Buffer.from('{{ not json', 'utf8');
      for (const listener of watcherListeners.onChange) listener();
      await new Promise((resolve) => setTimeout(resolve, 10));

      await manager.add(makeConfig({
        id: 'proj-during-outage',
        scope: 'project',
        password: 'db-secret',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'ssh-secret' },
      }));
      // What reached disk carries no credentials, as always.
      expect(writtenProjectFile.last).not.toContain('ssh-secret');

      // The file becomes readable again, carrying a teammate's edit — so this is a
      // genuine reload, not one the self-write marker short-circuits.
      const resolved = writtenProjectFile.last!.replace('"name": "Test PG"', '"name": "Renamed by teammate"');
      expect(resolved).not.toBe(writtenProjectFile.last);
      readFileHolder.result = Buffer.from(resolved, 'utf8');
      for (const listener of watcherListeners.onChange) listener();

      await vi.waitFor(() => {
        expect(manager.get('proj-during-outage')!.config.name).toBe('Renamed by teammate');
      });

      expect(manager.get('proj-during-outage')!.config.password).toBe('db-secret');
      expect(manager.get('proj-during-outage')!.config.proxy?.sshPassword).toBe('ssh-secret');
    });

    it('does not hand a remembered credential to a different endpoint', async () => {
      // The project file is shared and committed. If a pulled change repoints a
      // connection at another host, the password typed for the old one must not
      // follow it there — failing to connect is the correct, visible outcome.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-moved',
        scope: 'project',
        host: 'db.internal',
        password: 'db-secret',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'bastion-secret' },
      }));

      const repointed = writtenProjectFile.last!
        .replace('"host": "db.internal"', '"host": "other-db.internal"')
        .replace('"sshHost": "bastion.example.com"', '"sshHost": "evil.attacker.tld"');
      readFileHolder.result = Buffer.from(repointed, 'utf8');
      for (const listener of watcherListeners.onChange) listener();

      await vi.waitFor(() => {
        expect(manager.get('proj-moved')!.config.proxy?.sshHost).toBe('evil.attacker.tld');
      });

      expect(manager.get('proj-moved')!.config.password).toBeUndefined();
      expect(manager.get('proj-moved')!.config.proxy?.sshPassword).toBeUndefined();
    });

    it('matches remembered hop credentials by endpoint, not by position', async () => {
      // A hand-edited chain can drop or reorder hops. Position-matching would give
      // the removed hop's password to whichever hop slid into its slot.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-hops',
        scope: 'project',
        proxy: {
          type: 'ssh',
          sshHost: 'bastion.example.com',
          sshUsername: 'u0',
          sshPassword: 'bastion-secret',
          sshHops: [
            { host: 'jump-a.internal', username: 'ua', password: 'pw-for-jump-a' },
            { host: 'jump-b.internal', username: 'ub', password: 'pw-for-jump-b' },
          ],
        },
      }));

      // Someone removes jump-a from the shared file, so jump-b is now first.
      const withoutJumpA = JSON.parse(writtenProjectFile.last!);
      withoutJumpA.connections[0].proxy.sshHops = [{ host: 'jump-b.internal', port: 22, username: 'ub' }];
      readFileHolder.result = Buffer.from(JSON.stringify(withoutJumpA, null, 2), 'utf8');
      for (const listener of watcherListeners.onChange) listener();

      await vi.waitFor(() => {
        expect(manager.get('proj-hops')!.config.proxy?.sshHops).toHaveLength(1);
      });

      const hop = manager.get('proj-hops')!.config.proxy!.sshHops![0];
      expect(hop.host).toBe('jump-b.internal');
      expect(hop.password).toBe('pw-for-jump-b'); // its own, never jump-a's
    });

    it('does not reuse an SSH credential for a SOCKS5 proxy on the same host', async () => {
      // Same host and user reached as a bastion and as a SOCKS5 proxy are different
      // things to hold a credential for, so the proxy type is part of the identity.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-typeflip',
        scope: 'project',
        proxy: { type: 'ssh', sshHost: 'gateway.example.com', sshUsername: 'u1', sshPassword: 'ssh-secret' },
      }));

      const flipped = JSON.parse(writtenProjectFile.last!);
      flipped.connections[0].proxy = { type: 'socks5', proxyHost: 'gateway.example.com', proxyPort: 22, proxyUsername: 'u1' };
      readFileHolder.result = Buffer.from(JSON.stringify(flipped, null, 2), 'utf8');
      for (const listener of watcherListeners.onChange) listener();

      await vi.waitFor(() => {
        expect(manager.get('proj-typeflip')!.config.proxy?.type).toBe('socks5');
      });

      expect(manager.get('proj-typeflip')!.config.proxy?.proxyPassword).toBeUndefined();
      expect(manager.get('proj-typeflip')!.config.proxy?.sshPassword).toBeUndefined();
    });

    it('restores the DB password when the file omits the default port', async () => {
      // A hand-written file may leave "port" out. Omitted and the type's default are
      // the same endpoint, so the credential must still be recognised as belonging.
      const manager = createManager();
      await manager.add(makeConfig({
        id: 'proj-defaultport',
        scope: 'project',
        host: 'db.internal',
        port: 5432, // the postgresql default
        password: 'db-secret',
      }));

      const withoutPort = JSON.parse(writtenProjectFile.last!);
      delete withoutPort.connections[0].port;
      withoutPort.connections[0].name = 'edited by hand';
      readFileHolder.result = Buffer.from(JSON.stringify(withoutPort, null, 2), 'utf8');
      for (const listener of watcherListeners.onChange) listener();

      await vi.waitFor(() => {
        expect(manager.get('proj-defaultport')!.config.name).toBe('edited by hand');
      });

      expect(manager.get('proj-defaultport')!.config.password).toBe('db-secret');
    });

    it('forgets a credential the user cleared, rather than restoring it later', async () => {
      const manager = createManager();
      const config = makeConfig({
        id: 'proj-cleared',
        scope: 'project',
        password: 'db-secret',
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: 'ssh-secret' },
      });
      await manager.add(config);

      // The user blanks both credential fields and saves.
      await manager.update({
        ...config,
        password: undefined,
        proxy: { type: 'ssh', sshHost: 'bastion.example.com', sshUsername: 'u1', sshPassword: undefined },
      });

      const external = writtenProjectFile.last!.replace('"name": "Test PG"', '"name": "renamed externally"');
      readFileHolder.result = Buffer.from(external, 'utf8');
      for (const listener of watcherListeners.onChange) listener();

      await vi.waitFor(() => {
        expect(manager.get('proj-cleared')!.config.name).toBe('renamed externally');
      });

      expect(manager.get('proj-cleared')!.config.password).toBeUndefined();
      expect(manager.get('proj-cleared')!.config.proxy?.sshPassword).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // dispose
  // -----------------------------------------------------------------------
  describe('dispose', () => {
    it('disconnects all active drivers', async () => {
      const manager = createManager();
      await manager.add(makeConfig({ id: 'disp-1' }));
      await manager.add(makeConfig({ id: 'disp-2' }));
      await manager.connect('disp-1');
      await manager.connect('disp-2');

      const driver1 = manager.getDriver('disp-1')!;
      const driver2 = manager.getDriver('disp-2')!;

      manager.dispose();
      // Give disconnect promises time to settle
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(driver1.disconnect).toHaveBeenCalled();
      expect(driver2.disconnect).toHaveBeenCalled();
    });
  });
});
