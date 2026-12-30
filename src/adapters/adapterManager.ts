import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, statSync, readFileSync, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseType } from '../types/connection';
import { adapters, isAdapterType, type AdapterType } from './adapterRegistry';

const load = createRequire(__filename);

interface InstallJob {
  controller: AbortController;
  promise: Promise<void>;
  waiters: number;
}

const jobs = new Map<AdapterType, InstallJob>();
let root: string | undefined;

// Development and test hosts use the packages installed by npm ci.
export function setAdapterDir(dir: string | undefined): void {
  root = dir;
}

function directory(type: AdapterType): string {
  if (!root) throw new Error('Adapters are managed by npm in development.');
  return path.join(root, type + '-' + adapters[type].version);
}

function packageDir(type: AdapterType, dir = directory(type)): string {
  return path.join(dir, 'node_modules', adapters[type].packageName);
}

function isComplete(type: AdapterType, dir: string): boolean {
  const location = packageDir(type, dir);
  try {
    const metadata = JSON.parse(readFileSync(path.join(location, 'package.json'), 'utf8'));
    const spec = adapters[type];
    if (metadata.name !== spec.packageName || metadata.version !== spec.version) return false;
    // Resolving the package directory caches partial manifests across repairs.
    const entry = path.join(location, metadata.main || 'index.js');
    if (!existsSync(entry) || !statSync(load.resolve(entry)).size) return false;
    return type !== 'sqlite' || statSync(path.join(location, 'prebuilds', process.platform + '-' + process.arch + '.node')).size > 0;
  } catch {
    return false;
  }
}

export function isAdapterInstalled(type: DatabaseType): boolean {
  return !isAdapterType(type) || !root || isComplete(type, directory(type));
}

type Modules = {
  postgresql: typeof import('pg');
  redis: typeof import('ioredis').default;
  clickhouse: typeof import('@clickhouse/client');
  sqlite: typeof import('better-sqlite3');
};

export function requireAdapter<T extends AdapterType>(type: T): Modules[T] {
  if (!isAdapterInstalled(type)) throw new Error('Missing database adapter: ' + type);
  return load(root ? packageDir(type) : adapters[type].packageName);
}

interface InstallOptions {
  signal?: AbortSignal;
  proxy?: string;
  strictSSL?: boolean;
}

async function download(type: AdapterType, options: InstallOptions): Promise<void> {
  const target = directory(type);
  options.signal?.throwIfAborted();
  const { packageName, version } = adapters[type];
  await fs.mkdir(path.dirname(target), { recursive: true });
  const staging = await fs.mkdtemp(target + '-');
  try {
    options.signal?.throwIfAborted();
    const env = { ...process.env };
    if (options.proxy) env.npm_config_proxy = env.npm_config_https_proxy = options.proxy;
    if (options.strictSSL !== undefined) env.npm_config_strict_ssl = String(options.strictSSL);
    // Only fixed registry entries reach the command line. npm.cmd needs a shell on Windows.
    try {
      await promisify(execFile)('npm', [
        'install', '--prefix', '.', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
        packageName + '@' + version,
      ], {
        cwd: staging, env, timeout: 120_000, signal: options.signal, shell: process.platform === 'win32',
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(code === 'ENOENT' ? 'npm was not found on PATH.' : 'npm failed to install ' + packageName + ' (' + code + ').');
    }
    options.signal?.throwIfAborted();
    if (!isComplete(type, staging)) throw new Error('Incomplete adapter or missing platform prebuild: ' + packageName);
    if (isComplete(type, target)) return;
    // Keep partial downloads out of the resolver. Another host can finish the same install first.
    // Only a previously incomplete installation needs replacing.
    if (existsSync(target) && !isComplete(type, target)) {
      await fs.rm(target, { recursive: true, force: true });
      options.signal?.throwIfAborted();
    }
    try {
      await fs.rename(staging, target);
    } catch (error) {
      if (!isComplete(type, target)) throw error;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

function waitForInstall(job: InstallJob, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      // Only the last caller stops npm and waits for staging cleanup.
      if (--job.waiters === 0) job.controller.abort(signal.reason);
      else reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    job.promise.then(() => {
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

export async function installAdapter(type: DatabaseType, options: InstallOptions = {}): Promise<void> {
  if (!isAdapterType(type) || isAdapterInstalled(type)) return;
  const { signal } = options;
  signal?.throwIfAborted();
  let job = jobs.get(type);
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController();
    const promise = download(type, { ...options, signal: controller.signal }).finally(() => {
      if (jobs.get(type)?.controller === controller) jobs.delete(type);
    });
    job = { controller, promise, waiters: 0 };
    jobs.set(type, job);
  }
  job.waiters++;
  return signal ? waitForInstall(job, signal) : job.promise;
}

export async function uninstallAdapter(type: AdapterType): Promise<void> {
  if (jobs.has(type)) throw new Error('Installation is still in progress.');
  await fs.rm(directory(type), { recursive: true, force: true });
}
