import { buildEChartsOption, suggestChartConfig } from '../chart/chartDataTransform';
import { anonymizeRows, scrubErrorMessage, type AnonymizationPolicy } from '../mcp/anonymizer';
import { formatExecuteQuery } from '../mcp/mcpFormatters';
import { buildAggregationQuery, type ChartConfig, type EChartsChartType } from '../types/chart';
import type { QueryResult } from '../types/query';
import { classifyAgentQuery, isRedisDatabaseSelection, resolveAgentWriteApproval, type QueryRisk } from '../mcp/queryRisk';
import type { ConnectionStore } from './connectionStore';

export interface ExecuteQueryInput {
  connectionId: string;
  query: string;
  database?: string;
}

export interface BuildChartInput {
  connectionId: string;
  database?: string;
  query?: string;
  tableName?: string;
  schema?: string;
  chartType?: string;
  xColumn?: string;
  yColumns?: string[];
  groupByColumn?: string;
  nameColumn?: string;
  valueColumn?: string;
  aggregation?: string;
  timeBucket?: string;
  title?: string;
}

type AccessCheck = () => { error: string; kind: string } | undefined;

type GuardedExecution =
  | { ok: true; result: QueryResult; policy: AnonymizationPolicy; classification: QueryRisk }
  | { ok: false; response: ReturnType<typeof errorResponse> };

/** The single SQL execution path for standalone MCP tools that accept raw SQL. */
async function executeGuardedQuery(
  store: ConnectionStore,
  connectionId: string,
  query: string,
  database: string | undefined,
  accessCheck: AccessCheck | undefined,
  readOnlyTool = false,
): Promise<GuardedExecution> {
  const config = store.get(connectionId);
  if (!config) return { ok: false, response: errorResponse('Connection not found.') };
  if (config.type === 'qdrant' && database !== undefined) {
    return { ok: false, response: errorResponse('Qdrant commands specify a collection. Omit the database argument.', { kind: 'invalid_database' }) };
  }
  if (config.type === 'kafka' && database !== undefined) {
    return { ok: false, response: errorResponse('Kafka commands use the broker cluster and topic. Omit the database argument.', { kind: 'invalid_database' }) };
  }

  const classification = classifyAgentQuery(config.type, query);
  if (classification.kind === 'unknown' && isRedisDatabaseSelection(config.type, query)) {
    return { ok: false, response: errorResponse('Specify the Redis database in the tool arguments.', { kind: 'redis_database_required' }) };
  }
  const readonly = config.readonly ?? (config.folderId ? store.getFolder(config.folderId)?.readonly : false);
  if (classification.kind !== 'read' && (readonly || readOnlyTool)) {
    const message = readonly
      ? 'Connection is read-only. Only read-only queries are allowed.'
      : 'Charts only accept read-only queries.';
    return { ok: false, response: errorResponse(message, { kind: 'readonly_blocked', classification }) };
  }

  const cachedDriver = !database || database === config.database ? store.getDriver(connectionId) : undefined;
  if (classification.kind !== 'read') {
    const approvalMode = resolveAgentWriteApproval(config, id => store.getFolder(id));
    if (approvalMode !== 'never') {
      return { ok: false, response: errorResponse('This MCP host cannot request write approval. Use Viewstor in VS Code to review and run the query.', {
        kind: 'approval_required', classification, approvalMode,
      }) };
    }
    if (!cachedDriver && !store.isUserConfigCurrent()) {
      return reloadRequired(classification);
    }
  }

  const driver = cachedDriver ?? (database
    ? await store.ensureDriverForDatabase(connectionId, database)
    : await store.ensureDriver(connectionId));
  const denied = cachedDriver ? undefined : accessCheck?.();
  if (denied) return { ok: false, response: errorResponse(denied.error, { kind: denied.kind }) };
  if (store.get(connectionId) !== config) {
    return { ok: false, response: errorResponse('Connection changed. Submit the query again.', { kind: 'connection_changed' }) };
  }
  if (classification.kind !== 'read' && !store.isUserConfigCurrent()) return reloadRequired(classification);

  const policy = store.getAnonymizationPolicy(connectionId);
  const result = await driver.execute(query);
  const after = accessCheck?.();
  if (after) {
    const response = classification.kind === 'read' ? errorResponse(after.error, { kind: after.kind })
      : errorResponse('The query was dispatched, but access changed before the result was returned. Verify the outcome before retrying.', { kind: 'result_withheld', classification });
    return { ok: false, response };
  }
  return { ok: true, result, policy, classification };
}

export async function handleExecuteQuery(store: ConnectionStore, args: ExecuteQueryInput, accessCheck?: AccessCheck) {
  const executed = await executeGuardedQuery(store, args.connectionId, args.query, args.database, accessCheck);
  if (!executed.ok) return executed.response;

  const payload = formatExecuteQuery(executed.result);
  payload.rows = anonymizeRows(executed.result.columns, executed.result.rows, executed.policy);
  if (payload.error) payload.error = scrubErrorMessage(payload.error, executed.policy);
  const { classification } = executed;
  return classification.kind === 'read' ? jsonResponse(payload) : jsonResponse({ ...payload, classification }, 0);
}

export async function handleBuildChart(store: ConnectionStore, args: BuildChartInput, accessCheck?: AccessCheck) {
  const {
    connectionId, database, query, tableName, schema, chartType,
    xColumn, yColumns, groupByColumn, nameColumn, valueColumn,
    aggregation: aggFunc, timeBucket, title,
  } = args;

  const conn = store.get(connectionId);
  let effectiveQuery: string;
  if (conn?.type === 'kafka') {
    if (!query) return errorResponse('Provide a Kafka read command in the query argument.');
    effectiveQuery = query;
  } else if (tableName && xColumn && aggFunc && aggFunc !== 'none') {
    effectiveQuery = buildAggregationQuery(
      tableName, schema, xColumn, yColumns || ['*'],
      aggFunc as ChartConfig['aggregation']['function'],
      groupByColumn,
      {
        function: aggFunc as ChartConfig['aggregation']['function'],
        timeBucketPreset: timeBucket as ChartConfig['aggregation']['timeBucketPreset'],
      },
      conn?.type,
    );
  } else if (query) {
    effectiveQuery = query;
  } else if (tableName) {
    effectiveQuery = schema
      ? `SELECT * FROM "${schema}"."${tableName}" LIMIT 1000`
      : `SELECT * FROM "${tableName}" LIMIT 1000`;
  } else {
    return errorResponse('Provide either "query" or "tableName" parameter');
  }

  const executed = await executeGuardedQuery(store, connectionId, effectiveQuery, database, accessCheck, true);
  if (!executed.ok) return executed.response;
  const { result, policy } = executed;
  if (result.error) return errorResponse(scrubErrorMessage(result.error, policy));
  result.rows = anonymizeRows(result.columns, result.rows, policy);

  const suggested = suggestChartConfig(result);
  const config: ChartConfig = {
    chartType: (chartType as EChartsChartType) || suggested.chartType || 'bar',
    aggregation: {
      function: (aggFunc as ChartConfig['aggregation']['function']) || suggested.aggregation?.function || 'none',
      timeBucketPreset: timeBucket as ChartConfig['aggregation']['timeBucketPreset'],
    },
    sourceQuery: effectiveQuery,
    connectionId,
    title,
  };

  if (xColumn && yColumns) {
    config.axis = { xColumn, yColumns, groupByColumn };
  } else if (nameColumn && valueColumn) {
    config.category = { nameColumn, valueColumn };
  } else if (suggested.axis) {
    config.axis = suggested.axis;
  } else if (suggested.category) {
    config.category = suggested.category;
  }

  const option = buildEChartsOption(result, config);
  return jsonResponse({ config, option, sql: effectiveQuery, rowCount: result.rowCount });
}

function reloadRequired(classification: QueryRisk): GuardedExecution {
  return {
    ok: false,
    response: errorResponse('User connection settings changed. Reload connections before submitting a non-read query.', {
      kind: 'reload_required', classification,
    }),
  };
}

function jsonResponse(data: unknown, indent = 2) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, indent) }] };
}

function errorResponse(message: string, details?: { kind: string; classification?: QueryRisk; approvalMode?: string }) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message, ...details }) }], isError: true };
}
