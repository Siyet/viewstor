export type DatabaseType = 'postgresql' | 'redis' | 'clickhouse' | 'sqlite' | 'kafka' | 'mssql' | 'qdrant' | 'mongodb' | 'neo4j' | 'mysql';
export type AgentWriteApproval = 'always' | 'ddl-and-admin' | 'never';

export type KafkaSaslMechanism = 'plain' | 'scram-sha-256' | 'scram-sha-512';

export function isKafkaSaslMechanism(value: unknown): value is KafkaSaslMechanism {
  return value === 'plain' || value === 'scram-sha-256' || value === 'scram-sha-512';
}

export interface StandaloneMcpSettings {
  allowAddConnection?: 'off' | 'restricted' | 'unrestricted';
  defaultAgentAccess?: AgentAccessMode;
}

/**
 * Per-connection / per-folder agent access mode, controlling what
 * AI agents (VS Code chat participant, MCP tools) can do with the connection.
 *
 * - `full`        — agents may read schema and execute queries
 * - `schema-only` — agents may read schema + describe tables, but cannot run queries
 * - `none`        — connection is hidden from agents entirely
 */
export type AgentAccessMode = 'full' | 'schema-only' | 'none';

export interface ConnectionConfig {
  id: string;
  name: string;
  type: DatabaseType;
  host: string;
  port: number;
  username?: string;
  password?: string;
  database?: string;
  ssl?: boolean;
  options?: Record<string, string>;
  folderId?: string;
  color?: string;
  readonly?: boolean;
  agentWriteApproval?: AgentWriteApproval;
  /** Multiple databases to connect to (PG/CH). If empty, uses `database` field. */
  databases?: string[];
  /** Hidden schemas per database: { "mydb": ["pg_catalog", "information_schema"] } */
  hiddenSchemas?: Record<string, string[]>;
  /** Hidden databases (by name) */
  hiddenDatabases?: string[];
  /** Storage scope: 'user' (globalState) or 'project' (.vscode/viewstor.json) */
  scope?: 'user' | 'project';
  /** Safe mode override per connection: 'off' | 'warn' | 'block' */
  safeMode?: 'off' | 'warn' | 'block';
  /** Proxy/tunnel configuration */
  proxy?: ProxyConfig;
  /** AI agent access mode. If unset, inherits from folder, then from `viewstor.defaultAgentAccess`. */
  agentAccess?: AgentAccessMode;
  /**
   * Mask PII in rows returned via the MCP boundary (agent-facing tools).
   * `off` — no masking. `heuristic` — mask by column-name patterns.
   * `strict` — mask all text-like columns. Inherited from folder when unset.
   */
  agentAnonymization?: 'off' | 'heuristic' | 'strict';
  /** How masked cells are transformed. Inherited from folder when unset. */
  agentAnonymizationStrategy?: 'hash' | 'shape' | 'null' | 'redacted';
  /** Connection was created by an agent via the MCP `add_connection` tool. */
  agentCreated?: boolean;
}

export type ProxyType = 'none' | 'ssh' | 'socks5' | 'http';

/** An additional SSH hop, reached through the previous hop's connection (ProxyJump-style chaining). */
export interface SshHop {
  host: string;
  port?: number;
  username?: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface ProxyConfig {
  type: ProxyType;
  /** SSH tunnel — first hop, dialed directly */
  sshHost?: string;
  sshPort?: number;
  sshUsername?: string;
  sshPassword?: string;
  sshPrivateKey?: string;
  sshPassphrase?: string;
  /** Further SSH hops, each reached through the previous one. The last hop is the one that forwards to the connection's host:port. */
  sshHops?: SshHop[];
  /** SOCKS5 / HTTP proxy */
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
}

export interface ConnectionFolder {
  id: string;
  name: string;
  color?: string;
  readonly?: boolean;
  agentWriteApproval?: AgentWriteApproval;
  sortOrder: number;
  parentFolderId?: string;
  scope?: 'user' | 'project';
  /** AI agent access mode, inherited by child folders + connections. */
  agentAccess?: AgentAccessMode;
  /** Default anonymization policy for connections in this folder (unless overridden). */
  agentAnonymization?: 'off' | 'heuristic' | 'strict';
  /** Default anonymization strategy for connections in this folder (unless overridden). */
  agentAnonymizationStrategy?: 'hash' | 'shape' | 'null' | 'redacted';
}

export interface ConnectionState {
  config: ConnectionConfig;
  connected: boolean;
}

export const DEFAULT_PORTS: Record<DatabaseType, number> = {
  postgresql: 5432,
  redis: 6379,
  clickhouse: 8123,
  sqlite: 0,
  kafka: 9092,
  mssql: 1433,
  qdrant: 6333,
  mongodb: 27017,
  neo4j: 7687,
  mysql: 3306,
};
