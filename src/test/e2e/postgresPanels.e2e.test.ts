import { vi } from 'vitest';
import * as vscode from 'vscode';
import { registerExportCommands } from '../../commands/exportCommands';
import { registerSchemaCommands } from '../../commands/schemaCommands';
import { CommandContext, setOutputChannel } from '../../commands/shared';
import { registerTableCommands } from '../../commands/tableCommands';
import { PostgresDriver } from '../../drivers/postgres';
import { ConnectionTreeItem, ConnectionTreeProvider } from '../../views/connectionTree';
import { ResultPanelManager } from '../../views/resultPanel';
import { startTestStack, stopTestStack } from '../shared/containers';
import { describeIf, isDockerAvailable } from './helpers/dockerCheck';

const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
vi.mock('vscode', () => ({
  EventEmitter: class {},
  TreeItem: class { constructor(public label: string) {} },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
  ThemeIcon: class {},
  ThemeColor: class {},
  ViewColumn: { One: 1 },
  ProgressLocation: { Notification: 15 },
  Uri: { parse: String, file: String, joinPath: (...parts: string[]) => parts.join('/') },
  l10n: { t: (text: string) => text },
  commands: {
    registerCommand: (name: string, fn: (...args: unknown[]) => Promise<void>) => handlers.set(name, fn),
    executeCommand: vi.fn(async (name: string, ...args: unknown[]) => handlers.get(name)?.(...args)),
  },
  workspace: {
    openTextDocument: ({ content }: { content: string }) => content,
    getConfiguration: () => ({ get: () => false }),
  },
  window: {
    createTextEditorDecorationType: vi.fn(),
    showTextDocument: vi.fn(),
    showQuickPick: async () => ({ value: 'editor' }),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    withProgress: (_options: unknown, run: () => unknown) => run(),
    createWebviewPanel: (_type: string, title: string) => ({
      title,
      reveal: vi.fn(), onDidDispose: vi.fn(),
      webview: {
        asWebviewUri: String, postMessage: vi.fn(),
        onDidReceiveMessage: vi.fn(() => ({ dispose() {} })),
      },
    }),
  },
}));

describeIf(isDockerAvailable)('PostgreSQL table commands', () => {
  it('keeps explicit SQL windows on one page and pages larger limits consistently', async () => {
    const stack = await startTestStack({ pg: true, ch: false, redis: false });
    const driver = new PostgresDriver();
    try {
      const config = { ...stack.pg!, id: 'pg', type: 'postgresql' as const, name: 'PG' };
      await driver.connect(config);
      const state = { config, connected: true };
      const connectionManager = {
        get: () => state, getDriver: () => driver, getAgentAccessError: vi.fn(),
        getConnectionColor: vi.fn(), isConnectionReadonly: () => true,
      };
      const postMessage = vi.fn();
      const resultPanelManager = { show: vi.fn(), postMessage };
      setOutputChannel({ info: vi.fn() } as unknown as vscode.LogOutputChannel);
      registerTableCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext,
        { connectionManager, resultPanelManager } as unknown as CommandContext);

      expect((await driver.execute('CREATE TEMP TABLE items AS SELECT generate_series(1, 25) AS id')).error).toBeUndefined();
      const sql = 'SELECT id FROM items ORDER BY id';
      const open = async () => {
        postMessage.mockClear();
        await vscode.commands.executeCommand('viewstor._openTableDataFromMcp',
          'pg', 'customers', 'public', undefined, sql + ' LIMIT 250', true);
        return postMessage.mock.calls[0][1];
      };
      expect(await open()).toMatchObject({ rowCount: 25, totalPages: 1 });
      expect((await driver.execute('INSERT INTO items SELECT generate_series(26, 1500)')).error).toBeUndefined();
      const first = await open();
      expect(first).toMatchObject({ rowCount: 250, currentPage: 0, totalPages: 3, singlePage: false });
      expect(first.rows).toHaveLength(100);

      const run = async (suffix: string, page = 0) => {
        postMessage.mockClear();
        await vscode.commands.executeCommand('viewstor._runCustomTableQuery',
          'pg', 'customers', 'public', sql + suffix, 100, undefined, 'panel', page);
        return postMessage.mock.calls[0][1];
      };
      expect(await run(' LIMIT 100')).toMatchObject({
        rowCount: 100, totalPages: 1, singlePage: true, isEstimatedCount: false,
      });
      const offset = await run(' LIMIT 120 OFFSET 10');
      expect(offset).toMatchObject({ rowCount: 120, totalPages: 1, singlePage: true });
      expect(offset.rows.map((r: { id: number }) => r.id)).toEqual(Array.from({ length: 120 }, (_, i) => i + 11));
      expect(await run(' LIMIT 1200 OFFSET 0')).toMatchObject({ rowCount: 1000, truncated: true, singlePage: true });

      const last = await run(' LIMIT 250', 2);
      expect(last.rows).toHaveLength(50);
      expect(last.rows[0]).toEqual({ id: 201 });
      expect(await run(' LIMIT 350')).toMatchObject({ rowCount: 350, totalPages: 4 });

      const execute = vi.spyOn(driver, 'execute').mockRejectedValueOnce(new Error('Count unavailable'));
      const fallback = await run(' LIMIT 200', 1);
      expect(execute.mock.calls[0][0]).toContain('COUNT(*)');
      expect(fallback).toMatchObject({ rowCount: 200, totalPages: 2, isEstimatedCount: false });
      expect(fallback.rows).toHaveLength(100);
    } finally {
      await driver.disconnect();
      await stopTestStack(stack);
    }
  });

  it('exports the successful query with the original filter, literal, limits and offset', async () => {
    const stack = await startTestStack({ pg: true, ch: false, redis: false });
    const driver = new PostgresDriver();
    try {
      const config = { ...stack.pg!, id: 'pg', type: 'postgresql' as const, name: 'PG' };
      await driver.connect(config);
      const postMessage = vi.fn();
      const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
      const ctx = {
        connectionManager: { get: () => ({ config }), getDriver: () => driver },
        resultPanelManager: { postMessage },
      } as unknown as CommandContext;
      setOutputChannel({ info: vi.fn() } as unknown as vscode.LogOutputChannel);
      registerTableCommands(context, ctx);
      registerExportCommands(context, ctx);

      const sql = 'SELECT generate_series(1, 1500) AS id';
      const exportRows = async (query: string) => {
        postMessage.mockClear();
        await vscode.commands.executeCommand('viewstor._runCustomTableQuery', 'pg', 'customers', 'public', query, 100);
        const update = postMessage.mock.calls[0][1];
        expect(update.customQuery).toBe(query);
        const show = vi.mocked(vscode.window.showTextDocument);
        show.mockClear();
        await vscode.commands.executeCommand('viewstor._exportAllData', 'pg', 'customers', 'public', 'json', [], update.customQuery);
        return JSON.parse(String(show.mock.calls[0][0]));
      };

      expect(await exportRows(sql + ' ORDER BY id LIMIT 2 OFFSET 350')).toEqual([{ id: 351 }, { id: 352 }]);
      expect(await exportRows(`SELECT 'LIMIT 1' AS note, id FROM (${sql} LIMIT 3) t WHERE id > 1 ORDER BY id`))
        .toEqual([{ note: 'LIMIT 1', id: 2 }, { note: 'LIMIT 1', id: 3 }]);
      expect(await exportRows(sql + ' ORDER BY id LIMIT 250')).toHaveLength(250);
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
      const rows = await exportRows(sql + ' ORDER BY id LIMIT 1200 OFFSET 50');
      expect(rows).toHaveLength(1000);
      expect(rows.at(-1)).toEqual({ id: 1050 });
      expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce();
    } finally {
      await driver.disconnect();
      await stopTestStack(stack);
    }
  });

  it('keeps DDL, delayed page results and edits with the selected database', async () => {
    vi.stubGlobal('__DEV__', false);
    const stack = await startTestStack({ pg: true, ch: false, redis: false });
    const primary = new PostgresDriver();
    const secondary = new PostgresDriver();
    try {
      const config = { ...stack.pg!, id: 'pg', type: 'postgresql' as const, name: 'PG', databases: ['second'] };
      await primary.connect(config);
      expect((await primary.execute('CREATE DATABASE second')).error).toBeUndefined();
      await secondary.connect({ ...config, database: 'second' });
      for (const [driver, marker] of [[primary, 'original'], [secondary, 'alternate']] as const) {
        for (const sql of [
          'CREATE SCHEMA app',
          'CREATE TABLE app.books (id integer PRIMARY KEY, title text, ' + marker + ' text)',
          'CREATE INDEX by_title ON app.books (title, ' + marker + ')',
          `INSERT INTO app.books VALUES (1, '${marker} row')`,
        ]) expect((await driver.execute(sql)).error).toBeUndefined();
      }
      expect((await secondary.execute('CREATE TABLE public.books (id integer)')).error).toBeUndefined();

      const driverFor = (_id: string, db: string) => db === 'second' ? secondary : primary;
      const connectionManager = {
        onDidChange: vi.fn(), get: () => ({ config, connected: true }),
        getConnectionColor: vi.fn(), isConnectionReadonly: () => false,
        getDriver: () => primary, getDriverForDatabase: driverFor, ensureDriver: driverFor,
        getSchemaForDatabase: (id: string, db: string) => driverFor(id, db).getSchema(),
      };
      const context = { subscriptions: [], extensionPath: '', workspaceState: { get: vi.fn() } } as unknown as vscode.ExtensionContext;
      const results = new ResultPanelManager(context);
      const ctx = { connectionManager, resultPanelManager: results } as unknown as CommandContext;
      setOutputChannel({ info: vi.fn(), error: vi.fn() } as unknown as vscode.LogOutputChannel);
      registerSchemaCommands(context, ctx);
      registerTableCommands(context, ctx);
      const tree = new ConnectionTreeProvider(ctx.connectionManager);
      const root = Object.assign(new ConnectionTreeItem('PG'), { connectionId: config.id, itemType: 'connection' });
      const child = async (parent: ConnectionTreeItem, name: string) => {
        const item = (await tree.getChildren(parent)).find(node => node.label === name);
        if (!item) throw new Error(`Missing ${name} under ${parent.label}`);
        return item;
      };
      const books = async (db: string, schema = 'app') => child(await child(await child(root, db), schema), 'books');
      const table = await books('second');
      const index = await child(await child(table, 'Indexes'), 'by_title');
      const column = await child(table, 'title');
      for (const item of [table, index, column]) {
        const show = vi.mocked(vscode.window.showTextDocument);
        show.mockClear();
        await vscode.commands.executeCommand(item === column ? 'viewstor.showColumnIndexDDL' : 'viewstor.showDDL', item);
        expect(show).toHaveBeenCalledTimes(1);
        expect(show.mock.calls[0][0]).toMatch(item === table ? /^CREATE TABLE[^;]*alternate/ : /^CREATE INDEX by_title .*alternate/);
      }

      await vscode.commands.executeCommand('viewstor.showTableData', table);
      const [first] = results.getPanelsForTesting();
      expect(first.webview.html).toContain('alternate row');
      const receive = vi.mocked(first.webview.onDidReceiveMessage).mock.calls[0][0];
      const page = await secondary.getTableData('books', 'app');
      let finish!: () => void;
      const delayed = new Promise<void>(resolve => { finish = resolve; });
      const fetch = vi.spyOn(secondary, 'getTableData').mockReturnValueOnce(delayed.then(() => page));
      receive({ type: 'changePage', page: 0, pageSize: 100 });
      const pending = vi.mocked(vscode.commands.executeCommand).mock.results.at(-1)!.value;
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await vscode.commands.executeCommand('viewstor.showTableData', await books(config.database));
      await vscode.commands.executeCommand('viewstor.showTableData', await books('second', 'public'));
      finish();
      await pending;
      expect(results.getPanelsForTesting()).toHaveLength(3);
      const [, other, sibling] = results.getPanelsForTesting();
      expect(first.title).toBe('app.books — PG / second');
      expect(sibling.title).toBe('public.books — PG / second');
      expect(other.webview.html).toContain('original row');
      expect(first.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ rows: page.rows }));

      const saved = { rows: [], columns: [], rowCount: 1, executionTimeMs: 0 };
      const savePrimary = vi.spyOn(primary, 'execute').mockResolvedValue(saved);
      const saveSecondary = vi.spyOn(secondary, 'execute').mockResolvedValue(saved);
      await receive({ type: 'saveAll', id: 'save', inserts: [], edits: [{ pkValues: { id: 1 }, changes: { title: 'updated' } }] });
      expect(saveSecondary).toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
      expect(savePrimary).not.toHaveBeenCalled();
      expect(first.webview.postMessage).toHaveBeenLastCalledWith({ type: 'saveResult', id: 'save', result: { insertedRows: [] } });
      saveSecondary.mockResolvedValueOnce(saved).mockResolvedValueOnce({ ...saved, error: 'duplicate' });
      await receive({ type: 'saveAll', id: 'batch', inserts: [{ values: { id: 1 }, columnTypes: {} }, { values: { id: 2 }, columnTypes: {} }], edits: [] });
      expect(first.webview.postMessage).toHaveBeenLastCalledWith({ type: 'saveResult', id: 'batch', result: { savedIndexes: [0] } });
      expect(other.webview.postMessage).not.toHaveBeenCalled();
      expect(sibling.webview.postMessage).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await Promise.all([primary.disconnect(), secondary.disconnect()]);
      await stopTestStack(stack);
    }
  });
});
