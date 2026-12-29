import { describe, it, expect } from 'vitest';
import {
  buildApiPayload, buildGrafanaDashboard, buildGrafanaImportDashboard, buildGrafanaTimeSeriesQuery,
} from '../chart/grafanaExport';
import { ChartConfig, EChartsChartType } from '../types/chart';

// ============================================================
// Compatibility checks
// ============================================================

describe('buildGrafanaDashboard — compatibility', () => {
  const COMPATIBLE: Array<[EChartsChartType, string]> = [
    ['line', 'timeseries'],
    ['bar', 'barchart'],
    ['scatter', 'xychart'],
    ['pie', 'piechart'],
    ['gauge', 'gauge'],
    ['heatmap', 'heatmap'],
  ];

  const INCOMPATIBLE: EChartsChartType[] = [
    'radar', 'funnel', 'boxplot', 'candlestick', 'treemap', 'sunburst',
  ];

  it.each(COMPATIBLE)('%s maps to Grafana panel type %s', (chartType, expectedPanel) => {
    const config: ChartConfig = { chartType, aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result).not.toBeNull();
    expect(result!.dashboard.panels[0].type).toBe(expectedPanel);
  });

  it.each(INCOMPATIBLE)('%s returns null (not compatible)', (chartType) => {
    const config: ChartConfig = { chartType, aggregation: { function: 'none' } };
    expect(buildGrafanaDashboard(config)).toBeNull();
  });
});

// ============================================================
// Dashboard structure
// ============================================================

describe('buildGrafanaDashboard — structure', () => {
  it('uses schemaVersion 39', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.schemaVersion).toBe(39);
  });

  it('sets editable to true', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.editable).toBe(true);
  });

  it('sets overwrite to true', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.overwrite).toBe(true);
  });

  it('uses default time range now-6h to now', () => {
    const config: ChartConfig = { chartType: 'bar', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.time).toEqual({ from: 'now-6h', to: 'now' });
  });

  it('creates exactly one panel', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels).toHaveLength(1);
  });

  it('panel spans full width (w=24)', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].gridPos.w).toBe(24);
  });
});

// ============================================================
// Title
// ============================================================

describe('buildGrafanaDashboard — title', () => {
  it('uses custom title when provided', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, title: 'My Dashboard',
    };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.title).toBe('My Dashboard');
    expect(result!.dashboard.panels[0].title).toBe('My Dashboard');
  });

  it('uses default title when not provided', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.title).toBe('Viewstor Export');
    expect(result!.dashboard.panels[0].title).toBe('Viewstor Chart');
  });
});

// ============================================================
// SQL query target
// ============================================================

describe('buildGrafanaDashboard — query target', () => {
  it('includes raw SQL in target', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' },
      sourceQuery: 'SELECT ts, value FROM metrics',
    };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].rawSql).toBe('SELECT ts, value FROM metrics');
  });

  it('uses time_series format for timeseries panel', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].format).toBe('time_series');
  });

  it('uses table format for non-timeseries panels', () => {
    for (const chartType of ['bar', 'scatter', 'pie', 'gauge', 'heatmap'] as const) {
      const config: ChartConfig = { chartType, aggregation: { function: 'none' } };
      const result = buildGrafanaDashboard(config);
      expect(result!.dashboard.panels[0].targets[0].format).toBe('table');
    }
  });

  it('refId is A', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].refId).toBe('A');
  });
});

// ============================================================
// Datasource
// ============================================================

describe('buildGrafanaDashboard — datasource', () => {
  it('sets PostgreSQL datasource type', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, databaseType: 'postgresql',
    };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].datasource?.type).toBe('grafana-postgresql-datasource');
  });

  it('sets ClickHouse datasource type', () => {
    const config: ChartConfig = {
      chartType: 'bar', aggregation: { function: 'none' }, databaseType: 'clickhouse',
    };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].datasource?.type).toBe('grafana-clickhouse-datasource');
  });

  it('sets SQLite datasource type', () => {
    const config: ChartConfig = {
      chartType: 'bar', aggregation: { function: 'none' }, databaseType: 'sqlite',
    };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].datasource?.type).toBe('frser-sqlite-datasource');
  });

  it('uses custom datasource UID when provided', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, databaseType: 'postgresql',
    };
    const result = buildGrafanaDashboard(config, 'my-custom-uid');
    expect(result!.dashboard.panels[0].targets[0].datasource?.uid).toBe('my-custom-uid');
  });

  it('uses placeholder UID when datasource not provided', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, databaseType: 'postgresql',
    };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].datasource?.uid).toBe('${DS_DEFAULT}');
  });

  it('omits datasource when no databaseType and no UID', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect(result!.dashboard.panels[0].targets[0].datasource).toBeUndefined();
  });

  it('uses the built-in MySQL datasource', () => {
    const dashboard = buildGrafanaDashboard({ chartType: 'line', aggregation: { function: 'none' }, databaseType: 'mysql' });
    expect(dashboard?.dashboard.panels[0].targets[0].datasource?.type).toBe('mysql');
  });

  it('handles unknown database type gracefully', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, databaseType: 'unknown',
    };
    const result = buildGrafanaDashboard(config);
    // Unknown type with no UID → datasource still created with empty type string
    // dsType resolves to '' which is falsy, so datasource is only created when UID is provided
    expect(result).not.toBeNull();
    // Without explicit UID, empty dsType means no datasource block
    expect(result!.dashboard.panels[0].targets[0].datasource).toBeUndefined();
  });
});

// ============================================================
// Field config (area fill, legend)
// ============================================================

describe('buildGrafanaDashboard — options', () => {
  it('includes area fill in fieldConfig for line charts', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, areaFill: true,
    };
    const result = buildGrafanaDashboard(config);
    const defaults = result!.dashboard.panels[0].fieldConfig.defaults as Record<string, unknown>;
    expect((defaults.custom as Record<string, unknown>).fillOpacity).toBe(20);
    expect((defaults.custom as Record<string, unknown>).lineWidth).toBe(2);
  });

  it('no custom fieldConfig when areaFill is false', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, areaFill: false,
    };
    const result = buildGrafanaDashboard(config);
    const defaults = result!.dashboard.panels[0].fieldConfig.defaults as Record<string, unknown>;
    expect(defaults.custom).toBeUndefined();
  });

  it('shows legend by default', () => {
    const config: ChartConfig = { chartType: 'line', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    const legendOpt = result!.dashboard.panels[0].options.legend as Record<string, unknown>;
    expect(legendOpt.displayMode).toBe('list');
    expect(legendOpt.placement).toBe('bottom');
  });

  it('hides legend when showLegend is false', () => {
    const config: ChartConfig = {
      chartType: 'line', aggregation: { function: 'none' }, showLegend: false,
    };
    const result = buildGrafanaDashboard(config);
    const legendOpt = result!.dashboard.panels[0].options.legend as Record<string, unknown>;
    expect(legendOpt.displayMode).toBe('hidden');
  });

  it('tooltip mode is multi', () => {
    const config: ChartConfig = { chartType: 'bar', aggregation: { function: 'none' } };
    const result = buildGrafanaDashboard(config);
    expect((result!.dashboard.panels[0].options.tooltip as Record<string, unknown>).mode).toBe('multi');
  });
});

// ============================================================
// JSON serialization roundtrip
// ============================================================

describe('buildGrafanaDashboard — JSON roundtrip', () => {
  it('produces valid JSON that can be parsed back', () => {
    const config: ChartConfig = {
      chartType: 'line',
      axis: { xColumn: 'ts', yColumns: ['value'] },
      aggregation: { function: 'none' },
      sourceQuery: 'SELECT ts, value FROM metrics WHERE ts > now() - interval \'1 hour\'',
      databaseType: 'postgresql',
      title: 'Test "Dashboard"',
    };
    const result = buildGrafanaDashboard(config, 'my-ds');
    const json = JSON.stringify(result);
    const parsed = JSON.parse(json);
    expect(parsed.dashboard.panels[0].targets[0].rawSql).toContain('interval');
    expect(parsed.dashboard.title).toBe('Test "Dashboard"');
  });
});


describe('Grafana file export', () => {
  const config: ChartConfig = {
    chartType: 'line',
    aggregation: { function: 'none' },
    axis: { xColumn: 'time', yColumns: ['value'] },
    title: 'Metrics',
    sourceQuery: 'SELECT time, value FROM metrics',
  };

  it.each([
    ['postgresql', 'grafana-postgresql-datasource'],
    ['sqlite', 'frser-sqlite-datasource'],
    ['clickhouse', 'grafana-clickhouse-datasource'],
  ])('declares a portable datasource for %s', (databaseType, type) => {
    const dashboard = buildGrafanaImportDashboard({ ...config, databaseType })!;
    expect(dashboard.title).toBe('Metrics');
    expect(dashboard.__inputs).toEqual([
      expect.objectContaining({ name: 'DS_DEFAULT', pluginId: type }),
    ]);
    const { datasource, targets } = dashboard.panels[0];
    expect(datasource).toEqual({ type, uid: '${DS_DEFAULT}' });
    expect(targets[0].datasource).toEqual(datasource);
  });

  it('uses the released SQLite and ClickHouse query formats', () => {
    const sqlite = buildGrafanaImportDashboard({ ...config, databaseType: 'sqlite' })!;
    const clickhouse = buildGrafanaImportDashboard({ ...config, databaseType: 'clickhouse' })!;
    expect(sqlite.panels[0].targets[0]).toMatchObject({
      rawQueryText: config.sourceQuery, queryText: config.sourceQuery,
      queryType: 'time series', timeColumns: ['time'],
    });
    expect(clickhouse.panels[0].targets[0]).toMatchObject({
      editorType: 'sql', rawSql: config.sourceQuery, format: 0,
    });
    expect(buildGrafanaDashboard({ ...config, databaseType: 'clickhouse' })!.dashboard.panels[0].targets[0])
      .toMatchObject({ rawSql: config.sourceQuery, format: 'time_series' });
  });

  it('creates a new dashboard with a concrete datasource UID and no existing dashboard identity', () => {
    const dashboard = buildGrafanaImportDashboard({ ...config, databaseType: 'postgresql' }, 'metrics-db')!;
    const payload = buildApiPayload({ ...dashboard, id: 7, uid: 'old-dashboard', version: 2 });
    expect(payload.overwrite).toBe(false);
    expect(payload.dashboard).not.toHaveProperty('id');
    expect(payload.dashboard).not.toHaveProperty('uid');
    expect(payload.dashboard).not.toHaveProperty('version');
    expect(payload.dashboard).not.toHaveProperty('__inputs');
    expect(payload.dashboard.panels[0].datasource?.uid).toBe('metrics-db');
    expect(payload.dashboard.panels[0].targets[0].datasource?.uid).toBe('metrics-db');
  });

  it('retains a value column when its name is also time', () => {
    const sql = buildGrafanaTimeSeriesQuery('SELECT ts, time, time_value FROM metrics', {
      xColumn: 'ts', yColumns: ['time', 'time_value'],
    }, { function: 'none' }, 'postgresql');
    expect(sql).toContain('ts AS "time", "time" AS time_value_, time_value');
  });

  it('projects a sorted time field and retains count and group columns', () => {
    const sql = buildGrafanaTimeSeriesQuery(
      'SELECT ts, host, COUNT(*) AS count FROM metrics GROUP BY ts, host',
      { xColumn: 'ts', yColumns: ['value'], groupByColumn: 'host' },
      { function: 'count' },
      'postgresql',
    );
    expect(sql).toBe('SELECT ts AS "time", host, count FROM (\nSELECT ts, host, COUNT(*) AS count FROM metrics GROUP BY ts, host\n) AS "chart_data" ORDER BY "time"');
  });
});
