import { afterEach, beforeEach, expect, it } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { adapters, isAdapterType } from '../adapters/adapterRegistry';
import { installAdapter, isAdapterInstalled, requireAdapter, setAdapterDir, uninstallAdapter } from '../adapters/adapterManager';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), 'viewstor-adapter-'));
  setAdapterDir(root);
});
afterEach(() => {
  setAdapterDir(undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

it('pins every downloadable adapter to the release used by local drivers', () => {
  const lock = JSON.parse(fs.readFileSync(path.resolve('package-lock.json'), 'utf8'));
  for (const { packageName, version } of Object.values(adapters)) {
    expect(lock.packages['node_modules/' + packageName].version).toBe(version);
  }
  expect(isAdapterType('constructor')).toBe(false);
  expect(isAdapterType('kafka')).toBe(false);
  expect(isAdapterInstalled('mssql')).toBe(true);
});

it('rejects partial and mismatched adapters without falling back to the checkout', async () => {
  const { version } = adapters.postgresql;
  const dir = path.join(root, 'postgresql-' + version, 'node_modules', 'pg');
  fs.mkdirSync(dir, { recursive: true });
  const manifest = path.join(dir, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ name: 'pg', version }));
  expect(isAdapterInstalled('postgresql')).toBe(false);
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), 'module.exports = { source: "isolated" };');
  fs.writeFileSync(manifest, JSON.stringify({ name: 'pg', version: '0.0.1' }));
  expect(() => requireAdapter('postgresql')).toThrow(/missing/i);
  fs.writeFileSync(manifest, JSON.stringify({ name: 'pg', version, main: './lib' }));
  expect(requireAdapter('postgresql')).toEqual({ source: 'isolated' });
  await uninstallAdapter('postgresql');
  expect(() => requireAdapter('postgresql')).toThrow(/missing/i);
});

it('leaves no partial download after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(installAdapter('redis', { signal: controller.signal })).rejects.toThrow();
  expect(fs.readdirSync(root)).toEqual([]);
});

it('stops a shared download when its last caller cancels', async () => {
  const first = new AbortController();
  const second = new AbortController();
  const a = installAdapter('redis', { signal: first.signal });
  const b = installAdapter('redis', { signal: second.signal });
  second.abort(new Error('second'));
  first.abort(new Error('first'));
  const [one, two] = await Promise.allSettled([a, b]);
  expect(one).toEqual({ status: 'rejected', reason: first.signal.reason });
  expect(two).toEqual({ status: 'rejected', reason: second.signal.reason });
  expect(fs.readdirSync(root)).toEqual([]);
});
