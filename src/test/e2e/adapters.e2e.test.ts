import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { installAdapter, isAdapterInstalled, setAdapterDir, uninstallAdapter } from '../../adapters/adapterManager';
import { SqliteDriver } from '../../drivers/sqlite';

it('installs SQLite concurrently, queries it and removes the managed adapter', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'viewstor-install-'));
  const driver = new SqliteDriver();
  setAdapterDir(dir);
  try {
    expect(isAdapterInstalled('sqlite')).toBe(false);
    const first = new AbortController();
    const second = new AbortController();
    const pending = installAdapter('sqlite', { signal: first.signal });
    const shared = installAdapter('sqlite');
    const joined = installAdapter('sqlite', { signal: second.signal });
    second.abort();
    first.abort();
    const [a, b, survivor] = await Promise.allSettled([pending, joined, shared]);
    expect(a).toEqual({ status: 'rejected', reason: first.signal.reason });
    expect(b).toEqual({ status: 'rejected', reason: second.signal.reason });
    expect(survivor.status).toBe('fulfilled');
    expect(await fs.readdir(dir)).toHaveLength(1);
    await driver.connect({
      id: 'test', type: 'sqlite', name: 'Adapter', database: ':memory:',
      host: '', port: 0, username: '', password: '', ssl: false,
    });
    expect((await driver.execute('SELECT 42 AS answer')).rows).toEqual([{ answer: 42 }]);
    await driver.disconnect();
    await uninstallAdapter('sqlite');
    expect(isAdapterInstalled('sqlite')).toBe(false);
    expect(await fs.readdir(dir)).toEqual([]);
  } finally {
    setAdapterDir(undefined);
    await driver.disconnect();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
