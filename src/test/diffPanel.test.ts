import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '../types/connection';
import type { DiffSource } from '../diff/diffTypes';
import type { TableStatistic } from '../types/schema';

const mocks = vi.hoisted(() => ({
  panels: [] as Array<{
    title: string;
    reveal: ReturnType<typeof vi.fn>;
    webview: {
      html: string;
      cspSource: string;
      asWebviewUri: (value: unknown) => unknown;
      postMessage: ReturnType<typeof vi.fn>;
      onDidReceiveMessage: (handler: (message: Record<string, unknown>) => Promise<void> | void) => { dispose(): void };
      handler?: (message: Record<string, unknown>) => Promise<void> | void;
    };
    onDidDispose: (handler: () => void) => { dispose(): void };
    dispose(): void;
    disposed: boolean;
  }>,
}));

vi.mock('vscode', () => ({
  window: {
    createWebviewPanel: (_viewType: string, title: string) => {
      const closeHandlers = new Set<() => void>();
      const panel = {
        title,
        disposed: false,
        reveal: vi.fn(),
        webview: {
          html: '',
          cspSource: 'test-source',
          asWebviewUri: (value: unknown) => value,
          postMessage: vi.fn(async () => true),
          onDidReceiveMessage(handler: (message: Record<string, unknown>) => Promise<void> | void) {
            panel.webview.handler = handler;
            return { dispose() { if (panel.webview.handler === handler) panel.webview.handler = undefined; } };
          },
          handler: undefined as ((message: Record<string, unknown>) => Promise<void> | void) | undefined,
        },
        onDidDispose(handler: () => void) {
          closeHandlers.add(handler);
          return { dispose() { closeHandlers.delete(handler); } };
        },
        dispose() {
          if (panel.disposed) return;
          panel.disposed = true;
          for (const handler of closeHandlers) handler();
          closeHandlers.clear();
        },
      };
      mocks.panels.push(panel);
      return panel;
    },
    showSaveDialog: vi.fn(),
    showInformationMessage: vi.fn(),
  },
  ViewColumn: { Active: 1 },
  Uri: {
    file: (value: string) => value,
    joinPath: (...parts: unknown[]) => parts.join('/'),
  },
  workspace: { fs: { writeFile: vi.fn() } },
  l10n: { t: (value: string) => value },
  CancellationTokenSource: class {
    token = { isCancellationRequested: false };
    cancel() { this.token.isCancellationRequested = true; }
    dispose() {}
  },
  Disposable: class {
    constructor(private readonly callback: () => void) {}
    dispose() { this.callback(); }
  },
}));

import { SchemaCache } from '../editors/schemaCache';
import { DiffPanelManager } from '../diff/diffPanel';

function source(label: string, connectionId: string): DiffSource {
  return {
    label,
    connectionId,
    tableName: 'items',
    columns: [{ name: 'id', dataType: 'integer' }],
    rows: [{ id: 1 }],
  };
}

function stat(key: string, value: number): TableStatistic {
  return { key, label: key, value, unit: 'count' };
}

function setup() {
  const types = new Map([
    ['pg', 'postgresql'],
    ['ch', 'clickhouse'],
  ]);
  const driver = { execute: vi.fn(async () => ({ columns: [{ name: 'id', dataType: 'integer' }], rows: [{ id: 1 }] })) };
  const connectionManager = {
    get: (id: string) => ({ config: { type: types.get(id) } }),
    isConnectionReadonly: vi.fn((_id: string) => false),
    ensureDriver: vi.fn(async () => driver),
  };
  const context = { extensionPath: '/test' };
  return {
    manager: new DiffPanelManager(context as never, connectionManager as never),
    connectionManager,
  };
}

describe('Diff SQL completion', () => {
  beforeEach(() => { mocks.panels.length = 0; });

  it('routes each editor to its own database and ignores a late reply after swap', async () => {
    const { connectionManager } = setup();
    const cache = new SchemaCache(connectionManager as never);
    const fetch = vi.spyOn(cache, 'get').mockResolvedValue([
      { kind: 'column', parent: 'items', label: 'id' },
      { kind: 'table', label: 'items' },
      { kind: 'view', label: 'summary' },
    ]);
    const manager = new DiffPanelManager({ extensionPath: '/test' } as never, connectionManager as never, cache);
    const left = { ...source('Left', 'pg'), databaseName: 'one' };
    const right = { ...source('Right', 'ch'), databaseName: 'two' };
    manager.show(left, right, { keyColumns: ['id'], rowLimit: 10 });
    const { webview } = mocks.panels[0];
    await webview.handler?.({ type: 'editorSchema', id: 'diffQueryRight', connectionId: 'pg' });
    expect(fetch).toHaveBeenCalledWith('ch', 'two');
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: 'editorSchema', id: 'diffQueryRight', tables: { items: ['id'], summary: [] },
    });
    const pending = webview.handler?.({ type: 'editorSchema', id: 'diffQueryLeft' });
    expect(fetch).toHaveBeenCalledWith('pg', 'one');
    await webview.handler?.({ type: 'swapSides' });
    await pending;
    expect(webview.postMessage).toHaveBeenCalledOnce();
  });
});

describe('DiffPanelManager pending comparison', () => {
  beforeEach(() => { mocks.panels.length = 0; });

  it('reuses one pending tab and closes it when its pair already has a comparison', async () => {
    const { manager } = setup();
    const left = source('PG items', 'pg');
    const right = source('CH items', 'ch');
    const options = { keyColumns: ['id'], rowLimit: 100 };
    const pick = vi.fn(async () => {});
    manager.show(left, right, options);

    const pending = manager.showPending(left, pick);
    expect(manager.showPending(left, async () => {})).toBe(pending);
    const placeholder = mocks.panels[1];
    expect(placeholder.webview.html).toContain('/styles/diff-pending.css');
    expect(placeholder.webview.html).toContain('/scripts/diff-pending.js');
    expect(placeholder.webview.html).not.toContain('unsafe-inline');
    await placeholder.webview.handler?.({ type: 'pickRightTable' });
    expect(pick).toHaveBeenCalledOnce();

    manager.show(left, right, options, undefined, undefined, undefined, undefined, undefined, undefined, undefined, pending);
    expect(placeholder.disposed).toBe(true);
    expect(placeholder.webview.handler).toBeUndefined();
    expect(manager.getDiffCount()).toBe(1);
    expect(mocks.panels[0].reveal).toHaveBeenCalledOnce();
  });

  it('routes both palette buttons and disposes the placeholder for an existing pair', async () => {
    const { manager } = setup();
    const pick = vi.fn(async () => {});
    const pending = manager.showPending(undefined, pick);
    expect(manager.showPending(undefined, pick)).toBe(pending);
    const panel = mocks.panels[0];
    await panel.webview.handler?.({ type: 'pickRightTable' });
    await panel.webview.handler?.({ type: 'pickLeftTable' });
    expect(pick.mock.calls).toEqual([[pending, 'right'], [pending, 'left']]);
    const left = source('PG items', 'pg');
    const right = source('CH items', 'ch');
    const options = { keyColumns: ['id'], rowLimit: 100 };
    manager.show(left, right, options);
    manager.show(left, right, options, undefined, undefined, undefined, undefined, undefined, undefined, undefined, pending);
    expect(panel.disposed).toBe(true);
    expect(pending.token.isCancellationRequested).toBe(true);
    expect(manager.getDiffCount()).toBe(1);
  });

  it('replaces the pending tab when the source connection changes', () => {
    const { manager } = setup();
    const left = source('PG items', 'pg');
    const origin = { connected: true } as ConnectionState;
    const first = manager.showPending(left, async () => {}, origin);
    const updated = manager.showPending(left, async () => {}, { ...origin });
    expect(updated).not.toBe(first);
    expect(first.token.isCancellationRequested).toBe(true);
    expect(mocks.panels[0].disposed).toBe(true);
  });

  it('adopts a live pending panel and ignores an already closed one', () => {
    const { manager } = setup();
    const left = source('PG items', 'pg');
    const right = source('CH items', 'ch');
    const options = { keyColumns: ['id'], rowLimit: 100 };
    const closed = manager.showPending(left, async () => {});
    closed.panel.dispose();
    manager.show(left, right, options, undefined, undefined, undefined, undefined, undefined, undefined, undefined, closed);
    expect(manager.getDiffCount()).toBe(0);

    const pending = manager.showPending(left, async () => {});
    manager.show(left, right, options, undefined, undefined, undefined, undefined, undefined, undefined, undefined, pending);
    expect(manager.getDiffStatesForTesting()[0].panel).toBe(pending.panel);
    expect(mocks.panels).toHaveLength(2);
    expect(mocks.panels[1].webview.html).not.toContain('Pick a table to compare with');
  });
});

describe('DiffPanelManager cross-type statistics', () => {
  beforeEach(() => { mocks.panels.length = 0; });

  it('uses branded labels, explains estimates, and hides semantically incompatible key collisions', () => {
    const { manager } = setup();
    manager.show(
      source('PG items', 'pg'),
      source('CH items', 'ch'),
      { keyColumns: ['id'], rowLimit: 100 },
      undefined, undefined, undefined, undefined,
      [stat('row_count', 100), stat('total_size', 200), stat('dead_tuples', 3)],
      [stat('row_count', 101), stat('total_size', 150)],
    );

    const html = mocks.panels[0].webview.html;
    expect(html).toContain('Comparing PostgreSQL ↔ ClickHouse — showing 1 comparable metric.');
    expect(html).toContain('2 PostgreSQL metrics and 1 ClickHouse metric not comparable and hidden.');
    expect(html).toContain('PostgreSQL row counts may be estimated.');
    expect(html).toContain('<vscode-icon name="info" aria-hidden="true"></vscode-icon>');
    const grid = html.indexOf('/scripts/data-grid.js');
    const selection = html.indexOf('/scripts/grid-selection.js');
    const sharedHighlighter = html.indexOf('/scripts/sql-highlight.js');
    const diffConsumer = html.indexOf('/scripts/diff-panel.js');
    expect(grid).toBeGreaterThan(-1);
    expect(grid).toBeLessThan(selection);
    expect(selection).toBeLessThan(diffConsumer);
    expect(sharedHighlighter).toBeGreaterThan(-1);
    expect(diffConsumer).toBeGreaterThan(-1);
    expect(sharedHighlighter).toBeLessThan(diffConsumer);
    expect(html.match(/class="diff-query-editor-textarea has-highlight"[^>]*wrap="off"/g)).toHaveLength(2);
    expect(manager.getDiffStatesForTesting()[0].statsDiff?.items.map(item => item.key)).toEqual(['row_count']);
  });

  it('still explains a fully shared cross-type metric set', () => {
    const { manager } = setup();
    manager.show(
      source('PG items', 'pg'), source('CH items', 'ch'),
      { keyColumns: ['id'], rowLimit: 100 },
      undefined, undefined, undefined, undefined,
      [stat('row_count', 100)], [stat('row_count', 100)],
    );
    expect(mocks.panels[0].webview.html).toContain('showing 1 comparable metric.');
    expect(mocks.panels[0].webview.html).toContain('PostgreSQL row counts may be estimated.');
  });

  it('renders an explicit empty state for a cross-type diff with no comparable metrics', () => {
    const { manager } = setup();
    manager.show(
      source('PG items', 'pg'), source('CH items', 'ch'),
      { keyColumns: ['id'], rowLimit: 100 },
      undefined, undefined, undefined, undefined,
      [stat('total_size', 200)], [stat('total_size', 150)],
    );
    expect(mocks.panels[0].webview.html).toContain('No comparable statistics are available for these database types.');
    expect(mocks.panels[0].webview.html).not.toContain('data-tab="stats"');
  });

  it('does not create a Statistics tab for two empty metric arrays', () => {
    const { manager } = setup();
    manager.show(
      source('PG items', 'pg'), source('CH items', 'ch'),
      { keyColumns: ['id'], rowLimit: 100 },
      undefined, undefined, undefined, undefined, [], [],
    );
    expect(mocks.panels[0].webview.html).not.toContain('id="tabHeader-stats"');
  });

  it('keeps distinct source pairs separate even when their labels match', () => {
    const { manager } = setup();
    manager.show(source('items', 'pg'), source('items', 'ch'), { keyColumns: ['id'], rowLimit: 100 });
    manager.show(source('items', 'pg-2'), source('items', 'ch-2'), { keyColumns: ['id'], rowLimit: 100 });
    expect(mocks.panels).toHaveLength(2);
    expect(manager.getDiffCount()).toBe(2);
  });

  it('swaps sides in place and reverses statistics, types, and edited queries', async () => {
    const { manager } = setup();
    manager.show(
      source('PG items', 'pg'), source('CH items', 'ch'),
      { keyColumns: ['id'], rowLimit: 100 },
      undefined, undefined, undefined, undefined,
      [stat('row_count', 100), stat('dead_tuples', 1), stat('table_size', 2)],
      [stat('row_count', 101), stat('active_parts', 1)],
      { leftQuery: 'SELECT pg', rightQuery: 'SELECT ch', syncMode: false },
    );

    await mocks.panels[0].webview.handler?.({ type: 'swapSides' });

    expect(mocks.panels).toHaveLength(1);
    expect(manager.getDiffCount()).toBe(1);
    const state = manager.getDiffStatesForTesting()[0];
    expect(state.left.label).toBe('CH items');
    expect(state.right.label).toBe('PG items');
    expect(state.leftType).toBe('clickhouse');
    expect(state.rightType).toBe('postgresql');
    expect(state.leftQuery).toBe('SELECT ch');
    expect(state.rightQuery).toBe('SELECT pg');
    expect(state.statsDiff?.summary.leftHiddenCount).toBe(1);
    expect(state.statsDiff?.summary.rightHiddenCount).toBe(2);
    expect(mocks.panels[0].title).toContain('CH items ↔ PG items');
  });

  it('reconnects drivers before rerunning edited queries', async () => {
    const { manager, connectionManager } = setup();
    manager.show(
      source('PG items', 'pg'), source('CH items', 'ch'),
      { keyColumns: ['id'], rowLimit: 100 },
    );
    await mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery',
      leftQuery: 'SELECT id FROM items',
      rightQuery: 'SELECT id FROM items',
      syncMode: false,
    });
    expect(connectionManager.ensureDriver).toHaveBeenCalledTimes(2);
  });

  it('deduplicates reconnect for two sides of the same connection', async () => {
    const { manager, connectionManager } = setup();
    manager.show(
      source('Left items', 'pg'), source('Right items', 'pg'),
      { keyColumns: ['id'], rowLimit: 100 },
    );
    await mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT 1', rightQuery: 'SELECT 2', syncMode: false,
    });
    expect(connectionManager.ensureDriver).toHaveBeenCalledTimes(1);
  });

  it('latest rerun wins and executes immutable query snapshots', async () => {
    const { manager, connectionManager } = setup();
    const executions: Array<{ query: string; resolve: (value: unknown) => void }> = [];
    const driver = {
      execute: vi.fn((query: string) => new Promise(resolve => executions.push({ query, resolve }))),
    };
    connectionManager.ensureDriver.mockResolvedValue(driver);
    manager.show(source('PG items', 'pg'), source('CH items', 'ch'), { keyColumns: ['id'], rowLimit: 100 });

    const first = mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT first-left', rightQuery: 'SELECT first-right', syncMode: false,
    });
    await vi.waitFor(() => expect(executions).toHaveLength(2));
    const second = mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT second-left', rightQuery: 'SELECT second-right', syncMode: false,
    });
    await vi.waitFor(() => expect(executions).toHaveLength(4));
    expect(executions.map(entry => entry.query)).toEqual([
      'SELECT first-left', 'SELECT first-right', 'SELECT second-left', 'SELECT second-right',
    ]);

    const result = { columns: [{ name: 'id', dataType: 'integer' }], rows: [{ id: 2 }] };
    executions[2].resolve(result);
    executions[3].resolve(result);
    await second;
    executions[0].resolve({ ...result, rows: [{ id: 1 }] });
    executions[1].resolve({ ...result, rows: [{ id: 1 }] });
    await first;

    expect(manager.getDiffStatesForTesting()[0].left.rows).toEqual([{ id: 2 }]);
  });

  it('does not apply an earlier rerun that finishes before the latest rerun', async () => {
    const { manager, connectionManager } = setup();
    const executions: Array<{ query: string; resolve: (value: unknown) => void }> = [];
    connectionManager.ensureDriver.mockResolvedValue({
      execute: vi.fn((query: string) => new Promise(resolve => executions.push({ query, resolve }))),
    });
    manager.show(source('PG items', 'pg'), source('CH items', 'ch'), { keyColumns: ['id'], rowLimit: 100 });

    const first = mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT first-left', rightQuery: 'SELECT first-right', syncMode: false,
    });
    await vi.waitFor(() => expect(executions).toHaveLength(2));
    const second = mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT second-left', rightQuery: 'SELECT second-right', syncMode: false,
    });
    await vi.waitFor(() => expect(executions).toHaveLength(4));

    const earlierResult = { columns: [{ name: 'id', dataType: 'integer' }], rows: [{ id: 10 }] };
    executions[0].resolve(earlierResult);
    executions[1].resolve(earlierResult);
    await first;

    expect(manager.getDiffStatesForTesting()[0].left.rows).toEqual([{ id: 1 }]);
    expect(mocks.panels[0].webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'updateDiff' }));

    const latestResult = { columns: [{ name: 'id', dataType: 'integer' }], rows: [{ id: 20 }] };
    executions[2].resolve(latestResult);
    executions[3].resolve(latestResult);
    await second;

    expect(manager.getDiffStatesForTesting()[0].left.rows).toEqual([{ id: 20 }]);
  });

  it('blocks a mutating readonly query before reconnecting either driver', async () => {
    const { manager, connectionManager } = setup();
    connectionManager.isConnectionReadonly.mockImplementation((id: string) => id === 'pg');
    manager.show(source('PG items', 'pg'), source('CH items', 'ch'), { keyColumns: ['id'], rowLimit: 100 });

    await mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'DELETE FROM items', rightQuery: 'SELECT id FROM items', syncMode: false,
    });

    expect(connectionManager.ensureDriver).not.toHaveBeenCalled();
    expect(mocks.panels[0].webview.postMessage).toHaveBeenCalledWith({
      type: 'diffQueryError',
      leftError: 'Connection is read-only. Only SELECT, EXPLAIN, SHOW, and WITH queries are allowed.',
      rightError: undefined,
    });
    expect(manager.getDiffStatesForTesting()[0].left.rows).toEqual([{ id: 1 }]);
  });

  it('keeps the previous diff when one side of a rerun fails', async () => {
    const { manager, connectionManager } = setup();
    connectionManager.ensureDriver.mockResolvedValue({
      execute: vi.fn(async (query: string) => {
        if (query === 'SELECT broken-left') throw new Error('left query failed');
        return { columns: [{ name: 'id', dataType: 'integer' }], rows: [{ id: 2 }] };
      }),
    });
    manager.show(source('PG items', 'pg'), source('CH items', 'ch'), { keyColumns: ['id'], rowLimit: 100 });
    const previous = manager.getDiffStatesForTesting()[0].rowDiff;

    await mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT broken-left', rightQuery: 'SELECT id FROM items', syncMode: false,
    });

    const state = manager.getDiffStatesForTesting()[0];
    expect(state.rowDiff).toBe(previous);
    expect(state.left.rows).toEqual([{ id: 1 }]);
    expect(state.right.rows).toEqual([{ id: 1 }]);
    expect(mocks.panels[0].webview.postMessage).toHaveBeenCalledWith({
      type: 'diffQueryError', leftError: 'left query failed', rightError: undefined,
    });
    expect(mocks.panels[0].webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'updateDiff' }));
  });

  it('keeps the previous diff when a rerun omits a required key column', async () => {
    const { manager, connectionManager } = setup();
    connectionManager.ensureDriver.mockResolvedValue({
      execute: vi.fn(async (query: string) => query === 'SELECT name FROM items'
        ? { columns: [{ name: 'name', dataType: 'text' }], rows: [{ name: 'new' }] }
        : { columns: [{ name: 'id', dataType: 'integer' }], rows: [{ id: 2 }] }),
    });
    manager.show(source('PG items', 'pg'), source('CH items', 'ch'), { keyColumns: ['id'], rowLimit: 100 });
    const previous = manager.getDiffStatesForTesting()[0].rowDiff;

    await mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT name FROM items', rightQuery: 'SELECT id FROM items', syncMode: false,
    });

    const state = manager.getDiffStatesForTesting()[0];
    expect(state.rowDiff).toBe(previous);
    expect(state.left.rows).toEqual([{ id: 1 }]);
    expect(state.right.rows).toEqual([{ id: 1 }]);
    expect(mocks.panels[0].webview.postMessage).toHaveBeenCalledWith({
      type: 'diffQueryError',
      leftError: 'Query results must include key column(s): id',
      rightError: undefined,
    });
    expect(mocks.panels[0].webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'updateDiff' }));
  });

  it('keeps the previous diff when a rerun omits a selected comparison column', async () => {
    const { manager, connectionManager } = setup();
    connectionManager.ensureDriver.mockResolvedValue({
      execute: vi.fn(async () => ({
        columns: [{ name: 'id', dataType: 'integer' }],
        rows: [{ id: 2 }],
      })),
    });
    manager.show(
      source('PG items', 'pg'),
      source('CH items', 'ch'),
      { keyColumns: ['id'], compareColumns: ['id', 'name'], rowLimit: 100 },
    );
    const previous = manager.getDiffStatesForTesting()[0].rowDiff;

    await mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT id FROM items', rightQuery: 'SELECT id FROM items', syncMode: false,
    });

    expect(manager.getDiffStatesForTesting()[0].rowDiff).toBe(previous);
    expect(mocks.panels[0].webview.postMessage).toHaveBeenCalledWith({
      type: 'diffQueryError',
      leftError: 'Query results must include compared column(s): name',
      rightError: 'Query results must include compared column(s): name',
    });
    expect(mocks.panels[0].webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'updateDiff' }));
  });

  it('does not post an async query result after the panel is disposed', async () => {
    const { manager, connectionManager } = setup();
    const resolveExecutions: Array<(value: unknown) => void> = [];
    const execute = vi.fn(() => new Promise(resolve => { resolveExecutions.push(resolve); }));
    connectionManager.ensureDriver.mockResolvedValue({ execute });
    manager.show(source('PG items', 'pg'), source('CH items', 'ch'), { keyColumns: ['id'], rowLimit: 100 });
    const run = mocks.panels[0].webview.handler?.({
      type: 'runDiffQuery', leftQuery: 'SELECT 1', rightQuery: 'SELECT 2', syncMode: false,
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    mocks.panels[0].dispose?.();
    const postsBeforeResolve = mocks.panels[0].webview.postMessage.mock.calls.length;
    const result = { columns: [{ name: 'id', dataType: 'integer' }], rows: [{ id: 1 }] };
    resolveExecutions.forEach(resolve => resolve(result));
    await run;
    expect(mocks.panels[0].webview.postMessage).toHaveBeenCalledTimes(postsBeforeResolve);
    expect(manager.getDiffCount()).toBe(0);
  });
});
