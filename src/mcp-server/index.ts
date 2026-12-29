#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ConnectionStore, reloadAccessRequired } from './connectionStore';
import type { AgentOp } from '../mcp/agentAccess';
import { handleAddConnection, resolveAddConnectionMode, toolDefinitionsForMode, type ToolDef } from './addConnection';
import { handleBuildChart, handleExecuteQuery, type BuildChartInput } from './queryExecutor';
import { ChartConfig, EChartsChartType, isGrafanaCompatible } from '../types/chart';
import { buildGrafanaDashboard } from '../chart/grafanaExport';
import { anonymizeRows, scrubErrorMessage } from '../mcp/anonymizer';
import { wrapError } from '../utils/errors';
import { formatTableData, formatTableInfo, flattenSchema } from '../mcp/mcpFormatters';

import * as os from 'node:os';
import * as path from 'node:path';
import { setAdapterDir } from '../adapters/adapterManager';

setAdapterDir(path.join(os.homedir(), '.viewstor', 'adapters'));
const store = new ConnectionStore();

const server = new Server(
  { name: 'viewstor-mcp', version: '0.1.2' },
  { capabilities: { tools: {} } },
);

// --- Tool definitions ---

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools: ToolDef[] = [
    {
      name: 'list_connections',
      description: 'List database connections available to the agent and their status. The "databases" field shows additional databases on the same server that can be queried via the "database" parameter of other tools.',
      inputSchema: { type: 'object' as const, properties: {} },
    },
    {
      name: 'get_schema',
      description: 'Get database schema (tables, columns, types) for a connection',
      inputSchema: {
        type: 'object' as const,
        properties: {
          connectionId: { type: 'string', description: 'Connection ID' },
          database: { type: 'string', description: 'Optional database name to query (reuses connection credentials). Use this to inspect a different database on the same server without creating a new connection.' },
        },
        required: ['connectionId'],
      },
    },
    {
      name: 'execute_query',
      description: 'Execute a SQL query on a database connection',
      inputSchema: {
        type: 'object' as const,
        properties: {
          connectionId: { type: 'string', description: 'Connection ID' },
          query: { type: 'string', description: 'SQL query to execute' },
          database: { type: 'string', description: 'Optional database name to run the query against (reuses connection credentials). Use this to query a different database on the same server without creating a new connection.' },
        },
        required: ['connectionId', 'query'],
      },
    },
    {
      name: 'get_table_data',
      description: 'Fetch rows from a table with optional limit',
      inputSchema: {
        type: 'object' as const,
        properties: {
          connectionId: { type: 'string', description: 'Connection ID' },
          tableName: { type: 'string', description: 'Table name' },
          schema: { type: 'string', description: 'Schema name (optional)' },
          limit: { type: 'number', description: 'Row limit (default 100)' },
          database: { type: 'string', description: 'Optional database name to query (reuses connection credentials).' },
        },
        required: ['connectionId', 'tableName'],
      },
    },
    {
      name: 'get_table_info',
      description: 'Get column metadata, primary keys, and nullability for a table',
      inputSchema: {
        type: 'object' as const,
        properties: {
          connectionId: { type: 'string', description: 'Connection ID' },
          tableName: { type: 'string', description: 'Table name' },
          schema: { type: 'string', description: 'Schema name (optional)' },
          database: { type: 'string', description: 'Optional database name to query (reuses connection credentials).' },
        },
        required: ['connectionId', 'tableName'],
      },
    },
    {
      name: 'reload_connections',
      description: 'Reload connections from config files (call after adding connections via VS Code or editing config files)',
      inputSchema: { type: 'object' as const, properties: {} },
    },
    {
      name: 'build_chart',
      description: 'Build a chart from database data. Can either execute a raw SQL query, or auto-generate an aggregation query from table + columns + aggregation function. Use this when the user asks to "show on a chart", "visualize", "plot" data. Example: to show "quotes per month", pass tableName="quotes", xColumn="created_at", aggregation="count", timeBucket="month".',
      inputSchema: {
        type: 'object' as const,
        properties: {
          connectionId: { type: 'string', description: 'Connection ID' },
          database: { type: 'string', description: 'Optional database name to query (reuses connection credentials).' },
          query: { type: 'string', description: 'Raw SQL query. If tableName + aggregation are provided, this is auto-generated and can be omitted.' },
          tableName: { type: 'string', description: 'Table name for server-side aggregation (e.g. "quotes")' },
          schema: { type: 'string', description: 'Schema name (e.g. "public")' },
          chartType: { type: 'string', description: 'Chart type: line, bar, scatter, pie, radar, heatmap, funnel, gauge, boxplot, candlestick, treemap, sunburst' },
          xColumn: { type: 'string', description: 'X axis column (for time series, use the timestamp column)' },
          yColumns: { type: 'array', items: { type: 'string' }, description: 'Y axis columns (for count aggregation, any column works)' },
          groupByColumn: { type: 'string', description: 'Split into series by this column' },
          aggregation: { type: 'string', enum: ['none', 'count', 'sum', 'avg', 'min', 'max'], description: 'Aggregation function. Use "count" for "how many per period" questions.' },
          timeBucket: { type: 'string', enum: ['second', 'minute', 'hour', 'day', 'month', 'year'], description: 'Time bucket for grouping timestamps (e.g. "month" for monthly aggregation)' },
          nameColumn: { type: 'string', description: 'Name column (for pie/funnel/treemap)' },
          valueColumn: { type: 'string', description: 'Value column (for pie/funnel/gauge)' },
          title: { type: 'string', description: 'Chart title' },
        },
        required: ['connectionId'],
      },
    },
    {
      name: 'export_grafana_dashboard',
      description: 'Generate a Grafana dashboard JSON from a query. Only works for Grafana-compatible chart types: line, bar, scatter, pie, gauge, heatmap.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          connectionId: { type: 'string', description: 'Connection ID' },
          database: { type: 'string', description: 'Optional database name to query (reuses connection credentials).' },
          query: { type: 'string', description: 'SQL query' },
          chartType: { type: 'string', description: 'Chart type: line, bar, scatter, pie, gauge, heatmap' },
          title: { type: 'string', description: 'Dashboard title' },
          xColumn: { type: 'string', description: 'X axis column name' },
          yColumns: { type: 'array', items: { type: 'string' }, description: 'Y axis column names' },
        },
        required: ['connectionId', 'query', 'chartType'],
      },
    },
  ];

  return {
    tools: toolDefinitionsForMode(
      tools,
      resolveAddConnectionMode(store.getSettings().allowAddConnection),
    ),
  };
});

// --- Tool handlers ---

let lastList: { version: number; response: ReturnType<typeof jsonResponse> } | undefined;

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (name === 'list_connections') {
    if (!store.isListAccessCurrent()) return deniedResponse(reloadAccessRequired);
    const version = store.versionOfConnectionList;
    if (lastList?.version === version) return lastList.response;
    const result = store.getVisibleConnections().map(({ config, access }) => ({
      id: config.id,
      name: config.name,
      type: config.type,
      host: config.host,
      port: config.port,
      database: config.database,
      databases: config.databases,
      connected: !!store.getDriver(config.id),
      readonly: config.readonly,
      agentAccess: access,
    }));
    const response = jsonResponse(result, 0);
    lastList = { version, response };
    return response;
  }


  const connectionId = (args as { connectionId?: string } | undefined)?.connectionId;
  const operation: AgentOp = name === 'get_schema' || name === 'get_table_info' ? 'schema-read' : 'data-read';
  const config = connectionId ? store.get(connectionId) : undefined;
  let initiallyAllowed = false;
  const guard = () => {
    if (connectionId === undefined) {
      return store.isAccessConfigCurrent() ? undefined : reloadAccessRequired;
    }
    const sameConnection = store.get(connectionId) === config;
    if (initiallyAllowed && sameConnection) {
      return store.isConnectionAccessCurrent(config) ? undefined : reloadAccessRequired;
    }
    const denied = store.getAgentAccessError(connectionId, operation);
    if (denied?.kind === 'connection_not_found') return denied;
    if (!store.isConnectionAccessCurrent(config)) return reloadAccessRequired;
    if (denied) return denied;
    if (!sameConnection) return reloadAccessRequired;
    initiallyAllowed = true;
    return undefined;
  };
  const getCachedDriver = (connectionId: string, database?: string) =>
    !database || database === config?.database ? store.getDriver(connectionId) : undefined;

  try {
    if (name !== 'reload_connections') {
      const denied = guard();
      if (denied) return deniedResponse(denied);
    }
    switch (name) {
      case 'get_schema': {
        const { connectionId, database } = args as { connectionId: string; database?: string };
        const cached = getCachedDriver(connectionId, database);
        const driver = cached ?? await resolveDriver(connectionId, database);
        if (!cached) {
          const denied = guard();
          if (denied) return deniedResponse(denied);
        }
        const schema = await driver.getSchema();
        const after = guard();
        return after ? deniedResponse(after) : jsonResponse(flattenSchema(schema), 0);
      }

      case 'execute_query':
        return await handleExecuteQuery(store, args as { connectionId: string; query: string; database?: string }, guard);

      case 'get_table_data': {
        const { connectionId, tableName, schema, limit, database } = args as {
          connectionId: string; tableName: string; schema?: string; limit?: number; database?: string;
        };
        const policy = store.getAnonymizationPolicy(connectionId);
        const cached = getCachedDriver(connectionId, database);
        const driver = cached ?? await resolveDriver(connectionId, database);
        if (!cached) {
          const denied = guard();
          if (denied) return deniedResponse(denied);
        }
        const result = await driver.getTableData(tableName, schema, limit || 100);
        const after = guard();
        if (after) return deniedResponse(after);
        const payload = formatTableData(result);
        payload.rows = anonymizeRows(result.columns, result.rows, policy);
        return jsonResponse(payload);
      }

      case 'get_table_info': {
        const { connectionId, tableName, schema, database } = args as {
          connectionId: string; tableName: string; schema?: string; database?: string;
        };
        const policy = store.getAnonymizationPolicy(connectionId);
        const cached = getCachedDriver(connectionId, database);
        const driver = cached ?? await resolveDriver(connectionId, database);
        if (!cached) {
          const denied = guard();
          if (denied) return deniedResponse(denied);
        }
        const info = await driver.getTableInfo(tableName, schema);
        const after = guard();
        if (after) return deniedResponse(after);
        const payload = formatTableInfo(info);
        for (const col of payload.columns) {
          if (col.defaultValue) col.defaultValue = scrubErrorMessage(col.defaultValue, policy);
        }
        return jsonResponse(payload);
      }

      case 'add_connection':
        return handleAddConnection(store, args);

      case 'reload_connections': {
        const disconnecting = store.disconnectAll();
        store.reload();
        await disconnecting;
        if (!store.isAccessConfigCurrent()) return deniedResponse(reloadAccessRequired);
        const all = store.getVisibleConnections();
        return jsonResponse({ message: `Reloaded ${all.length} connection(s)`, connections: all.map(({ config }) => config.name) });
      }

      case 'build_chart':
        return await handleBuildChart(store, args as unknown as BuildChartInput, guard);

      case 'export_grafana_dashboard': {
        const { connectionId: grafConnId, query: grafQuery, chartType: grafChartType, title: grafTitle, xColumn: grafX, yColumns: grafY } = args as {
          connectionId: string; query: string; chartType: string;
          title?: string; xColumn?: string; yColumns?: string[];
        };
        if (!isGrafanaCompatible(grafChartType as EChartsChartType)) {
          return errorResponse(`Chart type "${grafChartType}" is not compatible with Grafana. Use: line, bar, scatter, pie, gauge, heatmap.`);
        }
        const grafConn = store.get(grafConnId);
        const grafConfig: ChartConfig = {
          chartType: grafChartType as EChartsChartType,
          aggregation: { function: 'none' },
          sourceQuery: grafQuery,
          connectionId: grafConnId,
          databaseType: grafConn?.type,
          title: grafTitle,
        };
        if (grafX && grafY) {
          grafConfig.axis = { xColumn: grafX, yColumns: grafY };
        }
        const dashboard = buildGrafanaDashboard(grafConfig);
        if (!dashboard) return errorResponse('Failed to build Grafana dashboard');
        return jsonResponse(dashboard);
      }

      default:
        return errorResponse(`Unknown tool: ${name}`);
    }
  } catch (err) {
    // Scrub PII from thrown driver errors (e.g. `duplicate key (alice@example.com)`).
    // The per-case handlers already scrub `result.error`, but exceptions bubble here
    // — without scrubbing, a raw card number or email in an error message would leak
    // via the outer catch for tools like execute_query / get_table_data / build_chart.
    const denied = guard();
    if (denied) return deniedResponse(denied);
    const policy = connectionId
      ? store.getAnonymizationPolicy(connectionId)
      : { mode: 'off' as const, strategy: 'hash' as const };
    return errorResponse(scrubErrorMessage(wrapError(err), policy));
  }
});

async function resolveDriver(connectionId: string, database?: string) {
  if (database) return store.ensureDriverForDatabase(connectionId, database);
  return store.ensureDriver(connectionId);
}

function jsonResponse(data: unknown, indent = 2) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, indent) }] };
}

function deniedResponse(denied: { error: string; kind: string }) {
  return { ...jsonResponse(denied), isError: true };
}

function errorResponse(message: string) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }], isError: true };
}

// --- Start server ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.on('SIGINT', async () => {
    await store.disconnectAll();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await store.disconnectAll();
    process.exit(0);
  });
}

main().catch(err => {
  process.stderr.write(`Failed to start MCP server: ${err}\n`);
  process.exit(1);
});
