import type mysql from 'mysql2/promise';
import type { PoolConnection } from 'mysql2';
import { DatabaseDriver, CompletionItem } from '../types/driver';
import { ConnectionConfig } from '../types/connection';
import { QueryResult, QueryColumn, SortColumn, MAX_RESULT_ROWS } from '../types/query';
import { SchemaObject, TableInfo, ColumnInfo, TableObjects, TableStatistic, IndexInfo, ConstraintInfo, TriggerInfo } from '../types/schema';
import { wrapError } from '../utils/errors';

import { quoteIdentifier, quoteTable, isReadOnlyQuery, firstSqlTokenOffset } from '../utils/queryHelpers';

function enumValues(column: string): string[] | undefined {
  if (!/^(enum|set)\(/i.test(column)) return undefined;
  return Array.from(column.matchAll(/'((?:''|\\.|[^'\\])*)'/g), m => m[1].replace(/''/g, '\'').replace(/\\(['\\])/g, '$1'));
}

function formatTableDetail(rows: number, bytes: number): string | undefined {
  const parts: string[] = [];
  if (rows > 0) {
    if (rows >= 1_000_000_000) parts.push(`~${(rows / 1_000_000_000).toFixed(1)}b rows`);
    else if (rows >= 1_000_000) parts.push(`~${(rows / 1_000_000).toFixed(1)}m rows`);
    else if (rows >= 1_000) parts.push(`~${(rows / 1_000).toFixed(0)}k rows`);
    else parts.push(`${rows} rows`);
  }
  if (bytes > 0) {
    if (bytes >= 1_073_741_824) parts.push(`${(bytes / 1_073_741_824).toFixed(1)} GB`);
    else if (bytes >= 1_048_576) parts.push(`${(bytes / 1_048_576).toFixed(1)} MB`);
    else if (bytes >= 1024) parts.push(`${(bytes / 1024).toFixed(0)} KB`);
    else parts.push(`${bytes} B`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export class MysqlDriver implements DatabaseDriver {
  private pool: mysql.Pool | undefined;
  private config: ConnectionConfig | undefined;
  private options?: mysql.ConnectionOptions;
  private restoreCharset?: string;
  private readonly active = new Map<mysql.PoolConnection, Promise<unknown> | undefined>();

  async connect(config: ConnectionConfig): Promise<void> {
    if (config.proxy) throw new Error('MySQL connections do not support a proxy.');
    const charset = config.options?.charset?.toLowerCase() || 'utf8mb4';
    const options: mysql.ConnectionOptions = {
      host: config.host,
      port: config.port,
      user: config.username,
      password: config.password,
      serverPublicKey: config.options?.serverPublicKey,
      database: config.database,
      ssl: config.ssl ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
      connectTimeout: 10000,
      decimalNumbers: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      charset,
      dateStrings: true,
    };
    const { createPool } = await import('mysql2/promise');
    const pool = createPool({ ...options, connectionLimit: 5, resetOnRelease: true });
    try {
      const conn = await pool.getConnection();
      // MySQL can revert to the server charset on reset. MariaDB may keep
      // the negotiated charset, so check the actual session after a reset.
      this.restoreCharset = undefined;
      if (charset === 'utf8mb4' || charset === 'latin1') {
        await conn.reset();
        const [[session]] = await conn.query<mysql.RowDataPacket[]>(
          'SELECT @@character_set_client, @@character_set_connection, @@character_set_results',
        );
        if (Object.values(session).some(value => value !== charset)) this.restoreCharset = charset;
      }
      conn.release();
      this.pool = pool;
      this.config = config;
      this.options = options;
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    this.config = undefined;
    this.options = undefined;
    this.restoreCharset = undefined;
    this.active.clear();
    await pool?.end();
  }

  private async acquire(): Promise<PoolConnection> {
    const charset = this.restoreCharset;
    const raw = await new Promise<PoolConnection>((resolve, reject) => {
      this.pool!.pool.getConnection((err, client) => err ? reject(err) : resolve(client));
    });
    if (charset) {
      try {
        await raw.promise().query('SET NAMES ?', [charset]);
      } catch (error) {
        raw.destroy();
        throw error;
      }
    }
    return raw;
  }

  private async query(sql: string, values?: unknown[]) {
    if (!this.restoreCharset) return this.pool!.query<mysql.RowDataPacket[]>(sql, values);
    const conn = await this.acquire();
    try {
      return await conn.promise().query<mysql.RowDataPacket[]>(sql, values);
    } finally {
      conn.release();
    }
  }

  async ping(): Promise<boolean> {
    const [rows] = await this.query('SELECT 1');
    return Array.isArray(rows) && rows.length === 1;
  }

  async cancelQuery(): Promise<void> {
    const active = Array.from(this.active.keys()).at(-1);
    if (!active?.threadId || !this.options || this.active.get(active)) return;
    const { createConnection } = await import('mysql2/promise');
    const control = await createConnection(this.options);
    try {
      if (!this.active.has(active) || this.active.get(active)) return;
      const cancel = control.query('KILL QUERY ' + active.threadId);
      this.active.set(active, cancel);
      await cancel;
    } finally {
      await control.end();
    }
  }

  async getQueryPlan(query: string): Promise<string> {
    const [rows] = await this.query('EXPLAIN ' + query);
    return rows.map(row => [row.type, row.table, row.key, row.rows, row.Extra].join('\t')).join('\n');
  }

  async execute(query: string): Promise<QueryResult> {
    return this.run(query, MAX_RESULT_ROWS);
  }

  async exportQuery(query: string, maxRows: number): Promise<QueryResult> {
    if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new Error('Invalid MySQL export size');
    if (!isReadOnlyQuery(query, 'mysql')) throw new Error('Only read queries can be exported.');
    return this.run(query, maxRows);
  }

  private async run(query: string, limit: number): Promise<QueryResult> {
    const start = Date.now();
    let conn: mysql.PoolConnection | undefined;
    const readonly = this.config?.readonly;
    try {
      // A pooled query has no session affinity. Refuse transaction controls
      // instead of reporting a successful rollback on an unrelated connection.
      const statement = query.slice(firstSqlTokenOffset(query));
      if (/^(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|SET|USE)\b/i.test(statement)) {
        throw new Error('Session changes and explicit transactions are not supported on pooled MySQL connections.');
      }
      if (readonly && !isReadOnlyQuery(query, 'mysql')) {
        throw new Error('MySQL connection is read-only.');
      }
      const raw = await this.acquire();
      conn = raw.promise();
      this.active.set(conn, undefined);
      if (readonly) await conn.query('START TRANSACTION READ ONLY');
      const result = await readResult(raw, query, limit);
      return { ...result, executionTimeMs: Date.now() - start };
    } catch (err) {
      return {
        columns: [],
        rows: [],
        rowCount: 0,
        executionTimeMs: Date.now() - start,
        error: wrapError(err),
      };
    } finally {
      if (conn) await this.release(conn, !!readonly);
    }
  }

  private async release(conn: mysql.PoolConnection, readonly: boolean): Promise<void> {
    // Never return a connection to the pool while KILL QUERY is in flight.
    const cancel = this.active.get(conn);
    this.active.delete(conn);
    try {
      if (cancel) await cancel;
      if (readonly) await conn.rollback();
      conn.release();
    } catch (error) {
      conn.destroy();
      throw error;
    }
  }

  private async databases(): Promise<string[]> {
    const [rows] = await this.query('SHOW DATABASES');
    return rows.map(row => String(row.Database))
      .filter(name => !['information_schema', 'mysql', 'performance_schema', 'sys'].includes(name));
  }

  async getSchema(): Promise<SchemaObject[]> {
    const db = this.config?.database;
    if (!db) {
      const groups: SchemaObject[] = [];
      for (const name of await this.databases()) {
        groups.push({ type: 'schema', name, children: await this.schemaTables(name) });
      }
      return groups;
    }
    return this.schemaTables(db);
  }

  private async schemaTables(db: string): Promise<SchemaObject[]> {

    const [tables] = await this.query(`
      SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH AS total_bytes
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ?
      ORDER BY TABLE_NAME
    `, [db]);

    const [cols] = await this.query(`
      SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
      ORDER BY TABLE_NAME, ORDINAL_POSITION
    `, [db]);

    const [indexes] = await this.query(`
      SELECT TABLE_NAME, INDEX_NAME
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND INDEX_NAME != 'PRIMARY'
      GROUP BY TABLE_NAME, INDEX_NAME
      ORDER BY TABLE_NAME, INDEX_NAME
    `, [db]);

    const [triggers] = await this.query(`
      SELECT EVENT_OBJECT_TABLE, TRIGGER_NAME
      FROM information_schema.TRIGGERS
      WHERE TRIGGER_SCHEMA = ?
      ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME
    `, [db]);

    const colsMap = new Map<string, SchemaObject[]>();
    const colIndexMap = new Map<string, string[]>();

    // Build column-to-index mapping
    const [colIdxRaw] = await this.query(`
      SELECT TABLE_NAME, COLUMN_NAME, INDEX_NAME
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ?
    `, [db]);
    for (const row of colIdxRaw) {
      const key = `${row.TABLE_NAME}.${row.COLUMN_NAME}`;
      if (!colIndexMap.has(key)) colIndexMap.set(key, []);
      colIndexMap.get(key)!.push(row.INDEX_NAME);
    }

    for (const col of cols) {
      const tbl = col.TABLE_NAME;
      if (!colsMap.has(tbl)) colsMap.set(tbl, []);
      const isPk = col.COLUMN_KEY === 'PRI';
      const badges = [];
      if (isPk) badges.push('PK');
      const detail = `${col.COLUMN_TYPE}${badges.length ? ' (' + badges.join(', ') + ')' : ''}`;
      const indexNames = colIndexMap.get(`${tbl}.${col.COLUMN_NAME}`);
      const notNullable = col.IS_NULLABLE === 'NO' && !isPk;
      colsMap.get(tbl)!.push({
        name: col.COLUMN_NAME,
        type: 'column',
        schema: db,
        detail,
        indexNames: indexNames && indexNames.length > 0 ? indexNames : undefined,
        notNullable: notNullable || undefined,
      });
    }

    const idxMap = new Map<string, SchemaObject[]>();
    for (const idx of indexes) {
      const tbl = idx.TABLE_NAME;
      if (!idxMap.has(tbl)) idxMap.set(tbl, []);
      idxMap.get(tbl)!.push({
        name: idx.INDEX_NAME,
        type: 'index',
        schema: db,
      });
    }

    const trigMap = new Map<string, SchemaObject[]>();
    for (const trig of triggers) {
      const tbl = trig.EVENT_OBJECT_TABLE;
      if (!trigMap.has(tbl)) trigMap.set(tbl, []);
      trigMap.get(tbl)!.push({
        name: trig.TRIGGER_NAME,
        type: 'trigger',
        schema: db,
      });
    }

    const schema: SchemaObject[] = [];
    for (const tbl of tables) {
      const name = tbl.TABLE_NAME;
      const isView = tbl.TABLE_TYPE === 'VIEW';
      const children: SchemaObject[] = [];

      const tableCols = colsMap.get(name);
      if (tableCols) children.push(...tableCols);

      if (!isView) {
        const tableIdxs = idxMap.get(name);
        if (tableIdxs && tableIdxs.length > 0) {
          children.push({ name: 'Indexes', type: 'group', children: tableIdxs });
        }
        const tableTrigs = trigMap.get(name);
        if (tableTrigs && tableTrigs.length > 0) {
          children.push({ name: 'Triggers', type: 'group', children: tableTrigs });
        }
      }

      const rowEstimate = parseInt(String(tbl.TABLE_ROWS), 10) || 0;
      const totalBytes = parseInt(String(tbl.total_bytes), 10) || 0;

      schema.push({
        name,
        type: isView ? 'view' : 'table',
        schema: db,
        children,
        detail: isView ? undefined : formatTableDetail(rowEstimate, totalBytes),
        inaccessible: (!tableCols || tableCols.length === 0) ? true : undefined,
      });
    }

    return schema;
  }

  async getDDL(name: string, type: string, schema?: string): Promise<string> {
    if (type === 'table' || type === 'view') {
      const keyword = type === 'view' ? 'VIEW' : 'TABLE';
      const [rows] = await this.query(`SHOW CREATE ${keyword} ${quoteTable(name, schema, 'mysql')}`);
      const row = rows[0];
      return row?.['Create Table'] || row?.['Create View'] || `-- DDL not found for ${type} ${name}`;
    }
    if (type === 'index') {
      // Index names are scoped to their table in MySQL.
      const db = schema || this.config?.database;
      const [owners] = await this.query(
        'SELECT DISTINCT TABLE_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND INDEX_NAME = ? ORDER BY TABLE_NAME',
        [db, name],
      );
      const tables = await Promise.all(owners.map(row => this.getDDL(row.TABLE_NAME, 'table', db)));
      return tables.join(';\n\n') || '-- Index not found';
    }
    if (type === 'trigger') {
      const [rows] = await this.query(`SHOW CREATE TRIGGER ${quoteTable(name, schema, 'mysql')}`);
      const row = rows[0];
      return row?.['SQL Original Statement'] || `-- DDL not found for trigger ${name}`;
    }
    return `-- DDL generation not supported for ${type} "${name}"`;
  }

  async getTableInfo(name: string, schema?: string): Promise<TableInfo> {
    const db = schema || this.config?.database;
    const [colsRaw] = await this.query(`
      SELECT c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_KEY, c.COLUMN_DEFAULT, c.COLUMN_COMMENT
      FROM information_schema.COLUMNS c
      WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
      ORDER BY c.ORDINAL_POSITION
    `, [db, name]);

    const columns: ColumnInfo[] = colsRaw.map(row => ({
      name: row.COLUMN_NAME,
      dataType: row.COLUMN_TYPE,
      nullable: row.IS_NULLABLE === 'YES',
      isPrimaryKey: row.COLUMN_KEY === 'PRI',
      defaultValue: row.COLUMN_DEFAULT ?? undefined,
      comment: row.COLUMN_COMMENT || undefined,
    }));

    return { name, schema: db, columns };
  }

  async getEstimatedRowCount(name: string, schema?: string): Promise<number> {
    const db = schema || this.config?.database;
    const [rows] = await this.query(
      'SELECT TABLE_ROWS AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [db, name],
    );
    return Math.max(0, parseInt(String(rows[0]?.cnt), 10) || 0);
  }

  async getTableRowCount(name: string, schema?: string): Promise<number> {
    const db = schema || this.config?.database;
    const [rows] = await this.query(`SELECT COUNT(*) AS cnt FROM ${quoteTable(name, db, 'mysql')}`);
    return parseInt(String(rows[0]?.cnt), 10) || 0;
  }

  async getTableData(name: string, schema?: string, limit = MAX_RESULT_ROWS, offset = 0, orderBy?: SortColumn[]): Promise<QueryResult> {
    const db = schema || this.config?.database;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid MySQL page');
    let sql = `SELECT * FROM ${quoteTable(name, db, 'mysql')}`;
    if (orderBy && orderBy.length > 0) {
      const clauses = orderBy.map(s => `${quoteIdentifier(s.column, 'mysql')} ${s.direction === 'desc' ? 'DESC' : 'ASC'}`);
      sql += ` ORDER BY ${clauses.join(', ')}`;
    }
    sql += ` LIMIT ${limit} OFFSET ${offset}`;
    const result = await this.run(sql, limit);
    result.query = sql;

    if (!result.error && result.columns.length > 0) {
      const [metaRaw] = await this.query(`
        SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_TYPE
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      `, [db, name]);
      const byName = new Map(result.columns.map(c => [c.name, c]));
      for (const row of metaRaw) {
        const col = byName.get(row.COLUMN_NAME);
        if (!col) continue;
        col.nullable = row.IS_NULLABLE === 'YES';
        col.enumValues = enumValues(row.COLUMN_TYPE);
      }
    }
    return result;
  }

  async getIndexedColumns(name: string, schema?: string): Promise<Set<string>> {
    const db = schema || this.config?.database;
    const [rows] = await this.query(`
      SELECT COLUMN_NAME
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    `, [db, name]);
    return new Set(rows.map(r => r.COLUMN_NAME));
  }

  async getTableObjects(name: string, schema?: string): Promise<TableObjects> {
    const db = schema || this.config?.database;

    const [idxRows] = await this.query(`
      SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME != 'PRIMARY'
      ORDER BY INDEX_NAME, SEQ_IN_INDEX
    `, [db, name]);
    const indexes = new Map<string, IndexInfo>();
    for (const row of idxRows) {
      let index = indexes.get(row.INDEX_NAME);
      if (!index) {
        index = { name: row.INDEX_NAME, columns: [], unique: Number(row.NON_UNIQUE) === 0, type: row.INDEX_TYPE };
        indexes.set(index.name, index);
      }
      if (row.COLUMN_NAME != null) index.columns.push(row.COLUMN_NAME);
    }

    const [conRows] = await this.query(`
      SELECT tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, kcu.COLUMN_NAME, kcu.REFERENCED_COLUMN_NAME,
             kcu.REFERENCED_TABLE_SCHEMA, kcu.REFERENCED_TABLE_NAME, rc.DELETE_RULE, rc.UPDATE_RULE
      FROM information_schema.TABLE_CONSTRAINTS tc
      LEFT JOIN information_schema.KEY_COLUMN_USAGE kcu
        ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA AND tc.TABLE_NAME = kcu.TABLE_NAME
      LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
        ON tc.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND tc.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA AND tc.TABLE_NAME = rc.TABLE_NAME
      WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ?
      ORDER BY tc.CONSTRAINT_TYPE, tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
    `, [db, name]);
    const constraints = new Map<string, ConstraintInfo>();
    for (const row of conRows) {
      let constraint = constraints.get(row.CONSTRAINT_NAME);
      if (!constraint) {
        constraint = {
          name: row.CONSTRAINT_NAME, type: row.CONSTRAINT_TYPE, columns: [],
          referencedTable: row.REFERENCED_TABLE_NAME ? `${row.REFERENCED_TABLE_SCHEMA}.${row.REFERENCED_TABLE_NAME}` : undefined,
          onDelete: row.DELETE_RULE ?? undefined, onUpdate: row.UPDATE_RULE ?? undefined,
        };
        constraints.set(constraint.name, constraint);
      }
      if (row.COLUMN_NAME != null) constraint.columns.push(row.COLUMN_NAME);
      if (row.REFERENCED_COLUMN_NAME != null) (constraint.referencedColumns ??= []).push(row.REFERENCED_COLUMN_NAME);
    }

    // Triggers
    const [trigRaw] = await this.query(`
      SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT
      FROM information_schema.TRIGGERS
      WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?
      ORDER BY TRIGGER_NAME
    `, [db, name]);
    const triggers: TriggerInfo[] = trigRaw.map(row => ({
      name: row.TRIGGER_NAME,
      timing: row.ACTION_TIMING,
      events: row.EVENT_MANIPULATION,
      definition: row.ACTION_STATEMENT,
    }));

    return { indexes: [...indexes.values()], constraints: [...constraints.values()], triggers, sequences: [] };
  }

  async getTableStatistics(name: string, schema?: string): Promise<TableStatistic[]> {
    const db = schema || this.config?.database;

    const [rows] = await this.query(`
      SELECT TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH,
             DATA_LENGTH + INDEX_LENGTH AS total_size,
             DATA_FREE, AVG_ROW_LENGTH, AUTO_INCREMENT,
             CREATE_TIME, UPDATE_TIME, ENGINE, TABLE_COLLATION
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    `, [db, name]);
    const row = rows[0];

    const toNumber = (value: unknown): number | null => {
      if (value === null || value === undefined) return null;
      const parsed = typeof value === 'number' ? value : parseInt(String(value), 10);
      return Number.isFinite(parsed) ? parsed : null;
    };

    const toDate = (value: unknown): string | null => {
      if (!value) return null;
      if (value instanceof Date) return value.toISOString();
      return String(value);
    };

    return [
      { key: 'row_count', label: 'Row count (estimated)', value: toNumber(row?.TABLE_ROWS), unit: 'count' },
      { key: 'data_size', label: 'Data size', value: toNumber(row?.DATA_LENGTH), unit: 'bytes' },
      { key: 'indexes_size', label: 'Index size', value: toNumber(row?.INDEX_LENGTH), unit: 'bytes' },
      { key: 'total_size', label: 'Total size', value: toNumber(row?.total_size), unit: 'bytes' },
      { key: 'data_free', label: 'Free space', value: toNumber(row?.DATA_FREE), unit: 'bytes', badWhen: 'higher' },
      { key: 'avg_row_length', label: 'Avg row length', value: toNumber(row?.AVG_ROW_LENGTH), unit: 'bytes' },
      { key: 'auto_increment', label: 'Auto increment', value: row?.AUTO_INCREMENT ?? null, unit: 'count' },
      { key: 'create_time', label: 'Created', value: toDate(row?.CREATE_TIME), unit: 'date' },
      { key: 'last_modified', label: 'Last updated', value: toDate(row?.UPDATE_TIME), unit: 'date' },
      { key: 'engine', label: 'Engine', value: row?.ENGINE ?? null, unit: 'text' },
      { key: 'collation', label: 'Collation', value: row?.TABLE_COLLATION ?? null, unit: 'text' },
    ];
  }

  async getCompletions(): Promise<CompletionItem[]> {
    const db = this.config?.database;
    if (!db) {
      return (await this.databases()).map(label => ({ label, kind: 'schema' }));
    }
    const items: CompletionItem[] = [];

    const [tablesRaw] = await this.query(`
      SELECT TABLE_NAME, TABLE_TYPE
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ?
      ORDER BY TABLE_NAME
    `, [db]);
    for (const r of tablesRaw) {
      items.push({
        label: r.TABLE_NAME,
        kind: r.TABLE_TYPE === 'VIEW' ? 'view' : 'table',
      });
    }

    const [colsRaw] = await this.query(`
      SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
      ORDER BY TABLE_NAME, ORDINAL_POSITION
    `, [db]);

    for (const r of colsRaw) {
      items.push({
        label: r.COLUMN_NAME,
        kind: 'column',
        detail: r.COLUMN_TYPE,
        parent: r.TABLE_NAME,
        enumValues: enumValues(r.COLUMN_TYPE),
      });
    }

    return items;
  }
}

// Drain the complete response before releasing the connection, retaining only
// the requested window of the first result set, even for stored procedures.
function readResult(conn: PoolConnection, query: string, limit: number): Promise<Omit<QueryResult, 'executionTimeMs'>> {
  return new Promise((resolve, reject) => {
    const rows: QueryResult['rows'] = [];
    let columns: QueryColumn[] = [];
    let affectedRows: number | undefined;
    let truncated = false;
    let sets = 0;
    let isRow = false;
    conn.query(query)
      .on('fields', fields => {
        // mysql2 emits an array for a row set and undefined for an OK packet.
        isRow = false;
        if (!Array.isArray(fields)) return;
        isRow = true;
        if (++sets > 1) { truncated = true; return; }
        columns = fields.map((field: mysql.FieldPacket) => ({
          name: field.name,
          dataType: mysqlTypeToString(field.type, typeof field.flags === 'number' ? field.flags : undefined),
        }));
      })
      .on('result', row => {
        if (!sets) {
          affectedRows = row.affectedRows;
          columns = [{ name: 'status', dataType: 'string' }];
          rows.push({ status: `OK — ${affectedRows} row(s) affected` });
        } else if (isRow && sets === 1) {
          if (rows.length < limit) rows.push(row as mysql.RowDataPacket);
          else truncated = true;
        }
      })
      .on('error', reject)
      .on('end', () => resolve({ columns, rows, rowCount: rows.length, affectedRows, truncated }));
  });
}

function mysqlTypeToString(typeId: number | undefined, flags: number | undefined): string {
  // mysql2 FieldPacket.type values (from mysql2 constants)
  const map: Record<number, string> = {
    0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int',
    4: 'float', 5: 'double', 6: 'null', 7: 'timestamp',
    8: 'bigint', 9: 'mediumint', 10: 'date', 11: 'time',
    12: 'datetime', 13: 'year', 14: 'newdate',
    15: 'varchar', 16: 'bit', 245: 'json', 246: 'newdecimal',
    247: 'enum', 248: 'set', 249: 'tinyblob', 250: 'mediumblob',
    251: 'longblob', 252: 'blob', 253: 'varchar', 254: 'char',
    255: 'geometry',
  };
  let name = map[typeId ?? -1] || `type:${typeId}`;
  if (flags && (flags & 32) !== 0) name = `unsigned ${name}`;
  return name;
}
