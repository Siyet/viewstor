import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { buildUpdateSql, buildInsertRowSql, buildDeleteSql } from '../../utils/queryHelpers';
import { buildGrafanaTimeSeriesQuery } from '../../chart/grafanaExport';
import { MysqlDriver } from '../../drivers/mysql';
import { buildAggregationQuery, buildFullDataQuery } from '../../types/chart';
import type { ConnectionConfig } from '../../types/connection';
import type * as vscode from 'vscode';
import type { ConnectionManager } from '../../connections/connectionManager';
import type { QueryEditorProvider } from '../../editors/queryEditor';
import { SqlCompletionProvider } from '../../editors/completionProvider';

vi.mock('../../utils/debug', () => ({ dbg: vi.fn() }));
vi.mock('vscode', () => ({
  CompletionItemKind: { Keyword: 13, EnumMember: 19 },
  CompletionItem: class { constructor(public label: string) {} },
  Range: class {
    start: { character: number };
    end: { character: number };
    constructor(_line: number, start: number, _lastLine: number, end: number) {
      this.start = { character: start };
      this.end = { character: end };
    }
  },
}));

describe.each([
  ['mysql:8.4', 'utf8mb4'],
  ['mysql:8.4', 'latin1'],
  ['mariadb:11.4', 'utf8mb4'],
])('MySQL driver with %s and %s server charset', (image, serverCharset) => {
  let container: StartedTestContainer;
  let config: ConnectionConfig;
  const driver = new MysqlDriver();
  const reader = new MysqlDriver();
  const database = 'fixture';
  beforeAll(async () => {
    container = await new GenericContainer(image)
      .withCommand(['--character-set-server=' + serverCharset])
      .withEnvironment({ MYSQL_ROOT_PASSWORD: 'test-db-root', MYSQL_DATABASE: database, MYSQL_USER: 'fixture', MYSQL_PASSWORD: 'test-db-user' })
      .withExposedPorts(3306).withWaitStrategy(Wait.forLogMessage(/port: 3306/i)).start();
    config = { id: 'mysql', type: 'mysql', name: 'mysql',
      host: container.getHost(), port: container.getMappedPort(3306), database,
      username: 'fixture', password: 'test-db-user' };
    if (image.startsWith('mysql:')) {
      const key = await container.exec(['cat', '/var/lib/mysql/public_key.pem']);
      expect(key.exitCode).toBe(0);
      config.options = { serverPublicKey: key.output };
    }
    await driver.connect(config);
    await reader.connect({ ...config, readonly: true });
    const ddl = await driver.execute('CREATE TABLE events (id BIGINT PRIMARY KEY, ts DATETIME, value INT, status ENUM(\'x,y\',\'z\'\'z\'), INDEX idx_value (value))');
    expect(ddl.error).toBeUndefined();
    const insert = await driver.execute('INSERT INTO events VALUES (9007199254740992, \'2020-05-02 14:01:20\', 2, 1), (9007199254740993, \'2020-05-02 14:03:01\', 3, 2)');
    expect(insert.affectedRows).toBe(2);
  }, 120000);

  afterAll(async () => {
    await Promise.all([driver.disconnect(), reader.disconnect()]);
    await container?.stop();
  });

  it('keeps latin1 on reused and queued connections while clearing session variables', async () => {
    const latin = new MysqlDriver();
    await latin.connect({ ...config, options: { ...config.options, charset: 'latin1' } });
    try {
      const batch = (sql: string) => Promise.all(Array.from({ length: 10 }, () => latin.execute(sql)));
      const first = await batch('SELECT CONNECTION_ID() AS id, @marker := \'previous\' AS marker');
      const ids = new Set(first.map(result => result.rows[0].id));
      for (const result of first) expect(result.rows[0].marker).toBe('previous');

      const second = await batch('SELECT CONNECTION_ID() AS id, @marker AS prior, @@character_set_client AS charset, HEX(\'café\') AS bytes');
      expect(second.some(result => ids.has(result.rows[0].id))).toBe(true);
      for (const result of second) {
        expect(result.error).toBeUndefined();
        expect(result.rows[0]).toMatchObject({ charset: 'latin1', bytes: '636166E9', prior: null });
      }
    } finally {
      await latin.disconnect();
    }
  });

  it('browses Unicode table names with the default client charset', async () => {
    const created = await driver.execute('CREATE TABLE `猫` (id INT)');
    expect(created.error).toBeUndefined();
    expect((await reader.getSchema()).map(item => item.name)).toContain('猫');
    expect((await reader.getTableInfo('猫')).columns[0].name).toBe('id');
    expect((await reader.getTableData('猫')).error).toBeUndefined();
  });

  it('preserves two adjacent BIGINT values and quoted enum members', async () => {
    const page = await reader.getTableData('events', database, 2, 0, [{ column: 'id', direction: 'desc' }]);
    expect(page.error).toBeUndefined();
    expect(page.rows.map(r => r.id)).toEqual(['9007199254740993', '9007199254740992']);
    expect(page.columns.find(c => c.name === 'status')?.enumValues).toEqual(['x,y', 'z\'z']);
  });

  it('browses schema, reads indexes and distinguishes an actual table scan', async () => {
    expect((await driver.getSchema()).map(t => t.name)).toContain('events');
    expect(await driver.getDDL('events', 'table', database)).toContain('idx_value');
    expect((await driver.getTableObjects('events', database)).indexes.map(i => i.name)).toContain('idx_value');
    expect((await driver.getTableInfo('events', database)).columns[0].isPrimaryKey).toBe(true);
    expect((await driver.getTableStatistics('events', database)).map(s => s.key)).toContain('last_modified');
    expect(await driver.getQueryPlan('SELECT * FROM events')).toMatch(/^ALL\t/);
    expect(await driver.getQueryPlan('SELECT * FROM events WHERE id = 9007199254740992')).not.toMatch(/^ALL\t/);
  });

  it('browses a database without selecting it as the connection default', async () => {
    const browser = new MysqlDriver();
    await browser.connect({ ...config, database: undefined, readonly: true });
    try {
      expect(await browser.getCompletions()).toContainEqual({ label: database, kind: 'schema' });
      const schema = (await browser.getSchema()).find(item => item.name === database);
      expect(schema?.children).toContainEqual(expect.objectContaining({ name: 'events', schema: database }));
      expect(await browser.getDDL('events', 'table', database)).toContain('idx_value');
      expect(await browser.getTableRowCount('events', database)).toBe(2);
      const page = await browser.getTableData('events', database, 1, 1, [{ column: 'id', direction: 'asc' }]);
      expect(page.rows[0].id).toBe('9007199254740993');
    } finally {
      await browser.disconnect();
    }
  });

  it('suggests tables, columns and quoted enum values in the selected database', async () => {
    const items = await reader.getCompletions();
    expect(items).toContainEqual(expect.objectContaining({ kind: 'table', label: 'events' }));
    expect(items).toContainEqual(expect.objectContaining({
      kind: 'column', parent: 'events', label: 'status', enumValues: ['x,y', 'z\'z'],
    }));
  });

  it('inserts enum suggestions as usable SQL and skips previous IN values', async () => {
    const provider = new SqlCompletionProvider(
      { getDriver: () => reader, get: () => ({ config }) } as unknown as ConnectionManager,
      { getConnectionIdFromUri: () => config.id, getDatabaseNameFromUri: () => undefined } as unknown as QueryEditorProvider,
    );
    const complete = async (text: string) => {
      const character = text.indexOf('|');
      const line = text.replace('|', '');
      const document = { uri: 'test.sql', getText: () => line, lineAt: () => ({ text: line }) };
      const items = await provider.provideCompletionItems(
        document as unknown as vscode.TextDocument, { line: 0, character } as vscode.Position,
      );
      return items.map(item => {
        const range = item.range as vscode.Range | undefined;
        return line.slice(0, range?.start.character ?? character) + item.insertText + line.slice(range?.end.character ?? character);
      });
    };
    try {
      const query = 'SELECT status FROM events WHERE status';
      const choices = await complete(`${query} = 'z|'`);
      expect(choices).toEqual([`${query} = 'x,y'`, `${query} = 'z''z'`]);
      const result = await reader.execute(choices[1]);
      expect(result.rows).toEqual([{ status: 'z\'z' }]);
      expect(await complete(`${query} IN ('z''z', |)`)).toEqual([`${query} IN ('z''z', 'x,y')`]);
    } finally {
      provider.clearCache();
    }
  });

  it('executes chart queries and rejects edits on a read-only connection', async () => {
    const chart = buildAggregationQuery('events', database, 'ts', ['value'], 'sum', undefined,
      { function: 'sum', timeBucketPreset: 'hour' }, 'mysql');
    const result = await reader.execute(chart);
    expect(result.error).toBeUndefined();
    expect(Number(result.rows[0].value)).toBe(5);
    expect((await reader.execute('DELETE FROM events')).error).toBeTruthy();
    expect((await reader.execute(buildFullDataQuery('events', database, [], 'mysql'))).rowCount).toBe(2);
  });

  it('quotes edits and preserves exact numeric keys in generated SQL', async () => {
    const table = 'Order Items';
    const created = await driver.execute('CREATE TABLE `Order Items` (`a,b` BIGINT PRIMARY KEY, `select` VARCHAR(80), INDEX ix (`a,b`, `select`))');
    expect(created.error).toBeUndefined();
    const types = { 'a,b': 'bigint', select: 'varchar' };
    for (const id of ['9007199254740992', '9007199254740993']) {
      const sql = buildInsertRowSql(table, database, { 'a,b': id, select: 'old' }, types, 'mysql');
      expect((await driver.execute(sql)).affectedRows).toBe(1);
    }
    const objects = await driver.getTableObjects(table, database);
    expect(objects.indexes[0].columns).toEqual(['a,b', 'select']);
    expect(objects.constraints[0].columns).toEqual(['a,b']);
    expect(await driver.getDDL('ix', 'index', database)).toContain('Order Items');
    const pk = { 'a,b': '9007199254740993' };
    const text = 'one;two\\three\'four';
    const edit = buildUpdateSql(table, database, ['a,b'], {
      changes: { select: text }, columnTypes: types, pkValues: pk, pkTypes: types,
    }, 'mysql');
    expect((await driver.execute(edit)).affectedRows).toBe(1);
    const rows = await reader.getTableData(table, database, 10, 0, [{ column: 'a,b', direction: 'asc' }]);
    expect(rows.rows.map(r => r.select)).toEqual(['old', text]);
    expect((await driver.execute(buildDeleteSql(table, database, ['a,b'], pk, types, 'mysql'))).affectedRows).toBe(1);
    expect((await reader.getTableData(table, database)).rows[0]['a,b']).toBe('9007199254740992');
  });

  it('rejects transaction control on a pool and permits read literals', async () => {
    for (const sql of ['START TRANSACTION', 'BEGIN', 'ROLLBACK', 'COMMIT', 'SET autocommit=0', 'SET @@SESSION.autocommit=0']) {
      expect((await driver.execute(sql)).error).toMatch(/pooled/);
    }
    expect((await reader.execute('SELECT \'into\' AS word')).rows).toEqual([{ word: 'into' }]);
    const sql = buildGrafanaTimeSeriesQuery('SELECT ts, value FROM events', { xColumn: 'ts', yColumns: ['value'] }, { function: 'none' }, 'mysql');
    expect((await reader.execute(sql)).rowCount).toBe(2);
  });

  it('bounds streamed results and drains extra result sets before reuse', async () => {
    const large = await driver.execute('SELECT 1 AS n FROM information_schema.columns a CROSS JOIN information_schema.columns b LIMIT 5000');
    expect(large.rows).toHaveLength(1000);
    expect(large.truncated).toBe(true);
    const create = await driver.execute('CREATE PROCEDURE batch() BEGIN SELECT 42 AS answer; SELECT 43 AS other; END');
    expect(create.error).toBeUndefined();
    const batch = await driver.execute('CALL batch()');
    expect(batch.rows.map(row => Number(row.answer))).toEqual([42]);
    expect(batch.truncated).toBe(true);
    expect(Number((await driver.execute('SELECT 1 AS n')).rows[0].n)).toBe(1);
  });

  it('exports the selected window and preserves the requested order', async () => {
    const result = await reader.exportQuery('SELECT id FROM events ORDER BY id LIMIT 1, 1', 100000);
    expect(result.rows).toEqual([{ id: '9007199254740993' }]);
    const capped = await reader.exportQuery('SELECT id FROM events ORDER BY id', 1);
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toEqual([{ id: '9007199254740992' }]);
  });

  it('cancels the running statement and keeps the pool usable', async () => {
    const sql = 'SELECT id FROM events WHERE SLEEP(10) = 0 LIMIT 1';
    const pending = driver.execute(sql);
    await vi.waitFor(async () => {
      const processes = await reader.execute('SHOW FULL PROCESSLIST');
      expect(processes.rows.map(row => row.Info)).toContain(sql);
    }, { timeout: 5000 });
    await driver.cancelQuery();
    const result = await pending;
    expect(result.error).toMatch(/interrupted/i);
    expect(result.executionTimeMs).toBeLessThan(9000);
    expect(await driver.ping()).toBe(true);
  }, 15000);
});
