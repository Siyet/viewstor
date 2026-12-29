import { ConnectionConfig } from './connection';
import { QueryResult, SortColumn } from './query';
import { ForeignKeyInfo, SchemaObject, TableInfo, TableObjects, TableStatistic, DatabaseStatistics, DatabaseStatsOptions } from './schema';

/**
 * Unified interface that all database drivers must implement.
 */
export interface DatabaseDriver {
  connect(config: ConnectionConfig): Promise<void>;
  disconnect(): Promise<void>;
  ping(): Promise<boolean>;
  execute(query: string): Promise<QueryResult>;
  getSchema(): Promise<SchemaObject[]>;
  getTableInfo(name: string, schema?: string, options?: { columnsOnly?: boolean }): Promise<TableInfo>;
  getTableData(name: string, schema?: string, limit?: number, offset?: number, orderBy?: SortColumn[]): Promise<QueryResult>;
  getTableRowCount?(name: string, schema?: string): Promise<number>;
  /** Fast approximate count from statistics (pg_class.reltuples, etc.) */
  getEstimatedRowCount?(name: string, schema?: string): Promise<number>;
  getDDL?(name: string, type: string, schema?: string): Promise<string>;
  cancelQuery?(): Promise<void>;
  getQueryPlan?(query: string): Promise<string>;
  exportQuery?(query: string, maxRows: number): Promise<QueryResult>;
  getCompletions?(): Promise<CompletionItem[]>;
  /** Returns column names that have indexes for a given table */
  getIndexedColumns?(name: string, schema?: string): Promise<Set<string>>;
  /** Returns indexes, constraints, triggers, sequences for a table */
  getTableObjects?(name: string, schema?: string): Promise<TableObjects>;
  /** Returns table-level statistics (row count, sizes, vacuum info, etc.) for stats diff */
  getTableStatistics?(name: string, schema?: string): Promise<TableStatistic[]>;
  /**
   * Returns database-level statistics: overview tiles, top-N tables by size,
   * connection-level metrics. Used by the Database Statistics view (#73).
   * `topTablesLimit` caps the top-tables list; `hiddenSchemas` filters out
   * schemas the user has hidden on the current connection.
   */
  getDatabaseStatistics?(
    options?: DatabaseStatsOptions,
  ): Promise<DatabaseStatistics>;
  /** Returns foreign-key relationships, optionally limited to one source schema. */
  getForeignKeys?(schema?: string): Promise<ForeignKeyInfo[]>;
}

export interface CompletionItem {
  label: string;
  kind: 'table' | 'view' | 'column' | 'schema' | 'database' | 'function' | 'keyword';
  detail?: string;
  /** Parent table/view name for columns */
  parent?: string;
  /** Enum values for enum-type columns */
  enumValues?: string[];
}
