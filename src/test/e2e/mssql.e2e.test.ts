import { MssqlDriver } from '../../drivers/mssql';
import { buildAggregationQuery } from '../../types/chart';
import { buildInsertDefaultSql, buildInsertRowSql } from '../../utils/queryHelpers';

const password = process.env.VIEWSTOR_MSSQL_TEST_PASSWORD;
const namespace = `viewstor_e2e_${process.pid}_${Date.now()}`;
const table = `[${namespace}].[items]`;
const copy = `[${namespace}].[items_copy]`;
const parents = `[${namespace}].[parents]`;

describe.skipIf(!password)('SQL Server 2022 E2E', () => {
  const driver = new MssqlDriver();
  let initialized = false;

  async function run(statement: string) {
    const result = await driver.execute(statement);
    expect(result.error).toBeUndefined();
    return result;
  }

  beforeAll(async () => {
    await driver.connect({
      id: 'mssql-e2e',
      name: 'SQL Server E2E',
      type: 'mssql',
      host: '127.0.0.1',
      port: Number(process.env.VIEWSTOR_MSSQL_TEST_PORT || 1433),
      database: 'tempdb',
      username: 'sa',
      password,
      ssl: false,
    });
    await run(`CREATE SCHEMA [${namespace}]`);
    initialized = true;
    await run(`CREATE TABLE ${parents} (parent_id int PRIMARY KEY)`);
    await run(`CREATE TABLE ${table} (
      id int IDENTITY(7, 2) PRIMARY KEY,
      label nvarchar(120) NOT NULL DEFAULT (N'初期'),
      stamp datetime2 NOT NULL DEFAULT (SYSUTCDATETIME()),
      code AS (id * 3) PERSISTED,
      parent_id int NULL,
      CONSTRAINT fk_parent FOREIGN KEY (parent_id) REFERENCES ${parents} (parent_id)
    )`);
    await run(`CREATE INDEX ix_label ON ${table} (label) INCLUDE (stamp)`);
    await run(`CREATE TRIGGER [${namespace}].[track_insert] ON ${table}
      AFTER INSERT AS BEGIN SET NOCOUNT ON; END`);
    await run(buildInsertDefaultSql('items', namespace, ['id', 'label', 'stamp', 'code'], 'mssql'));
    await run(buildInsertRowSql('items', namespace, { label: 'Привет', id: '__DEFAULT__' }, {}, 'mssql'));
  });

  afterAll(async () => {
    try {
      if (initialized) {
        await run(`DROP TABLE IF EXISTS ${copy}, ${table}, ${parents}`);
        await run(`DROP SCHEMA [${namespace}]`);
      }
    } finally {
      await driver.disconnect();
    }
  });

  it('browses schema and preserves empty SELECT metadata, Unicode and generated values', async () => {
    expect(await driver.ping()).toBe(true);
    const schema = (await driver.getSchema()).find(item => item.name === namespace);
    expect(schema?.children?.map(item => item.name)).toContain('items');
    const info = await driver.getTableInfo('items', namespace);
    expect(info.columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'id', dataType: 'int', isPrimaryKey: true }),
      expect.objectContaining({ name: 'label', dataType: 'nvarchar(120)' }),
      expect.objectContaining({ name: 'stamp', dataType: 'datetime2' }),
    ]));

    const empty = await run(`SELECT id, label, CAST(id AS sql_variant) AS v FROM ${table} WHERE id = 0`);
    expect(empty.columns.map(column => [column.name, column.dataType])).toEqual([
      ['id', 'int'], ['label', 'nvarchar'], ['v', 'sql_variant'],
    ]);
    expect(empty.rows).toEqual([]);
    const page = await driver.getTableData('items', namespace, 1, 1, [{ column: 'id', direction: 'asc' }]);
    expect(page.error).toBeUndefined();
    expect(page.rows).toEqual([expect.objectContaining({ id: 9, label: 'Привет', code: 27 })]);
    expect(await driver.getEstimatedRowCount('items', namespace)).toBe(2);

    expect(await driver.getIndexedColumns('items', namespace)).toContain('label');
    const objects = await driver.getTableObjects('items', namespace);
    expect(objects.triggers).toMatchObject([{
      name: 'track_insert', timing: 'AFTER', events: 'INSERT', definition: expect.stringContaining('SET NOCOUNT ON'),
    }]);
    expect(objects.indexes.find(index => index.name === 'ix_label')?.columns).toEqual(['label']);
    expect(objects.constraints.find(constraint => constraint.name === 'fk_parent')).toMatchObject({
      type: 'FOREIGN KEY',
      columns: ['parent_id'],
      referencedTable: `${namespace}.parents`,
      referencedColumns: ['parent_id'],
    });
    const stats = await driver.getTableStatistics('items', namespace);
    expect(stats.find(stat => stat.key === 'row_count')?.value).toBe(2);
    expect(stats.find(stat => stat.key === 'index_size')?.value).toBeGreaterThan(0);
  });

  it('keeps dotted names distinct and shows composite keys without reordering columns', async () => {
    const dotted = `[${namespace}].[sales.items]`;
    const view = `[${namespace}.sales].[items]`;
    await run(`CREATE SCHEMA [${namespace}.sales]`);
    try {
      await run(`CREATE TABLE ${dotted} (
        zone int NOT NULL, memo nvarchar(40) NULL, account int NOT NULL, tag int NOT NULL UNIQUE,
        PRIMARY KEY (account, zone)
      )`);
      await run(`CREATE VIEW ${view} AS SELECT memo AS note FROM ${dotted}`);
      const schemas = await driver.getSchema();
      const relations = (name: string) => schemas.find(schema => schema.name === name)?.children;
      const sales = relations(namespace)?.find(item => item.name === 'sales.items');
      expect(sales?.children?.map(c => [c.name, c.detail, !!c.notNullable])).toEqual([
        ['zone', 'int (PK)', false],
        ['memo', 'nvarchar(40)', false],
        ['account', 'int (PK)', false],
        ['tag', 'int', true],
      ]);
      expect(relations(`${namespace}.sales`)).toMatchObject([
        { name: 'items', type: 'view', children: [{ name: 'note', detail: 'nvarchar(40)' }] },
      ]);
    } finally {
      await run(`DROP VIEW IF EXISTS ${view}`);
      await run(`DROP TABLE IF EXISTS ${dotted}`);
      await run(`DROP SCHEMA [${namespace}.sales]`);
    }
  });

  it('preserves column names and order in composite indexes and constraints', async () => {
    const tree = `[${namespace}].[tree]`;
    try {
      await run(`CREATE TABLE ${tree} (
        [a,key] int NOT NULL, [z,"key] int NOT NULL, [parent,a] int, [parent,\\z] int, extra int,
        CONSTRAINT pk_tree PRIMARY KEY ([z,"key], [a,key]),
        CONSTRAINT uq_tree UNIQUE ([a,key], [z,"key]),
        CONSTRAINT fk_tree FOREIGN KEY ([parent,\\z], [parent,a]) REFERENCES ${tree} ([z,"key], [a,key])
      )`);
      await run(`CREATE INDEX ix_tree ON ${tree} ([parent,a], [parent,\\z]) INCLUDE (extra)`);

      const { indexes, constraints } = await driver.getTableObjects('tree', namespace);
      expect(indexes.find(i => i.name === 'ix_tree')?.columns).toEqual(['parent,a', 'parent,\\z']);
      expect(constraints.find(c => c.name === 'pk_tree')?.columns).toEqual(['z,"key', 'a,key']);
      expect(constraints.find(c => c.name === 'uq_tree')?.columns).toEqual(['a,key', 'z,"key']);
      expect(constraints.find(c => c.name === 'fk_tree')).toMatchObject({
        columns: ['parent,\\z', 'parent,a'],
        referencedColumns: ['z,"key', 'a,key'],
      });
    } finally {
      await run(`DROP TABLE IF EXISTS ${tree}`);
    }
  });

  it('recreates identity, function defaults and persisted computed columns from DDL', async () => {
    const ddl = await driver.getDDL('items', 'table', namespace);
    await run(ddl.replace(table, copy));
    await run(`INSERT INTO ${copy} DEFAULT VALUES`);
    const result = await run(`SELECT id, label, stamp, code FROM ${copy}`);
    expect(result.rows).toEqual([expect.objectContaining({
      id: 7, label: '初期', stamp: expect.any(Date), code: 21,
    })]);
  });

  it('preserves same-named alias types from different schemas when recreating a table', async () => {
    const other = `[${namespace}.other]`;
    const first = `[${namespace}].[item]]code]`;
    const second = `${other}.[item]]code]`;
    const aliases = `[${namespace}].[aliases]`;
    await run(`CREATE SCHEMA ${other}`);
    try {
      await run(`CREATE TYPE ${first} FROM nvarchar(20)`);
      await run(`CREATE TYPE ${second} FROM decimal(8, 2)`);
      await run(`CREATE TABLE ${aliases} (a ${first} NOT NULL, b ${second} NULL)`);
      const info = await driver.getTableInfo('aliases', namespace);
      expect(info.columns.map(column => column.dataType)).toEqual([first, second]);
      const ddl = await driver.getDDL('aliases', 'table', namespace);
      await run(`DROP TABLE ${aliases}`);
      await run(ddl);
      const result = await run(`
        SELECT SCHEMA_NAME(t.schema_id) AS type_schema, t.name, c.is_nullable
        FROM sys.columns c JOIN sys.types t ON c.user_type_id = t.user_type_id
        WHERE c.object_id = OBJECT_ID('${aliases}') ORDER BY c.column_id
      `);
      expect(result.rows).toEqual([
        { type_schema: namespace, name: 'item]code', is_nullable: false },
        { type_schema: `${namespace}.other`, name: 'item]code', is_nullable: true },
      ]);
    } finally {
      await run(`DROP TABLE IF EXISTS ${aliases}`);
      await run(`DROP TYPE IF EXISTS ${first}`);
      await run(`DROP TYPE IF EXISTS ${second}`);
      await run(`DROP SCHEMA ${other}`);
    }
  });

  it('returns an estimated plan independently of regular SQL execution', async () => {
    const query = `SELECT label, code FROM ${table}`;
    const plan = await driver.getQueryPlan(query);
    expect(plan).toMatch(/\|--(?:Table|(?:Clustered )?Index) Scan\b/);
    expect((await run(query)).rows).toHaveLength(2);
  });

  it('keeps a running editor query cancelable during a paginated table read', async () => {
    const running = driver.execute(`WAITFOR DELAY '00:00:04'; SELECT id FROM ${table}`);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect((await driver.getTableData('items', namespace, 1)).rows).toHaveLength(1);
    await driver.cancelQuery();
    expect((await running).error).toMatch(/cancel/i);
    expect((await run(`SELECT id FROM ${table}`)).rows).toHaveLength(2);
  });

  it('buckets dates prior to the epoch and outside a 32-bit second span', async () => {
    const query = buildAggregationQuery('items', namespace, 'stamp', ['n'], 'sum', undefined,
      { function: 'sum', timeBucketPreset: 'custom', timeBucket: '2h' }, 'mssql', undefined, `
        SELECT CAST('1900-01-01T03:25:00' AS datetime2) AS stamp, 2 AS n
        UNION ALL SELECT CAST('1900-01-01T02:15:00' AS datetime2), 3
      `);
    const result = await run(query);
    expect(result.rows).toEqual([{ stamp: new Date('1900-01-01T02:00:00Z'), n: 5 }]);
  });

  it('returns rows beyond the default grid limit when exporting a table', async () => {
    const name = `[${namespace}].[export_items]`;
    await run(`CREATE TABLE ${name} (id int NOT NULL)`);
    try {
      await run(`INSERT INTO ${name} (id)
        SELECT TOP (1200) ROW_NUMBER() OVER (ORDER BY a.object_id, b.object_id)
        FROM sys.all_objects a CROSS JOIN sys.all_objects b`);
      const result = await driver.getTableData('export_items', namespace, 1200, 0, [{ column: 'id', direction: 'asc' }]);
      expect(result.error).toBeUndefined();
      expect(result.rows).toHaveLength(1200);
      expect(result.rows.at(-1)).toEqual({ id: 1200 });
      const custom = await driver.exportQuery(`SELECT id FROM ${name} ORDER BY id DESC`, 1100);
      expect(custom.error).toBeUndefined();
      expect(custom.truncated).toBe(true);
      expect(custom.rows).toHaveLength(1100);
      expect(custom.rows[0]).toEqual({ id: 1200 });
    } finally {
      await run(`DROP TABLE ${name}`);
    }
  });
});
