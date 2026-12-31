import type * as sql from 'mssql';
import { DatabaseDriver, CompletionItem } from '../types/driver';
import { ConnectionConfig } from '../types/connection';
import { QueryResult, QueryColumn, SortColumn, MAX_RESULT_ROWS } from '../types/query';
import {
  SchemaObject, TableInfo, ColumnInfo, TableObjects, TableStatistic,
  IndexInfo, ConstraintInfo, TriggerInfo,
} from '../types/schema';
import { wrapError } from '../utils/errors';

function mssqlQuote(name: string): string {
  return `[${name.replace(/]/g, ']]')}]`;
}

interface MssqlColumn {
  name: string;
  data_type: string | null;
  max_length: number;
  precision: number;
  scale: number;
  is_nullable: boolean;
  pk_ordinal: number | null;
  default_value: string | null;
  computed_definition: string | null;
  is_persisted: boolean | null;
  identity_seed: number | string | null;
  identity_increment: number | string | null;
}

interface MssqlConstraint {
  constraint_name: string;
  type_desc: string;
  columns: string | null;
  ref_schema: string | null;
  ref_table: string | null;
  ref_columns: string | null;
  on_delete: string | null;
  on_update: string | null;
  check_expr: string | null;
}

const primaryKeyJoin = `LEFT JOIN (
  SELECT ic.object_id, ic.column_id, ic.key_ordinal
  FROM sys.index_columns ic
  JOIN sys.indexes i ON ic.object_id = i.object_id AND ic.index_id = i.index_id
  WHERE i.is_primary_key = 1 AND ic.key_ordinal > 0
) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id`;

export class MssqlDriver implements DatabaseDriver {
  private sql?: typeof sql;
  private config: sql.config | undefined;
  private pool: sql.ConnectionPool | undefined;
  private currentRequest: sql.Request | undefined;

  async connect(config: ConnectionConfig): Promise<void> {
    const mssqlConfig: sql.config = {
      server: config.host || 'localhost',
      port: config.port || 1433,
      user: config.username,
      password: config.password,
      database: config.database || 'master',
      options: {
        encrypt: config.ssl !== false,
        trustServerCertificate: !config.ssl,
      },
      requestTimeout: 30000,
      connectionTimeout: 15000,
    };

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mssql: typeof sql = require('mssql');
    const pool = new mssql.ConnectionPool(mssqlConfig);
    await pool.connect();
    this.pool = pool;
    this.sql = mssql;
    this.config = mssqlConfig;
  }

  async disconnect(): Promise<void> {
    await this.pool?.close();
    this.pool = undefined;
    this.sql = undefined;
    this.config = undefined;
  }

  async ping(): Promise<boolean> {
    const result = await this.pool!.request().query('SELECT 1 AS ok');
    return result.recordset[0]?.ok === 1;
  }

  async cancelQuery(): Promise<void> {
    this.currentRequest?.cancel();
  }

  async getQueryPlan(query: string): Promise<string> {
    if (!this.sql || !this.config) throw new Error('SQL Server is not connected');
    // A separate pool keeps the session's SHOWPLAN setting out of ordinary queries.
    const pool = new this.sql.ConnectionPool({ ...this.config, pool: { max: 1 } });
    await pool.connect();
    const transaction = new this.sql.Transaction(pool);
    try {
      await transaction.begin();
      try {
        await transaction.request().batch('SET SHOWPLAN_TEXT ON');
        const result = await transaction.request().batch(query);
        return result.recordsets instanceof Array
          ? result.recordsets.flatMap(rows => rows.map(row => Object.values(row).join(' '))).join('\n')
          : '';
      } finally {
        try {
          await transaction.request().batch('SET SHOWPLAN_TEXT OFF');
        } finally {
          await transaction.rollback().catch(() => {});
        }
      }
    } finally {
      await pool.close();
    }
  }

  async execute(query: string): Promise<QueryResult> {
    return this.executeRequest(query, true);
  }

  async exportQuery(query: string, maxRows: number): Promise<QueryResult> {
    return this.executeRequest(query, false, maxRows);
  }

  private async executeRequest(query: string, cancelable: boolean, maxRows = MAX_RESULT_ROWS): Promise<QueryResult> {
    const start = Date.now();
    const request = this.pool!.request();
    if (cancelable) this.currentRequest = request;
    try {
      const result = await request.query<Record<string, unknown>>(query);
      const executionTimeMs = Date.now() - start;

      if (!result.recordset) {
        const affected = result.rowsAffected.reduce((a: number, b: number) => a + b, 0);
        return {
          columns: [],
          rows: [],
          rowCount: 0,
          affectedRows: affected,
          executionTimeMs,
        };
      }

      const columns: QueryColumn[] = Object.entries(result.recordset.columns).map(
        ([name, col]) => ({
          name,
          dataType: mapMssqlType(col.type),
          nullable: col.nullable,
        })
      );

      const rows = result.recordset;
      const truncated = rows.length > maxRows;

      return {
        columns,
        rows: truncated ? rows.slice(0, maxRows) : rows,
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
    } finally {
      if (this.currentRequest === request) this.currentRequest = undefined;
    }
  }

  async getSchema(): Promise<SchemaObject[]> {
    const result = await this.pool!.request().query(`
      SELECT s.name AS schema_name, o.name AS table_name, o.type AS obj_type,
             c.name AS column_name, ty.name AS data_type, c.max_length, c.precision,
             c.scale, c.is_nullable, pk.key_ordinal AS pk_ordinal
      FROM sys.objects o
      JOIN sys.schemas s ON o.schema_id = s.schema_id
      JOIN sys.columns c ON c.object_id = o.object_id
      LEFT JOIN sys.types ty ON c.user_type_id = ty.user_type_id
      ${primaryKeyJoin}
      WHERE o.type IN ('U', 'V')
      ORDER BY s.name, o.name, c.column_id
    `);

    const schemas: SchemaObject[] = [];
    let schema: SchemaObject | undefined;
    let table: SchemaObject | undefined;
    for (const row of result.recordset) {
      if (!schema || schema.name !== row.schema_name) {
        schema = { name: row.schema_name, type: 'schema', children: [] };
        schemas.push(schema);
        table = undefined;
      }
      if (!table || table.name !== row.table_name) {
        table = {
          name: row.table_name,
          type: row.obj_type.trim() === 'V' ? 'view' : 'table',
          schema: schema.name,
          children: [],
        };
        schema.children!.push(table);
      }
      // A user can see the column without permission to see its alias type.
      const type = formatMssqlColumnType(row.data_type ?? 'unknown', row.max_length, row.precision, row.scale);
      table.children!.push({
        name: row.column_name,
        type: 'column',
        schema: schema.name,
        detail: row.pk_ordinal ? `${type} (PK)` : type,
        notNullable: row.is_nullable || row.pk_ordinal ? undefined : true,
      });
    }
    return schemas;
  }

  private async readTableColumns(name: string, schema: string): Promise<MssqlColumn[]> {
    const result = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schema)
      .input('table', this.sql!.NVarChar, name)
      .query<MssqlColumn>(`
        SELECT c.name,
               CASE WHEN ty.is_user_defined = 1
                    THEN QUOTENAME(SCHEMA_NAME(ty.schema_id)) + '.' + QUOTENAME(ty.name)
                    ELSE ty.name END AS data_type,
               c.max_length, c.precision, c.scale,
               c.is_nullable, pk.key_ordinal AS pk_ordinal, dc.definition AS default_value,
               cc.definition AS computed_definition, cc.is_persisted,
               idc.seed_value AS identity_seed, idc.increment_value AS identity_increment
        FROM sys.columns c
        JOIN sys.objects o ON c.object_id = o.object_id
        JOIN sys.schemas s ON o.schema_id = s.schema_id
        LEFT JOIN sys.types ty ON c.user_type_id = ty.user_type_id
        ${primaryKeyJoin}
        LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
        LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
        LEFT JOIN sys.identity_columns idc ON idc.object_id = c.object_id AND idc.column_id = c.column_id
        WHERE s.name = @schema AND o.name = @table AND o.type IN ('U', 'V')
        ORDER BY c.column_id
      `);

    return result.recordset;
  }

  async getTableInfo(name: string, schema?: string): Promise<TableInfo> {
    const schemaName = schema || 'dbo';
    const columns: ColumnInfo[] = (await this.readTableColumns(name, schemaName)).map(row => ({
      name: row.name,
      dataType: formatMssqlColumnType(row.data_type ?? 'unknown', row.max_length, row.precision, row.scale),
      nullable: row.is_nullable,
      isPrimaryKey: row.pk_ordinal !== null,
      defaultValue: row.default_value ?? undefined,
    }));
    return { name, schema: schemaName, columns };
  }

  async getTableData(name: string, schema?: string, limit = MAX_RESULT_ROWS, offset = 0, orderBy?: SortColumn[]): Promise<QueryResult> {
    const schemaName = schema || 'dbo';
    const table = `${mssqlQuote(schemaName)}.${mssqlQuote(name)}`;

    let orderClause: string;
    if (orderBy && orderBy.length > 0) {
      orderClause = orderBy.map(s =>
        `${mssqlQuote(s.column)} ${s.direction === 'desc' ? 'DESC' : 'ASC'}`
      ).join(', ');
    } else {
      orderClause = '(SELECT NULL)';
    }

    const sql_query = `SELECT * FROM ${table} ORDER BY ${orderClause} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`;
    const result = await this.executeRequest(sql_query, false, limit);
    result.query = sql_query;
    return result;
  }

  async getTableRowCount(name: string, schema?: string): Promise<number> {
    const schemaName = schema || 'dbo';
    const result = await this.pool!.request().query<{ cnt: number | string }>(
      `SELECT COUNT_BIG(*) AS cnt FROM ${mssqlQuote(schemaName)}.${mssqlQuote(name)}`,
    );
    return Number(result.recordset[0].cnt);
  }

  async getEstimatedRowCount(name: string, schema?: string): Promise<number> {
    const schemaName = schema || 'dbo';
    const result = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schemaName)
      .input('table', this.sql!.NVarChar, name)
      .query(`
        SELECT SUM(p.rows) AS cnt
        FROM sys.partitions p
        JOIN sys.tables t ON p.object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE s.name = @schema AND t.name = @table AND p.index_id IN (0, 1)
      `);
    return Math.max(0, parseInt(String(result.recordset[0]?.cnt), 10) || 0);
  }

  async getDDL(name: string, type: string, schema?: string): Promise<string> {
    const schemaName = schema || 'dbo';
    if (type === 'view') {
      const result = await this.pool!.request()
        .input('schema', this.sql!.NVarChar, schemaName)
        .input('name', this.sql!.NVarChar, name)
        .query(`
          SELECT m.definition
          FROM sys.sql_modules m
          JOIN sys.views v ON m.object_id = v.object_id
          JOIN sys.schemas s ON v.schema_id = s.schema_id
          WHERE s.name = @schema AND v.name = @name
        `);
      return result.recordset[0]?.definition || `-- DDL not found for view ${name}`;
    }

    if (type === 'table') {
      const columns = await this.readTableColumns(name, schemaName);
      const cols: string[] = [];
      for (const column of columns) {
        // Type metadata may be hidden even when the column is visible.
        if (!column.data_type) return `-- DDL not found for table ${name}`;
        const identifier = mssqlQuote(column.name);
        if (column.computed_definition) {
          cols.push(`  ${identifier} AS ${column.computed_definition}${column.is_persisted ? ' PERSISTED' : ''}`);
          continue;
        }
        const type = formatMssqlColumnType(column.data_type, column.max_length, column.precision, column.scale);
        const identity = column.identity_seed === null ? '' : ` IDENTITY(${column.identity_seed}, ${column.identity_increment})`;
        const nullable = column.is_nullable ? ' NULL' : ' NOT NULL';
        const defaultValue = column.default_value === null ? '' : ` DEFAULT ${column.default_value}`;
        cols.push(`  ${identifier} ${type}${identity}${nullable}${defaultValue}`);
      }
      if (!cols.length) return `-- DDL not found for table ${name}`;
      const pkCols = columns.filter(column => column.pk_ordinal !== null)
        .sort((left, right) => left.pk_ordinal! - right.pk_ordinal!)
        .map(column => mssqlQuote(column.name));
      if (pkCols.length > 0) {
        cols.push(`  PRIMARY KEY (${pkCols.join(', ')})`);
      }
      return `CREATE TABLE ${mssqlQuote(schemaName)}.${mssqlQuote(name)} (\n${cols.join(',\n')}\n);`;
    }

    return `-- DDL generation not supported for ${type} "${name}"`;
  }

  async getCompletions(): Promise<CompletionItem[]> {
    const items: CompletionItem[] = [];

    const tablesRes = await this.pool!.request().query(`
      SELECT s.name AS schema_name, t.name AS table_name, t.type AS obj_type
      FROM sys.objects t
      JOIN sys.schemas s ON t.schema_id = s.schema_id
      WHERE t.type IN ('U', 'V')
    `);
    for (const t of tablesRes.recordset) {
      items.push({
        label: t.table_name,
        kind: t.obj_type.trim() === 'V' ? 'view' : 'table',
        detail: t.schema_name,
      });
    }

    const colsRes = await this.pool!.request().query(`
      SELECT o.name AS table_name, c.name AS column_name, ty.name AS data_type
      FROM sys.columns c
      JOIN sys.objects o ON c.object_id = o.object_id
      JOIN sys.types ty ON c.user_type_id = ty.user_type_id
      WHERE o.type IN ('U', 'V')
    `);
    for (const c of colsRes.recordset) {
      items.push({
        label: c.column_name,
        kind: 'column',
        detail: c.data_type,
        parent: c.table_name,
      });
    }

    return items;
  }

  async getIndexedColumns(name: string, schema?: string): Promise<Set<string>> {
    const schemaName = schema || 'dbo';
    const result = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schemaName)
      .input('table', this.sql!.NVarChar, name)
      .query<{ name: string }>(`
        SELECT DISTINCT c.name
        FROM sys.index_columns ic
        JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
        JOIN sys.indexes i ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        JOIN sys.tables t ON i.object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE s.name = @schema AND t.name = @table AND i.is_primary_key = 0
      `);
    return new Set(result.recordset.map(r => r.name));
  }

  async getTableObjects(name: string, schema?: string): Promise<TableObjects> {
    const schemaName = schema || 'dbo';

    const indexResult = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schemaName)
      .input('table', this.sql!.NVarChar, name)
      .query<{ name: string; is_unique: boolean; type_desc: string; columns: string }>(`
        SELECT i.name, i.is_unique, i.type_desc,
               STRING_AGG(STRING_ESCAPE(c.name, 'json'), '","') WITHIN GROUP (ORDER BY ic.key_ordinal) AS columns
        FROM sys.indexes i
        JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id
        JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
        JOIN sys.tables t ON i.object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE s.name = @schema AND t.name = @table AND i.is_primary_key = 0 AND i.name IS NOT NULL
          AND ic.is_included_column = 0
        GROUP BY i.name, i.is_unique, i.type_desc
      `);
    const indexes: IndexInfo[] = indexResult.recordset.map(r => ({
      name: r.name,
      columns: parseColumnNames(r.columns),
      unique: r.is_unique,
      type: r.type_desc,
    }));

    const constraintResult = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schemaName)
      .input('table', this.sql!.NVarChar, name)
      .query<MssqlConstraint>(`
        SELECT
          kc.name AS constraint_name,
          kc.type_desc,
          STRING_AGG(STRING_ESCAPE(c.name, 'json'), '","') WITHIN GROUP (ORDER BY ic.key_ordinal) AS columns,
          CAST(NULL AS nvarchar(128)) AS ref_schema,
          CAST(NULL AS nvarchar(128)) AS ref_table,
          CAST(NULL AS nvarchar(max)) AS ref_columns,
          CAST(NULL AS nvarchar(60)) AS on_delete,
          CAST(NULL AS nvarchar(60)) AS on_update,
          CAST(NULL AS nvarchar(max)) AS check_expr
        FROM sys.key_constraints kc
        JOIN sys.tables t ON kc.parent_object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        JOIN sys.index_columns ic ON kc.unique_index_id = ic.index_id AND kc.parent_object_id = ic.object_id
        JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
        WHERE s.name = @schema AND t.name = @table AND ic.key_ordinal > 0
        GROUP BY kc.name, kc.type_desc

        UNION ALL

        SELECT
          fk.name, 'FOREIGN_KEY_CONSTRAINT',
          STRING_AGG(STRING_ESCAPE(pc.name, 'json'), '","') WITHIN GROUP (ORDER BY fkc.constraint_column_id),
          rs.name, rt.name,
          STRING_AGG(STRING_ESCAPE(rc.name, 'json'), '","') WITHIN GROUP (ORDER BY fkc.constraint_column_id),
          fk.delete_referential_action_desc,
          fk.update_referential_action_desc,
          NULL
        FROM sys.foreign_keys fk
        JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id
        JOIN sys.columns pc ON fkc.parent_object_id = pc.object_id AND fkc.parent_column_id = pc.column_id
        JOIN sys.columns rc ON fkc.referenced_object_id = rc.object_id AND fkc.referenced_column_id = rc.column_id
        JOIN sys.tables t ON fk.parent_object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        JOIN sys.tables rt ON fk.referenced_object_id = rt.object_id
        JOIN sys.schemas rs ON rt.schema_id = rs.schema_id
        WHERE s.name = @schema AND t.name = @table
        GROUP BY fk.name, rs.name, rt.name,
                 fk.delete_referential_action_desc, fk.update_referential_action_desc

        UNION ALL

        SELECT cc.name, 'CHECK_CONSTRAINT', NULL, NULL, NULL, NULL, NULL, NULL, cc.definition
        FROM sys.check_constraints cc
        JOIN sys.tables t ON cc.parent_object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE s.name = @schema AND t.name = @table
      `);

    const constraints: ConstraintInfo[] = constraintResult.recordset.map(r => {
      const typeDesc = r.type_desc;
      let type: ConstraintInfo['type'];
      if (typeDesc.includes('PRIMARY')) type = 'PRIMARY KEY';
      else if (typeDesc.includes('UNIQUE')) type = 'UNIQUE';
      else if (typeDesc.includes('FOREIGN')) type = 'FOREIGN KEY';
      else type = 'CHECK';

      return {
        name: r.constraint_name,
        type,
        columns: r.columns ? parseColumnNames(r.columns) : [],
        referencedTable: r.ref_table ? `${r.ref_schema}.${r.ref_table}` : undefined,
        referencedColumns: r.ref_columns ? parseColumnNames(r.ref_columns) : undefined,
        onDelete: r.on_delete?.replace(/_/g, ' ') || undefined,
        onUpdate: r.on_update?.replace(/_/g, ' ') || undefined,
        checkExpression: r.check_expr || undefined,
      };
    });

    const triggerResult = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schemaName)
      .input('table', this.sql!.NVarChar, name)
      .query<{ name: string; timing: string; events: string; definition: string | null }>(`
        SELECT tr.name,
               CASE WHEN tr.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
               STUFF((
                 SELECT ',' + te.type_desc
                 FROM sys.trigger_events te
                 WHERE te.object_id = tr.object_id
                 FOR XML PATH('')
               ), 1, 1, '') AS events,
               m.definition
        FROM sys.triggers tr
        JOIN sys.sql_modules m ON tr.object_id = m.object_id
        JOIN sys.tables t ON tr.parent_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE s.name = @schema AND t.name = @table
      `);
    const triggers: TriggerInfo[] = triggerResult.recordset.map(r => ({
      name: r.name,
      timing: r.timing,
      events: r.events,
      definition: r.definition ?? undefined,
    }));

    return { indexes, constraints, triggers, sequences: [] };
  }

  async getTableStatistics(name: string, schema?: string): Promise<TableStatistic[]> {
    const schemaName = schema || 'dbo';

    const result = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schemaName)
      .input('table', this.sql!.NVarChar, name)
      .query(`
        SELECT
          SUM(CASE WHEN p.index_id IN (0, 1) THEN p.row_count ELSE 0 END) AS row_count,
          SUM(p.reserved_page_count) * 8192 AS total_size,
          SUM(CASE WHEN p.index_id IN (0, 1) THEN p.in_row_data_page_count + p.lob_used_page_count
            + p.row_overflow_used_page_count ELSE 0 END) * 8192 AS data_size,
          SUM(CASE WHEN p.index_id > 1 THEN p.used_page_count ELSE 0 END) * 8192 AS index_size
        FROM sys.dm_db_partition_stats p
        JOIN sys.tables t ON p.object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE s.name = @schema AND t.name = @table
      `);
    const row = result.recordset[0];

    const statsResult = await this.pool!.request()
      .input('schema', this.sql!.NVarChar, schemaName)
      .input('table', this.sql!.NVarChar, name)
      .query(`
        SELECT
          t.create_date,
          t.modify_date,
          (SELECT COUNT(*) FROM sys.indexes i2
           WHERE i2.object_id = t.object_id AND i2.type > 0) AS index_count
        FROM sys.tables t
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE s.name = @schema AND t.name = @table
      `);
    const meta = statsResult.recordset[0];

    const toNumber = (value: unknown): number | null => {
      if (value === null || value === undefined) return null;
      const parsed = typeof value === 'number' ? value : parseInt(String(value), 10);
      return Number.isFinite(parsed) ? parsed : null;
    };

    return [
      { key: 'row_count', label: 'Row count', value: toNumber(row?.row_count), unit: 'count' },
      { key: 'total_size', label: 'Total size', value: toNumber(row?.total_size), unit: 'bytes' },
      { key: 'data_size', label: 'Data size', value: toNumber(row?.data_size), unit: 'bytes' },
      { key: 'index_size', label: 'Index size', value: toNumber(row?.index_size), unit: 'bytes' },
      { key: 'index_count', label: 'Index count', value: toNumber(meta?.index_count), unit: 'count' },
      { key: 'created', label: 'Created', value: meta?.create_date?.toISOString?.() ?? null, unit: 'date' },
      { key: 'last_modified', label: 'Last modified', value: meta?.modify_date?.toISOString?.() ?? null, unit: 'date' },
    ];
  }
}

function parseColumnNames(names: string): string[] {
  return JSON.parse('["' + names + '"]');
}

function mapMssqlType(type: sql.IColumnMetadata[string]['type'] | undefined): string {
  if (!type) return 'unknown';
  const declaration = 'declaration' in type && typeof type.declaration === 'string'
    ? type.declaration.replace(/\(.*\)/, '') : '';
  const name = 'name' in type && typeof type.name === 'string' ? type.name : '';
  return (declaration || name).toLowerCase() || 'unknown';
}

function formatMssqlColumnType(
  typeName: string, maxLength: number, precision: number, scale: number
): string {
  switch (typeName) {
    case 'nvarchar':
    case 'nchar':
      return maxLength === -1 ? `${typeName}(max)` : `${typeName}(${maxLength / 2})`;
    case 'varchar':
    case 'char':
    case 'varbinary':
    case 'binary':
      return maxLength === -1 ? `${typeName}(max)` : `${typeName}(${maxLength})`;
    case 'decimal':
    case 'numeric':
      return `${typeName}(${precision},${scale})`;
    case 'float':
      return precision === 53 ? 'float' : `float(${precision})`;
    case 'datetime2':
    case 'datetimeoffset':
    case 'time':
      return scale === 7 ? typeName : `${typeName}(${scale})`;
    default:
      return typeName;
  }
}
