import { randomUUID } from 'node:crypto';
import { requireAdapter } from '../adapters/adapterManager';
import type { ClickHouseClient } from '@clickhouse/client';
import { DatabaseDriver, CompletionItem } from '../types/driver';
import { ConnectionConfig } from '../types/connection';
import { QueryResult, QueryColumn, SortColumn, MAX_RESULT_ROWS } from '../types/query';
import { SchemaObject, TableInfo, ColumnInfo, TableObjects, TableStatistic, IndexInfo, DatabaseStatistics, DatabaseStatsOptions, TopTableEntry } from '../types/schema';
import { quoteIdentifier } from '../utils/queryHelpers';
import { wrapError } from '../utils/errors';

export class ClickHouseDriver implements DatabaseDriver {
  private client: ClickHouseClient | undefined;
  private abortController: AbortController | undefined;
  private database: string | undefined;
  private isReadonly = false;

  async connect(config: ConnectionConfig): Promise<void> {
    this.isReadonly = config.readonly === true;
    const protocol = config.ssl ? 'https' : 'http';
    this.database = config.database;
    this.client = requireAdapter('clickhouse').createClient({
      host: `${protocol}://${config.host}:${config.port}`,
      username: config.username || 'default',
      password: config.password || '',
      database: config.database || 'default',
      request_timeout: 30000,
    });
  }

  async disconnect(): Promise<void> {
    await this.client?.close();
    this.client = undefined;
  }

  async ping(): Promise<boolean> {
    const res = await this.client!.ping();
    if (!res.success) throw res.error;
    return true;
  }

  async cancelQuery(): Promise<void> {
    this.abortController?.abort();
  }

  async execute(query: string): Promise<QueryResult> {
    const start = Date.now();
    const abortController = new AbortController();
    this.abortController = abortController;
    try {
      const trimmed = query.trim().toUpperCase();
      const isSelect = trimmed.startsWith('SELECT') || trimmed.startsWith('SHOW') || trimmed.startsWith('DESCRIBE') || trimmed.startsWith('EXPLAIN');

      const nativeReadonly = this.isReadonly ? { clickhouse_settings: { readonly: '1' as const } } : {};
      if (!isSelect) {
        await this.client!.command({ query, abort_signal: abortController.signal, ...nativeReadonly });
        return {
          columns: [{ name: 'status', dataType: 'string' }],
          rows: [{ status: 'OK' }],
          rowCount: 1,
          executionTimeMs: Date.now() - start,
        };
      }

      const resultSet = await this.client!.query({ query, format: 'JSON', abort_signal: abortController.signal, ...nativeReadonly });
      const json = await resultSet.json<{
        meta: { name: string; type: string }[];
        data: Record<string, unknown>[];
        rows: number;
      }>();
      const executionTimeMs = Date.now() - start;

      const rows = json.data ?? [];
      const columns: QueryColumn[] = (json.meta ?? []).map(m => ({ name: m.name, dataType: m.type }));

      const truncated = rows.length > MAX_RESULT_ROWS;

      return {
        columns,
        rows: truncated ? rows.slice(0, MAX_RESULT_ROWS) : rows,
        rowCount: rows.length,
        executionTimeMs,
        truncated,
      };
    } catch (err) {
      return {
        columns: [],
        rows: [],
        rowCount: 0,
        executionTimeMs: Date.now() - start,
        error: wrapError(err),
      };
    }
  }

  async getSchema(): Promise<SchemaObject[]> {
    let userDbs: { name: string }[];

    if (this.database) {
      // Single-database mode: only fetch schema for the connected database
      userDbs = [{ name: this.database }];
    } else {
      const dbResult = await this.client!.query({
        query: 'SHOW DATABASES',
        format: 'JSONEachRow',
      });
      const databases = await dbResult.json<{ name: string }[]>();

      userDbs = databases.filter(db =>
        db.name !== 'system' && db.name !== 'INFORMATION_SCHEMA' && db.name !== 'information_schema'
      );
    }

    if (userDbs.length === 0) return [];

    // Batch: fetch all tables and columns for user databases in two queries
    const dbNames = userDbs.map(db => db.name);

    const tablesResult = await this.client!.query({
      query: 'SELECT database, name, engine, total_rows, total_bytes FROM system.tables WHERE database IN ({dbs:Array(String)})',
      format: 'JSONEachRow',
      query_params: { dbs: dbNames },
    });
    const allTables = await tablesResult.json<{ database: string; name: string; engine: string; total_rows: number; total_bytes: number }[]>();

    const colsResult = await this.client!.query({
      query: 'SELECT database, table, name, type, comment FROM system.columns WHERE database IN ({dbs:Array(String)})',
      format: 'JSONEachRow',
      query_params: { dbs: dbNames },
    });
    const allCols = await colsResult.json<{
      database: string; table: string; name: string; type: string; comment: string;
    }[]>();

    // Build columns map: "db.table" -> SchemaObject[]
    const colsMap = new Map<string, SchemaObject[]>();
    for (const c of allCols) {
      const key = `${c.database}.${c.table}`;
      if (!colsMap.has(key)) colsMap.set(key, []);
      colsMap.get(key)!.push({
        name: c.name,
        type: 'column' as const,
        schema: c.database,
        detail: c.type,
        comment: c.comment || undefined,
      });
    }

    // Group tables by database
    const tablesByDb = new Map<string, typeof allTables>();
    for (const t of allTables) {
      if (!tablesByDb.has(t.database)) tablesByDb.set(t.database, []);
      tablesByDb.get(t.database)!.push(t);
    }

    const schema: SchemaObject[] = [];
    for (const db of userDbs) {
      const tables = tablesByDb.get(db.name) || [];
      const tableChildren: SchemaObject[] = tables.map(t => ({
        name: t.name,
        type: 'table' as const,
        schema: db.name,
        children: colsMap.get(`${db.name}.${t.name}`) || [],
        detail: formatChRowCount(t.total_rows, t.total_bytes),
      }));

      schema.push({
        name: db.name,
        type: 'database',
        children: tableChildren,
      });
    }

    return schema;
  }

  async getDDL(name: string, type: string, schema?: string): Promise<string> {
    const db = schema || 'default';
    if (type === 'table') {
      const result = await this.client!.query({
        query: `SHOW CREATE TABLE ${quoteIdentifier(db)}.${quoteIdentifier(name)}`,
        format: 'JSONEachRow',
      });
      const rows = await result.json<{ statement: string }[]>();
      return rows[0]?.statement || `-- DDL not found for table ${name}`;
    }
    return `-- DDL generation not supported for ${type} "${name}"`;
  }

  async getTableInfo(name: string, schema?: string): Promise<TableInfo> {
    const db = schema || 'default';
    const result = await this.client!.query({
      query: `SELECT name, type, default_kind, default_expression, comment, is_in_primary_key
              FROM system.columns
              WHERE database = {db:String} AND table = {table:String}
              ORDER BY position`,
      format: 'JSONEachRow',
      query_params: { db, table: name },
    });
    const colRows = await result.json<{
      name: string;
      type: string;
      default_kind: string;
      default_expression: string;
      comment: string;
      is_in_primary_key: number | string;
    }[]>();

    const columns: ColumnInfo[] = colRows.map(row => ({
      name: row.name,
      dataType: row.type,
      nullable: row.type.startsWith('Nullable'),
      // MergeTree tables use ORDER BY as the primary key when no explicit
      // PRIMARY KEY is declared. system.columns exposes that resolved key,
      // unlike DESCRIBE TABLE, so Compare Tables can match ClickHouse rows
      // without asking the user to guess the key columns.
      isPrimaryKey: Number(row.is_in_primary_key) === 1,
      defaultValue: row.default_expression || undefined,
      comment: row.comment || undefined,
    }));

    return { name, schema: db, columns };
  }

  async getEstimatedRowCount(name: string, schema?: string): Promise<number> {
    const db = schema || 'default';
    const result = await this.client!.query({
      query: 'SELECT total_rows AS cnt FROM system.tables WHERE database = {db:String} AND name = {name:String}',
      format: 'JSONEachRow',
      query_params: { db, name },
    });
    const rows = await result.json<{ cnt: number }[]>();
    return Math.max(0, parseInt(String(rows[0]?.cnt), 10) || 0);
  }

  async getTableRowCount(name: string, schema?: string): Promise<number> {
    const db = schema || 'default';
    const result = await this.execute(`SELECT COUNT(*) AS cnt FROM ${quoteIdentifier(db)}.${quoteIdentifier(name)}`);
    return parseInt(String(result.rows[0]?.cnt), 10) || 0;
  }

  async getTableData(name: string, schema?: string, limit = MAX_RESULT_ROWS, offset = 0, orderBy?: SortColumn[]): Promise<QueryResult> {
    const db = schema || 'default';
    let sql = `SELECT * FROM ${quoteIdentifier(db)}.${quoteIdentifier(name)}`;
    if (orderBy && orderBy.length > 0) {
      const clauses = orderBy.map(s => `${quoteIdentifier(s.column)} ${s.direction === 'desc' ? 'DESC' : 'ASC'}`);
      sql += ` ORDER BY ${clauses.join(', ')}`;
    }
    sql += ` LIMIT ${limit} OFFSET ${offset}`;
    const result = await this.execute(sql);
    result.query = sql;
    return result;
  }

  async getTableObjects(name: string, schema?: string): Promise<TableObjects> {
    const db = schema || this.database || 'default';

    // Data skipping indices
    const result = await this.client!.query({
      query: 'SELECT name, expr, type FROM system.data_skipping_indices WHERE database = {db:String} AND table = {name:String}',
      format: 'JSONEachRow',
      query_params: { db, name },
    });
    const rawIndexes = await result.json<{ name: string; expr: string; type: string }[]>();

    const indexes: IndexInfo[] = rawIndexes.map(row => ({
      name: row.name,
      columns: [row.expr],
      unique: false,
      type: row.type,
    }));

    // ClickHouse has no constraints, triggers, or sequences
    return { indexes, constraints: [], triggers: [], sequences: [] };
  }

  async getTableStatistics(name: string, schema?: string): Promise<TableStatistic[]> {
    const db = schema || this.database || 'default';

    const result = await this.client!.query({
      query: `SELECT total_rows, total_bytes,
                     total_bytes_uncompressed,
                     lifetime_rows, lifetime_bytes,
                     engine, metadata_modification_time
              FROM system.tables
              WHERE database = {db:String} AND name = {name:String}`,
      format: 'JSONEachRow',
      query_params: { db, name },
    });
    const rows = await result.json<{
      total_rows: string | number | null;
      total_bytes: string | number | null;
      total_bytes_uncompressed: string | number | null;
      lifetime_rows: string | number | null;
      lifetime_bytes: string | number | null;
      engine: string | null;
      metadata_modification_time: string | null;
    }[]>();
    const row = rows[0];

    const toNumber = (value: unknown): number | null => {
      if (value === null || value === undefined) return null;
      const parsed = typeof value === 'number' ? value : parseInt(String(value), 10);
      return Number.isFinite(parsed) ? parsed : null;
    };

    // system.tables.total_rows is NULL for views. Statistics comparison still
    // needs a useful count, so use an exact query only when the fast metadata
    // value is unavailable. Keep NULL on query errors rather than reporting a
    // misleading zero.
    let rowCount = toNumber(row?.total_rows);
    if (rowCount === null && row) {
      const countResult = await this.execute(
        `SELECT COUNT(*) AS cnt FROM ${quoteIdentifier(db)}.${quoteIdentifier(name)}`,
      );
      if (!countResult.error) rowCount = toNumber(countResult.rows[0]?.cnt);
    }

    // Part stats are only populated for MergeTree-family engines.
    let activeParts: number | null = null;
    let totalParts: number | null = null;
    let lastModified: string | null = null;
    try {
      const partsRes = await this.client!.query({
        query: `SELECT
                  countIf(active) AS active_parts,
                  count() AS total_parts,
                  formatDateTime(maxIf(modification_time, active), '%FT%TZ', 'UTC') AS last_modified
                FROM system.parts
                WHERE database = {db:String} AND table = {name:String}`,
        format: 'JSONEachRow',
        query_params: { db, name },
      });
      const partsRows = await partsRes.json<{ active_parts: string | number; total_parts: string | number; last_modified: string | null }[]>();
      if (partsRows[0]) {
        activeParts = parseInt(String(partsRows[0].active_parts), 10);
        totalParts = parseInt(String(partsRows[0].total_parts), 10);
        if (!Number.isFinite(activeParts)) activeParts = null;
        if (!Number.isFinite(totalParts)) totalParts = null;
        lastModified = partsRows[0].last_modified && partsRows[0].last_modified !== '1970-01-01T00:00:00Z'
          ? partsRows[0].last_modified
          : null;
      }
    } catch { /* system.parts unavailable for non-MergeTree tables */ }

    const totalBytes = toNumber(row?.total_bytes);
    const uncompressedBytes = toNumber(row?.total_bytes_uncompressed);
    const compressionRatio = totalBytes !== null && uncompressedBytes !== null && totalBytes > 0
      ? Number((uncompressedBytes / totalBytes).toFixed(2))
      : null;

    return [
      { key: 'row_count', label: 'Row count', value: rowCount, unit: 'count' },
      { key: 'total_size', label: 'Total size (compressed)', value: totalBytes, unit: 'bytes' },
      { key: 'uncompressed_size', label: 'Total size (uncompressed)', value: uncompressedBytes, unit: 'bytes' },
      { key: 'compression_ratio', label: 'Compression ratio', value: compressionRatio, unit: 'text' },
      { key: 'active_parts', label: 'Active parts', value: activeParts, unit: 'count' },
      { key: 'total_parts', label: 'Total parts', value: totalParts, unit: 'count' },
      { key: 'lifetime_rows', label: 'Lifetime rows inserted', value: toNumber(row?.lifetime_rows), unit: 'count' },
      { key: 'lifetime_bytes', label: 'Lifetime bytes inserted', value: toNumber(row?.lifetime_bytes), unit: 'bytes' },
      { key: 'engine', label: 'Engine', value: row?.engine ?? null, unit: 'text' },
      { key: 'metadata_modified', label: 'Metadata modified', value: row?.metadata_modification_time ?? null, unit: 'date' },
      { key: 'last_modified', label: 'Latest active part write', value: lastModified, unit: 'date' },
    ];
  }

  async getDatabaseStatistics(options: DatabaseStatsOptions = {}): Promise<DatabaseStatistics> {
    const database = this.database ?? 'default';
    const hidden = options.hiddenSchemas ?? options.hiddenSchemasByDatabase?.[database] ?? [];
    if (options.hiddenDatabases?.includes(database) || hidden.includes(database)) throw new Error('Database is hidden.');
    const limit = Math.floor(Math.max(1, Math.min(options.topTablesLimit ?? 50, 500)));
    const dbParams = { db: database };
    const toNumber = (value: unknown): number | null => {
      const number = value == null ? NaN : Number(value);
      return Number.isFinite(number) ? number : null;
    };
    const overviewRes = await this.client!.query({
      query: `SELECT countIf(NOT endsWith(engine, 'View')) AS tables,
                     countIf(endsWith(engine, 'View')) AS views,
                     sum(total_bytes) AS bytes
              FROM system.tables WHERE database = {db:String}`,
      format: 'JSONEachRow',
      query_params: dbParams,
    });
    const [overview] = await overviewRes.json<{ tables: string; views: string; bytes: string | null }[]>();
    const tableRes = await this.client!.query({
      query: `SELECT name, total_rows, total_bytes
              FROM system.tables
              WHERE database = {db:String} AND NOT endsWith(engine, 'View')
              ORDER BY total_bytes DESC NULLS LAST, name
              LIMIT {limit:UInt32}`,
      format: 'JSONEachRow',
      query_params: { ...dbParams, limit },
    });
    const tables = await tableRes.json<{ name: string; total_rows: string | null; total_bytes: string | null }[]>();
    const topTables: TopTableEntry[] = tables.map(row => ({
      name: row.name,
      schema: database,
      rowCount: toNumber(row.total_rows),
      sizeBytes: toNumber(row.total_bytes),
      indexesSizeBytes: null,
      deadTuplesPct: null,
      lastVacuum: null,
    }));

    const counter = async (query: string, queryId?: string) => {
      try {
        const response = await this.client!.query({
          query,
          format: 'JSONEachRow',
          query_id: queryId,
          query_params: queryId ? { ...dbParams, queryId } : dbParams,
        });
        const [row] = await response.json<{ value: string | number }[]>();
        return toNumber(row?.value);
      } catch { return null; }
    };

    const activeParts = await counter('SELECT count() AS value FROM system.parts WHERE active AND database = {db:String}');
    const runningQueries = await counter(
      'SELECT count() AS value FROM system.processes WHERE current_database = {db:String} AND query_id != {queryId:String}',
      randomUUID(),
    );

    return {
      databaseName: database,
      overview: [
        { key: 'db_name', label: 'Database', value: database, unit: 'text' },
        { key: 'db_size', label: 'Total size (compressed)', value: toNumber(overview?.bytes), unit: 'bytes' },
        { key: 'table_count', label: 'Tables', value: toNumber(overview?.tables), unit: 'count' },
        { key: 'view_count', label: 'Views', value: toNumber(overview?.views), unit: 'count' },
      ],
      topTables,
      connectionLevel: [
        { key: 'active_parts', label: 'Active parts', value: activeParts, unit: 'count' },
        { key: 'running_queries', label: 'Running queries', value: runningQueries, unit: 'count' },
      ],
    };
  }

  async getCompletions(): Promise<CompletionItem[]> {
    const items: CompletionItem[] = [];

    const tablesRes = await this.client!.query({
      query: 'SELECT database, name, engine FROM system.tables WHERE database NOT IN (\'system\',\'INFORMATION_SCHEMA\',\'information_schema\')',
      format: 'JSONEachRow',
    });
    const tables = await tablesRes.json<{ database: string; name: string; engine: string }[]>();
    for (const t of tables) {
      items.push({ label: t.name, kind: t.engine.includes('View') ? 'view' : 'table', detail: t.database });
    }

    const colsRes = await this.client!.query({
      query: 'SELECT table, name, type FROM system.columns WHERE database NOT IN (\'system\',\'INFORMATION_SCHEMA\',\'information_schema\')',
      format: 'JSONEachRow',
    });
    const cols = await colsRes.json<{ table: string; name: string; type: string }[]>();
    for (const c of cols) {
      items.push({ label: c.name, kind: 'column', detail: c.type, parent: c.table });
    }

    return items;
  }
}

function formatChRowCount(rows: number, bytes: number): string | undefined {
  if (!rows && !bytes) return undefined;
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
  return parts.join(' · ') || undefined;
}
