import * as vscode from 'vscode';
import { ConnectionManager } from '../connections/connectionManager';
import { ChartConfig, isGrafanaCompatible, buildAggregationQuery } from '../types/chart';
import { buildGrafanaDashboard } from '../chart/grafanaExport';
import { anonymizeRows, scrubErrorMessage } from './anonymizer';
import { wrapError } from '../utils/errors';
import { agentResultWithheld, authorizeAgentQuery, connectAgentDriver, connectionChanged } from './queryApproval';
import type { AgentQueryRun } from '../commands/queryCommands';
import { isAgentOpAllowed, type AgentOp } from './agentAccess';
import { formatExecuteQuery, formatTableData, formatTableInfo, flattenSchema } from './mcpFormatters';

/**
 * MCP-compatible tool definitions exposed via VS Code commands.
 * AI agents (Claude Code, Cursor, etc.) can call these via the
 * VS Code command palette or programmatically.
 *
 * Tools:
 * - viewstor.mcp.listConnections
 * - viewstor.mcp.getSchema
 * - viewstor.mcp.executeQuery
 * - viewstor.mcp.getTableData
 * - viewstor.mcp.getTableInfo
 * - viewstor.mcp.openQuery      (UI: opens SQL editor with query text)
 * - viewstor.mcp.openTableData  (UI: opens table data view, optionally with custom query)
 */
export function registerMcpCommands(context: vscode.ExtensionContext, connectionManager: ConnectionManager) {
  context.subscriptions.push(
    vscode.commands.registerCommand('viewstor.mcp.listConnections', () => {
      return connectionManager.getAll().flatMap(s => {
        const access = connectionManager.getAgentAccess(s.config.id);
        if (!isAgentOpAllowed(access, 'list')) return [];
        return [{
          id: s.config.id,
          name: s.config.name,
          type: s.config.type,
          host: s.config.host,
          port: s.config.port,
          database: s.config.database,
          databases: s.config.databases,
          connected: s.connected,
          readonly: s.config.readonly,
          agentAccess: access,
        }];
      });
    }),

    vscode.commands.registerCommand('viewstor.mcp.getSchema', async (connectionId: string, database?: string) => {
      const guard = trackAgentAccess(connectionManager, connectionId, 'schema-read');
      const denied = guard();
      if (denied) return denied;
      try {
        const driver = await resolveMcpDriver(connectionManager, connectionId, database);
        const before = guard();
        if (before) return before;
        const schema = await driver.getSchema();
        const after = guard();
        if (after) return after;
        return flattenSchema(schema);
      } catch (err) {
        return guard() ?? { error: wrapError(err) };
      }
    }),

    vscode.commands.registerCommand('viewstor.mcp.executeQuery', async (connectionId: string, query: string, database?: string) => {
      try {
        const execution = await executeAgentQuery(connectionManager, connectionId, query, database);
        if (!('result' in execution)) return execution;
        const { result, classification, policy } = execution;
        const payload = formatExecuteQuery(result);
        payload.rows = anonymizeRows(result.columns, result.rows, policy);
        if (payload.error) payload.error = scrubErrorMessage(payload.error, policy);
        return classification.kind === 'read' ? payload : { ...payload, classification };
      } catch (err) {
        return connectionManager.getAgentAccessError(connectionId, 'data-read') ??
          { error: scrubErrorMessage(wrapError(err), connectionManager.getAnonymizationPolicy(connectionId)) };
      }
    }),

    vscode.commands.registerCommand('viewstor.mcp.getTableData', async (connectionId: string, tableName: string, schema?: string, limit?: number, database?: string) => {
      const policy = connectionManager.getAnonymizationPolicy(connectionId);
      const guard = trackAgentAccess(connectionManager, connectionId, 'data-read');
      const denied = guard();
      if (denied) return denied;
      try {
        const driver = await resolveMcpDriver(connectionManager, connectionId, database);
        const before = guard();
        if (before) return before;
        const result = await driver.getTableData(tableName, schema, limit || 100);
        const after = guard();
        if (after) return after;
        const payload = formatTableData(result);
        payload.rows = anonymizeRows(result.columns, result.rows, policy);
        return payload;
      } catch (err) {
        return guard() ?? { error: scrubErrorMessage(wrapError(err), policy) };
      }
    }),

    vscode.commands.registerCommand('viewstor.mcp.getTableInfo', async (connectionId: string, tableName: string, schema?: string, database?: string) => {
      const policy = connectionManager.getAnonymizationPolicy(connectionId);
      const guard = trackAgentAccess(connectionManager, connectionId, 'schema-read');
      const denied = guard();
      if (denied) return denied;
      try {
        const driver = await resolveMcpDriver(connectionManager, connectionId, database);
        const before = guard();
        if (before) return before;
        const info = await driver.getTableInfo(tableName, schema);
        const after = guard();
        if (after) return after;
        const payload = formatTableInfo(info);
        // defaultValue can carry PII embedded in DDL literals (e.g. `'admin@acme.com'::varchar`).
        // scrubErrorMessage shorts on mode=off, so the off-path stays raw.
        for (const col of payload.columns) {
          if (col.defaultValue) col.defaultValue = scrubErrorMessage(col.defaultValue, policy);
        }
        return payload;
      } catch (err) {
        return guard() ?? { error: scrubErrorMessage(wrapError(err), policy) };
      }
    }),
    vscode.commands.registerCommand('viewstor.mcp.visualize', async (
      connectionId: string,
      query: string,
      chartConfig?: {
        chartType?: string;
        xColumn?: string;
        yColumns?: string[];
        groupByColumn?: string;
        aggregation?: string;
        timeBucket?: string;
        tableName?: string;
        schema?: string;
        title?: string;
        areaFill?: boolean;
      },
    ) => {
      try {
        const denied = connectionManager.getAgentAccessError(connectionId, 'data-read');
        if (denied) return denied;
        const state = connectionManager.get(connectionId);
        let effectiveQuery = query;
        if (state?.config.type !== 'kafka' && chartConfig?.tableName && chartConfig?.xColumn &&
            chartConfig?.aggregation && chartConfig.aggregation !== 'none') {
          effectiveQuery = buildAggregationQuery(
            chartConfig.tableName,
            chartConfig.schema,
            chartConfig.xColumn,
            chartConfig.yColumns || ['*'],
            chartConfig.aggregation as ChartConfig['aggregation']['function'],
            chartConfig.groupByColumn,
            {
              function: chartConfig.aggregation as ChartConfig['aggregation']['function'],
              timeBucketPreset: chartConfig.timeBucket as ChartConfig['aggregation']['timeBucketPreset'],
            },
            state?.config.type,
          );
        }

        const execution = await executeAgentQuery(connectionManager, connectionId, effectiveQuery, undefined, true);
        if (!('result' in execution)) return execution;
        const { result, policy, config } = execution;
        if (result.error) return { error: scrubErrorMessage(result.error, policy) };
        const maskedRows = anonymizeRows(result.columns, result.rows, policy);
        vscode.commands.executeCommand('viewstor.visualizeResults', {
          columns: result.columns,
          rows: maskedRows,
          query: config.type === 'kafka' ? undefined : effectiveQuery,
          connectionId: config.type === 'kafka' ? undefined : connectionId,
          agentInitiated: true,
          databaseName: config.database,
          databaseType: config.type,
          tableName: config.type === 'kafka' ? undefined : chartConfig?.tableName,
          schema: chartConfig?.schema,
        });

        return {
          rowCount: result.rowCount,
          sql: effectiveQuery,
          message: 'Chart panel opened',
          columns: result.columns.map(c => ({ name: c.name, type: c.dataType })),
        };
      } catch (err) {
        const policy = connectionManager.getAnonymizationPolicy(connectionId);
        return connectionManager.getAgentAccessError(connectionId, 'data-read') ?? { error: scrubErrorMessage(wrapError(err), policy) };
      }
    }),

    // --- UI commands: open editors and result panels from AI agents ---

    vscode.commands.registerCommand('viewstor.mcp.openQuery', async (
      connectionId: string,
      query: string,
      options?: { databaseName?: string; execute?: boolean },
    ) => {
      if (!connectionId || !query) return { error: 'connectionId and query are required' };
      const guard = trackAgentAccess(connectionManager, connectionId, 'ui-open');
      const denied = guard();
      if (denied) return denied;
      try {
        const editorUri = await vscode.commands.executeCommand<vscode.Uri>(
          'viewstor._openQueryFromMcp', connectionId, query, options?.databaseName,
        );
        const after = guard();
        if (after) return after;
        if (!options?.execute) return { success: true, message: 'Query editor opened' };

        const agentQuery: AgentQueryRun = { editorUri, query, connectionId, databaseName: options.databaseName };
        const outcome = await vscode.commands.executeCommand<object>('viewstor._runAgentQuery', agentQuery);
        return outcome ?? guard() ?? { error: 'The query was not executed.' };
      } catch (err) {
        return guard() ?? { error: scrubErrorMessage(wrapError(err), connectionManager.getAnonymizationPolicy(connectionId)) };
      }
    }),

    vscode.commands.registerCommand('viewstor.mcp.openTableData', async (
      connectionId: string,
      tableName: string,
      options?: { schema?: string; databaseName?: string; query?: string; execute?: boolean },
    ) => {
      if (!connectionId || !tableName) return { error: 'connectionId and tableName are required' };
      const guard = trackAgentAccess(connectionManager, connectionId, 'ui-open');
      const denied = guard();
      if (denied) return denied;
      const state = connectionManager.get(connectionId)!;
      if (state.config.type === 'kafka' && (options?.query !== undefined || options?.databaseName !== undefined)) {
        return { error: 'Open the Kafka topic without a custom query or database name.', kind: 'unsupported_topic_options' };
      }

      // Auto-connect
      if (!state.connected) {
        try { await connectionManager.connect(connectionId); }
        catch (err) { return guard() ?? { error: `Connection failed: ${wrapError(err)}` }; }
      }

      try {
        const before = guard();
        if (before) return before;
        await vscode.commands.executeCommand(
          'viewstor._openTableDataFromMcp',
          connectionId, tableName, options?.schema, options?.databaseName, options?.query, options?.execute,
        );
      } catch (err) {
        return guard() ?? { error: scrubErrorMessage(wrapError(err), connectionManager.getAnonymizationPolicy(connectionId)) };
      }

      return guard() ?? {
        success: true,
        message: options?.query
          ? `Table "${tableName}" opened with custom query`
          : `Table "${tableName}" opened`,
      };
    }),

    vscode.commands.registerCommand('viewstor.mcp.exportGrafana', async (connectionId: string, query: string, chartConfig: ChartConfig) => {
      const denied = connectionManager.getAgentAccessError(connectionId, 'data-read');
      if (denied) return denied;
      const state = connectionManager.get(connectionId);
      if (!isGrafanaCompatible(chartConfig.chartType)) {
        return { error: `Chart type "${chartConfig.chartType}" is not compatible with Grafana` };
      }
      const config: ChartConfig = {
        ...chartConfig,
        sourceQuery: query,
        connectionId,
        databaseName: state?.config.database,
        databaseType: state?.config.type,
      };
      const dashboard = buildGrafanaDashboard(config);
      if (!dashboard) return { error: 'Failed to build Grafana dashboard' };
      return dashboard;
    }),
  );
}

async function executeAgentQuery(
  cm: ConnectionManager,
  connectionId: string,
  query: string,
  database?: string,
  readOnlyTool = false,
) {
  const approval = await authorizeAgentQuery(cm, connectionId, query, database, readOnlyTool);
  if (!('unchanged' in approval)) return approval;
  const { classification, config, unchanged, redisDatabase } = approval;
  const { driver, close } = await connectAgentDriver(cm, config, database, redisDatabase);
  try {
    if (!unchanged()) return connectionChanged(classification);
    const policy = cm.getAnonymizationPolicy(connectionId);
    const result = await driver.execute(query);
    if (!unchanged()) return agentResultWithheld(classification);
    return { result, classification, policy, config };
  } finally {
    if (close) await close();
  }
}

function trackAgentAccess(cm: ConnectionManager, id: string, operation: AgentOp) {
  const state = cm.get(id);
  return () => cm.getAgentAccessError(id, operation) ??
    (cm.get(id) === state ? undefined : { error: 'Connection changed. Try again.', kind: 'connection_changed' });
}

async function resolveMcpDriver(cm: ConnectionManager, connectionId: string, database?: string) {
  if (database) return cm.getDriverForDatabase(connectionId, database);
  let driver = cm.getDriver(connectionId);
  if (!driver) {
    await cm.connect(connectionId);
    driver = cm.getDriver(connectionId);
  }
  if (!driver) throw new Error('Driver not available');
  return driver;
}
