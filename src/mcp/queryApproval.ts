import * as vscode from 'vscode';
import { isAdapterInstalled } from '../adapters/adapterManager';
import { ensureAdapterInstalled } from '../commands/adapterCommands';
import type { ConnectionManager } from '../connections/connectionManager';
import { createDriver } from '../drivers';
import { parseBrokerList } from '../drivers/kafka';
import type { ConnectionConfig } from '../types/connection';
import { classifyAgentQuery, describeRisk, isRedisDatabaseSelection, needsApproval, type QueryRisk } from './queryRisk';

export interface AgentApprovalError {
  error: string;
  kind: string;
  classification?: QueryRisk;
}

interface AgentAuthorization {
  config: ConnectionConfig;
  classification: QueryRisk;
  unchanged: () => boolean;
  redisDatabase?: string;
}

export function connectionChanged(classification: QueryRisk): AgentApprovalError {
  return { error: 'Connection or access settings changed. Submit the query again.', kind: 'connection_changed', classification };
}

export function agentResultWithheld(classification: QueryRisk): AgentApprovalError {
  if (classification.kind === 'read') return connectionChanged(classification);
  return {
    error: 'The query was dispatched, but access changed before the result was returned. Verify the outcome before retrying.',
    kind: 'result_withheld',
    classification,
  };
}

export async function authorizeAgentQuery(
  cm: ConnectionManager,
  connectionId: string,
  query: string,
  database?: string,
  readOnlyTool = false,
): Promise<AgentAuthorization | AgentApprovalError> {
  const denied = cm.getAgentAccessError(connectionId, 'data-read');
  if (denied) return denied;
  const state = cm.get(connectionId);
  if (!state) return { error: 'Connection not found.', kind: 'connection_not_found' };
  const { config } = state;
  if (config.type === 'qdrant' && database !== undefined) {
    return { error: 'Qdrant commands specify a collection. Omit the database argument.', kind: 'invalid_database' };
  }
  if (config.type === 'kafka' && database !== undefined) {
    return { error: 'Kafka commands use the broker cluster and topic. Omit the database argument.', kind: 'invalid_database' };
  }

  const classification = classifyAgentQuery(config.type, query);
  if (classification.kind === 'unknown' && isRedisDatabaseSelection(config.type, query)) {
    return { error: 'Specify the Redis database in the tool arguments.', kind: 'redis_database_required' };
  }
  const readonly = cm.isConnectionReadonly(connectionId);
  const mode = cm.getAgentWriteApproval(connectionId);
  const unchanged = () => cm.get(connectionId) === state &&
    cm.getAgentAccess(connectionId) === 'full' && cm.isConnectionReadonly(connectionId) === readonly && cm.getAgentWriteApproval(connectionId) === mode;

  if (classification.kind !== 'read' && (readonly || readOnlyTool)) {
    return { error: 'This operation only accepts read-only queries.', kind: 'readonly_blocked', classification };
  }

  const confirm = needsApproval(classification, mode);
  const isolatedRedis = confirm && config.type === 'redis';
  const redisDatabase = isolatedRedis ? String(Number.parseInt(database || config.database || '0', 10)) : undefined;
  if (redisDatabase === 'NaN') return { error: 'Invalid Redis database.', kind: 'invalid_database' };
  if (confirm) {
    const fallback = process.platform === 'win32' ? process.env.USERNAME : process.env.USER;
    const configuredDefault = {
      sqlite: ':memory:',
      redis: '0',
      clickhouse: 'default',
      kafka: vscode.l10n.t('Kafka cluster'),
      mssql: 'master',
      qdrant: 'Qdrant',
      mongodb: 'test',
      neo4j: 'neo4j',
      mysql: '',
      postgresql: process.env.PGDATABASE || config.username || process.env.PGUSER || fallback,
    }[config.type];
    const target = redisDatabase || database || config.database || configuredDefault || vscode.l10n.t('Connection default');
    const address = config.type === 'kafka'
      ? parseBrokerList(config.host, config.port).join(', ')
      : `${config.host}:${config.port}`;
    const endpoint = config.type === 'sqlite' ? config.name : `${config.name} (${address})`;
    const detail = vscode.l10n.t('Connection: {0}\nDatabase: {1}\nClassification: {2}\n\n{3}',
      endpoint, target, describeRisk(classification), query);
    const run = vscode.l10n.t('Run Query');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Approve this agent query?'),
      { modal: true, detail },
      run,
    );
    if (choice !== run) return { error: 'User denied execution', kind: 'user_denied', classification };
    if (!unchanged()) return connectionChanged(classification);
  }

  return { config, classification, unchanged, redisDatabase };
}

export async function connectAgentDriver(
  cm: ConnectionManager,
  config: ConnectionConfig,
  database: string | undefined,
  redisDatabase: string | undefined,
) {
  if (redisDatabase === undefined) return { driver: await cm.ensureDriver(config.id, database) };

  // A Redis connection used by another editor can change its selected database.
  // Use a connection scoped to the database shown for this approval.
  if (!isAdapterInstalled(config.type)) await ensureAdapterInstalled(cm, config);
  const driver = createDriver(config.type);
  const close = () => driver.disconnect().catch(() => {});
  try {
    await driver.connect({ ...config, database: redisDatabase });
    return { driver, close };
  } catch (err) {
    await close();
    throw err;
  }
}
