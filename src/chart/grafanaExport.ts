/**
 * Generate Grafana dashboard JSON from ChartConfig.
 * Pure functions — no vscode dependency.
 *
 * Grafana has two slightly different JSON shapes:
 *   - UI import ("Upload JSON file"): flat dashboard object with optional
 *     `__inputs` / `__requires` arrays at the top level.
 *   - API POST /api/dashboards/db: envelope { dashboard, overwrite, message, folderUid? }.
 *
 * The chart panel exports the flat shape. MCP keeps its API envelope.
 */

import {
  ChartConfig,
  AxisMapping,
  AggregationConfig,
  GrafanaChartType,
  GRAFANA_TYPE_MAP,
  isGrafanaCompatible,
} from '../types/chart';
import { quoteIdentifier } from '../utils/queryHelpers';

export interface GrafanaDashboard {
  title: string;
  panels: GrafanaPanel[];
  time: { from: string; to: string };
  schemaVersion: number;
  editable: boolean;
  tags?: string[];
  id?: number | null;
  uid?: string | null;
  version?: number;
  /** Optional datasource placeholders for Grafana UI import */
  __inputs?: GrafanaInput[];
  /** Optional plugin/datasource requirements for UI import */
  __requires?: GrafanaRequire[];
}

export interface GrafanaApiPayload {
  dashboard: GrafanaDashboard;
  overwrite: boolean;
}

interface GrafanaInput {
  name: string;
  label: string;
  description: string;
  type: 'datasource';
  pluginId: string;
  pluginName: string;
}

interface GrafanaRequire {
  type: 'datasource' | 'panel' | 'grafana';
  id: string;
  name: string;
  version: string;
}

interface GrafanaPanel {
  id: number;
  type: string;
  title: string;
  gridPos: { h: number; w: number; x: number; y: number };
  targets: GrafanaTarget[];
  fieldConfig: Record<string, unknown>;
  options: Record<string, unknown>;
  datasource?: { type: string; uid: string };
}

interface GrafanaTarget {
  refId: string;
  rawSql?: string;
  format?: string | number;
  editorType?: 'sql';
  queryType?: 'table' | 'time series';
  rawQueryText?: string;
  queryText?: string;
  timeColumns?: string[];
  datasource?: { type: string; uid: string };
}

const DB_TYPE_TO_GRAFANA_DS: Record<string, { type: string; name: string }> = {
  postgresql: { type: 'grafana-postgresql-datasource', name: 'PostgreSQL' },
  clickhouse: { type: 'grafana-clickhouse-datasource', name: 'ClickHouse' },
  sqlite: { type: 'frser-sqlite-datasource', name: 'SQLite' },
  mysql: { type: 'mysql', name: 'MySQL' },
  mssql: { type: 'mssql', name: 'Microsoft SQL Server' },
};

const DEFAULT_INPUT_NAME = 'DS_DEFAULT';
const INPUT_UID = '${DS_DEFAULT}';

export function hasGrafanaDatasource(databaseType?: string): boolean {
  return databaseType !== undefined && Object.hasOwn(DB_TYPE_TO_GRAFANA_DS, databaseType);
}

/** Keep the dashboard envelope returned by both MCP entry points. */
export function buildGrafanaDashboard(config: ChartConfig, datasourceUid?: string): GrafanaApiPayload | null {
  if (config.databaseType === 'kafka') return null;
  const dashboard = buildDashboard(config, datasourceUid, false);
  return dashboard ? { dashboard, overwrite: true } : null;
}

/** Build the object accepted by the Grafana dashboard import form. */
export function buildGrafanaImportDashboard(
  config: ChartConfig,
  datasourceUid?: string,
  datasourceType?: string,
): GrafanaDashboard | null {
  return buildDashboard(config, datasourceUid, true, datasourceType);
}

function buildDashboard(
  config: ChartConfig,
  datasourceUid: string | undefined,
  forImport: boolean,
  datasourceType?: string,
): GrafanaDashboard | null {
  if (!isGrafanaCompatible(config.chartType)) {
    return null;
  }

  const grafanaType = GRAFANA_TYPE_MAP[config.chartType as GrafanaChartType];
  const dsMapping = config.databaseType && hasGrafanaDatasource(config.databaseType)
    ? DB_TYPE_TO_GRAFANA_DS[config.databaseType]
    : undefined;
  const dsType = datasourceType || dsMapping?.type || '';

  const dsRef = (dsType || datasourceUid)
    ? { type: dsType, uid: datasourceUid || INPUT_UID }
    : undefined;

  const target: GrafanaTarget = {
    refId: 'A',
    rawSql: config.sourceQuery || '',
    format: grafanaType === 'timeseries' ? 'time_series' : 'table',
  };

  if (forImport && config.databaseType === 'clickhouse') {
    target.editorType = 'sql';
    target.format = grafanaType === 'timeseries' ? 0 : 1;
  } else if (forImport && config.databaseType === 'sqlite') {
    target.rawQueryText = target.queryText = target.rawSql;
    target.queryType = grafanaType === 'timeseries' ? 'time series' : 'table';
    target.timeColumns = grafanaType === 'timeseries' && config.axis ? [config.axis.xColumn] : [];
    delete target.rawSql;
    delete target.format;
  }

  if (dsRef) target.datasource = dsRef;

  const panel: GrafanaPanel = {
    id: 1,
    type: grafanaType,
    title: config.title || 'Viewstor Chart',
    gridPos: { h: 9, w: 24, x: 0, y: 0 },
    targets: [target],
    fieldConfig: buildFieldConfig(config),
    options: buildPanelOptions(config),
  };

  if (forImport && dsRef) panel.datasource = dsRef;

  const dashboard: GrafanaDashboard = {
    title: config.title || 'Viewstor Export',
    panels: [panel],
    time: { from: 'now-6h', to: 'now' },
    schemaVersion: 39,
    editable: true,
  };

  // When importing via the Grafana UI without a pre-bound UID, declare the
  // datasource placeholder so the import wizard shows a picker and the panel
  // wires up correctly post-import.
  if (forImport && dsMapping && !datasourceUid) {
    dashboard.__inputs = [{
      name: DEFAULT_INPUT_NAME,
      label: dsMapping.name,
      description: '',
      type: 'datasource',
      pluginId: dsMapping.type,
      pluginName: dsMapping.name,
    }];
    dashboard.__requires = [{
      type: 'datasource',
      id: dsMapping.type,
      name: dsMapping.name,
      version: '1.0.0',
    }];
  }

  return dashboard;
}

/** Adapt generated chart aggregation SQL to Grafana's time field contract. */
export function buildGrafanaTimeSeriesQuery(
  query: string,
  axis: AxisMapping,
  aggregation: AggregationConfig,
  databaseType: string | undefined,
): string {
  const q = (name: string) => quoteIdentifier(name, databaseType);
  const x = q(axis.xColumn);
  let time = x;
  if (databaseType === 'mysql' && aggregation.timeBucketPreset) time = `CAST(${x} AS DATETIME)`;
  if (databaseType === 'sqlite') {
    const period = aggregation.timeBucketPreset;
    const date = period === 'year' ? `${x} || '-01-01'`
      : period === 'month' ? `${x} || '-01'` : x;
    // Match Viewstor's seconds/milliseconds convention for numeric timestamps.
    time = `CASE WHEN typeof(${x}) IN ('integer', 'real') THEN `
      + `CASE WHEN ${x} >= 1000000000000 THEN ${x} / 1000.0 ELSE ${x} END `
      + `ELSE unixepoch(${date}) END`;
  }
  const values = aggregation.function === 'count' ? ['count'] : axis.yColumns;
  const columns = new Set([...(axis.groupByColumn ? [axis.groupByColumn] : []), ...values]);
  columns.delete(axis.xColumn);
  let timeValueAlias = 'time_value';
  while (columns.has(timeValueAlias)) timeValueAlias += '_';
  const valueColumns = [...columns].map((column) => column === 'time'
    ? `${q(column)} AS ${q(timeValueAlias)}`
    : q(column));
  const alias = databaseType === 'mysql' ? q('time') : '"time"';
  const source = databaseType === 'mysql' ? q('chart_data') : '"chart_data"';
  const projection = [`${time} AS ${alias}`, ...valueColumns].join(', ');
  return `SELECT ${projection} FROM (\n${query}\n) AS ${source} ORDER BY ${alias}`;
}

/** Wrap a new dashboard for POST /api/dashboards/db. */
export function buildApiPayload(dashboard: GrafanaDashboard): GrafanaApiPayload {
  const { title, panels, time, schemaVersion, editable, tags } = dashboard;
  const body: GrafanaDashboard = { title, panels, time, schemaVersion, editable };
  if (tags) body.tags = tags;
  return { dashboard: body, overwrite: false };
}

function buildFieldConfig(config: ChartConfig): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};

  if (config.chartType === 'line' && config.areaFill) {
    defaults.custom = { fillOpacity: 20, lineWidth: 2 };
  }

  return { defaults, overrides: [] };
}

function buildPanelOptions(config: ChartConfig): Record<string, unknown> {
  const options: Record<string, unknown> = {};

  if (config.showLegend !== false) {
    options.legend = { displayMode: 'list', placement: 'bottom' };
  } else {
    options.legend = { displayMode: 'hidden' };
  }

  options.tooltip = { mode: 'multi' };

  return options;
}

/** Check the datasource on the Grafana instance that will receive the dashboard. */
export async function verifyGrafanaDatasource(
  grafanaUrl: string,
  apiKey: string,
  databaseType: string | undefined,
  datasourceUid: string,
): Promise<string> {
  if (!databaseType || !hasGrafanaDatasource(databaseType)) {
    throw new Error('This database has no supported Grafana datasource.');
  }
  const base = grafanaUrl.replace(/\/+$/, '');
  const response = await fetch(`${base}/api/datasources/uid/${encodeURIComponent(datasourceUid)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    throw new Error(`Could not read the Grafana datasource (HTTP ${response.status}).`);
  }
  const datasource = await response.json() as { type?: string; uid?: string };
  const expectedType = DB_TYPE_TO_GRAFANA_DS[databaseType].type;
  const actualType = datasource.type;
  const matchesType = actualType === expectedType || (databaseType === 'postgresql' && actualType === 'postgres');
  if (datasource.uid !== datasourceUid || !actualType || !matchesType) {
    throw new Error(`The Grafana datasource ${datasourceUid} is not a ${DB_TYPE_TO_GRAFANA_DS[databaseType].name} datasource.`);
  }
  return actualType;
}

/**
 * Create a dashboard using an explicitly configured datasource. The UI
 * import wizard resolves placeholders, but the dashboard save endpoint does not.
 */
export async function pushToGrafana(
  grafanaUrl: string,
  apiKey: string,
  dashboard: GrafanaDashboard,
): Promise<string> {
  if (dashboard.__inputs?.length) {
    throw new Error('Select a Grafana datasource before pushing this dashboard.');
  }
  const base = grafanaUrl.replace(/\/+$/, '');
  const response = await fetch(`${base}/api/dashboards/db`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(buildApiPayload(dashboard)),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Grafana API error ${response.status}: ${body}`);
  }

  const result = await response.json() as { url?: string };
  return result.url ? new URL(result.url, `${base}/`).href : base;
}
