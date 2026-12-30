import type { SchemaCache } from '../editors/schemaCache';
import * as vscode from 'vscode';
import * as fs from 'fs';
import { MAX_RESULT_ROWS, QueryResult, QueryColumn } from '../types/query';
import { quoteIdentifier } from '../utils/queryHelpers';
import path from 'path';
import type { TempFileManager } from '../services/tempFileManager';

export interface ResultWebviewUris {
  tokensUri: string;
  codiconUri: string;
  resultPanelUri: string;
  shellUri: string;
  elementsUri: string;
  editorUri?: string;
  cspSource: string;
}

// Shared webview primitives (#94). Loaded lazily on first buildResultHtml
// call so module evaluation (and extension activation) stays side-effect-free
// even if the asset is missing from an unusual layout — e.g. a tsc-compiled
// test tree where `dist/test/views/` has no sibling `scripts/` or `webview/`.
const webviewAssets = new Map<string, string>();

function loadWebviewAsset(relative: string): string {
  const cached = webviewAssets.get(relative);
  if (cached !== undefined) return cached;
  const candidates = [
    // Bundled runtime: extension.js sits next to dist/scripts and dist/styles.
    path.join(__dirname, relative),
    // Source / test mode: src/views/ → src/webview/{scripts,styles}.
    path.join(__dirname, '..', 'webview', relative),
    // tsc-compiled tests: dist/test/views/ → project/src/webview/{scripts,styles}.
    path.join(__dirname, '..', '..', '..', 'src', 'webview', relative),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      // Defuse any `</script>` / `</style>` / `<!--` sequences so the asset is
      // safe to inline inside the panel's existing <style> and <script> tags.
      const asset = fs.readFileSync(candidate, 'utf-8')
        .replace(/<\/(script|style)/gi, '<\\/$1')
        .replace(/<!--/g, '<\\!--');
      webviewAssets.set(relative, asset);
      return asset;
    }
  }
  throw new Error(`[viewstor] shared webview asset not found: ${relative}`);
}

export function tablePanelKey(connectionId: string, database: string | undefined, schema: string | undefined, table: string): string {
  return JSON.stringify([connectionId, database, schema, table]);
}

export interface ShowOptions {
  panelKey?: string;
  connectionId?: string;
  tableName?: string;
  schema?: string;
  pkColumns?: string[];
  color?: string;
  readonly?: boolean;
  pageSize?: number;
  currentPage?: number;
  totalRowCount?: number;
  isEstimatedCount?: boolean;
  orderBy?: Array<{ column: string; direction: 'asc' | 'desc' }>;
  /** The SQL query used to fetch this data */
  query?: string;
  /** Database name for multi-DB connections */
  databaseName?: string;
  /** Database type (postgresql, sqlite, clickhouse, redis) — passed to chart for DB-specific SQL */
  databaseType?: string;
  /** Column metadata from getTableInfo — used for inline row insertion (nullable, defaultValue) */
  columnInfo?: Array<{ name: string; nullable: boolean; defaultValue?: string }>;
  /** True when opened from SQL editor (not from tree) — export uses in-memory rows */
  queryMode?: boolean;
  /** Localized loading phrases for the animated loading overlay */
  loadingPhrases?: string[];
}

const PAGE_SIZE_OPTIONS = [50, 100, 500, 1000];
const DEFAULT_PAGE_SIZE = 100;

const LOADING_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="112" viewBox="0 0 128 112" fill="none">
  <g stroke="var(--vscode-descriptionForeground)" stroke-width="2.2">
    <ellipse cx="50" cy="24" rx="30" ry="11"/>
    <path d="M20 24v50c0 6 13.4 11 30 11s30-5 30-11V24"/>
    <path d="M20 46c0 6 13.4 11 30 11s30-5 30-11" stroke-width="1.5" opacity="0.35"/>
    <path d="M20 62c0 6 13.4 11 30 11s30-5 30-11" stroke-width="1.5" opacity="0.35"/>
  </g>
  <g class="loading-magnifier" stroke="var(--vscode-focusBorder)" stroke-width="2.8">
    <circle cx="86" cy="60" r="20"/>
    <line x1="100" y1="74" x2="118" y2="92" stroke-width="4" stroke-linecap="round"/>
  </g>
</svg>`;

const LOADING_CSS = `
  @keyframes searchAnim {
    0%, 100% { transform: translate(0, 0) rotate(0deg); }
    25% { transform: translate(-3px, -4px) rotate(-3deg); }
    50% { transform: translate(4px, -2px) rotate(2deg); }
    75% { transform: translate(-2px, 3px) rotate(-1deg); }
  }
  .loading-magnifier { transform-origin: 86px 60px; animation: searchAnim 2.5s ease-in-out infinite; }
  .loading-content { position: relative; z-index: 1; text-align: center; }
  .loading-phrase { font-size: 14px; color: var(--vscode-descriptionForeground); transition: opacity 0.3s ease; margin-top: 16px; min-height: 20px; }
`;

export class ResultPanelManager {
  private panels = new Map<string, vscode.WebviewPanel>();
  private messageDisposables = new Map<string, vscode.Disposable>();
  private sourceQueries = new Map<string, string>();
  private _tempFileManager: TempFileManager | null = null;
  private _chartNotifier: ((panelKey: string, columns: QueryColumn[], rows: Record<string, unknown>[], query?: string | null) => void) | null = null;

  constructor(private readonly context: vscode.ExtensionContext, private readonly schemaCache?: SchemaCache) {}

  setTempFileManager(t: TempFileManager) { this._tempFileManager = t; }

  /** Exposes live panels to the Extension Host regression suite. */
  getPanelsForTesting(): readonly vscode.WebviewPanel[] {
    return [...this.panels.values()];
  }

  /** Set callback to notify chart panel of data changes */
  setChartNotifier(fn: (panelKey: string, columns: QueryColumn[], rows: Record<string, unknown>[], query?: string | null) => void) {
    this._chartNotifier = fn;
  }

  private getOrCreatePanel(title: string, panelKey: string): vscode.WebviewPanel {
    const targetColumn = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
    let panel = this.panels.get(panelKey);
    if (panel) {
      panel.title = title;
      panel.reveal(targetColumn);
    } else {
      panel = vscode.window.createWebviewPanel(
        'viewstor.results',
        title,
        targetColumn,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [vscode.Uri.file(path.join(this.context.extensionPath, 'dist'))],
        },
      );
      panel.onDidDispose(() => {
        this.panels.delete(panelKey);
        this.sourceQueries.delete(panelKey);
        this.messageDisposables.get(panelKey)?.dispose();
        this.messageDisposables.delete(panelKey);
        if (this._tempFileManager) this._tempFileManager.cleanupForPanel(panelKey);
      });
      this.panels.set(panelKey, panel);
      // Move results panel below the editor, then return focus to editor
      vscode.commands.executeCommand('workbench.action.moveEditorToBelowGroup')
        .then(() => vscode.commands.executeCommand('workbench.action.focusPreviousGroup'))
        .then(undefined, () => { /* command may not exist in all configurations */ });
    }
    return panel;
  }

  private getWebviewUris(webview: vscode.Webview): ResultWebviewUris {
    const distUri = vscode.Uri.file(path.join(this.context.extensionPath, 'dist'));
    return {
      tokensUri: webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'styles', 'tokens.css')).toString(),
      codiconUri: webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'styles', 'codicon.css')).toString(),
      resultPanelUri: webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'styles', 'result-panel.css')).toString(),
      shellUri: webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'scripts', 'webview-shell.js')).toString(),
      elementsUri: webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'scripts', 'vscode-elements.js')).toString(),
      editorUri: webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'scripts', 'sql-editor.js')).toString(),
      cspSource: webview.cspSource,
    };
  }

  /** Open panel immediately with animated loading screen (before data is fetched) */
  showLoading(title: string, opts?: { color?: string; panelKey?: string }) {
    const panel = this.getOrCreatePanel(title, opts?.panelKey ?? title);
    panel.webview.html = buildLoadingHtml(getLoadingPhrases(), opts?.color);
  }

  closePanel(panelKey: string) {
    this.panels.get(panelKey)?.dispose();
  }

  show(result: QueryResult, title?: string, opts?: ShowOptions) {
    const panelTitle = title || 'Query Results';
    const panelKey = opts?.panelKey ?? panelTitle;
    const isKafka = opts?.databaseType === 'kafka';
    const isTableMode = !!(opts?.connectionId && opts?.tableName) && !isKafka;
    const panel = this.getOrCreatePanel(panelTitle, panelKey);

    const phrases = getLoadingPhrases();
    const uris = this.getWebviewUris(panel.webview);
    const widthKey = isTableMode
      ? 'viewstor.columnWidths.' + tablePanelKey(opts.connectionId!, opts.databaseName, opts.schema, opts.tableName!)
      : undefined;
    const columnWidths = widthKey ? this.context.workspaceState.get<[string, number][]>(widthKey) : undefined;
    panel.webview.html = buildResultHtml(result, { ...opts, loadingPhrases: phrases, columnWidths }, uris);

    this.messageDisposables.get(panelKey)?.dispose();

    const ctx = opts || {};
    // A table opened with a query in the editor still shows the base table until that query runs.
    if (ctx.query && (ctx.queryMode || !isTableMode)) this.sourceQueries.set(panelKey, ctx.query);
    else this.sourceQueries.delete(panelKey);
    const tfm = this._tempFileManager;
    const disposable = panel.webview.onDidReceiveMessage((msg) => {
      const canEdit = !ctx.readonly && !isKafka && !(ctx.databaseType === 'mysql' && this.sourceQueries.has(panelKey));
      switch (msg.type) {
        case 'missingColumns':
          void vscode.window.showWarningMessage('Required columns not filled: ' + msg.columns.join(', '));
          break;
        case 'columnWidths':
          if (widthKey && Array.isArray(msg.widths) && msg.widths.every((entry: unknown) =>
            Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && Number.isInteger(entry[1]) && entry[1] >= 40 && entry[1] <= 2000)) {
            void this.context.workspaceState.update(widthKey, msg.widths).then(undefined, error => {
              void vscode.window.showWarningMessage(vscode.l10n.t('Could not save column widths: {0}', String(error)));
            });
          }
          break;
        case 'editorSchema':
          if (isTableMode && ctx.connectionId && this.schemaCache) {
            void this.schemaCache.editorSchema(ctx.connectionId, ctx.databaseName).then(tables => {
              if (this.messageDisposables.get(panelKey) !== disposable) return;
              return panel.webview.postMessage({ type: 'editorSchema', id: 'queryInput', tables });
            });
          }
          break;
        case 'changePage':
          if (isTableMode) {
            if (msg.customQuery) {
              vscode.commands.executeCommand('viewstor._runCustomTableQuery',
                ctx.connectionId, ctx.tableName, ctx.schema, msg.customQuery, msg.pageSize, ctx.databaseName, panelKey, msg.page);
            } else {
              vscode.commands.executeCommand('viewstor._fetchPage',
                ctx.connectionId, ctx.tableName, ctx.schema, msg.page, msg.pageSize, msg.orderBy, ctx.databaseName, panelKey);
            }
          }
          break;
        case 'changePageSize':
          if (isTableMode) {
            if (msg.customQuery) {
              vscode.commands.executeCommand('viewstor._runCustomTableQuery',
                ctx.connectionId, ctx.tableName, ctx.schema, msg.customQuery, msg.pageSize, ctx.databaseName, panelKey, 0);
            } else {
              vscode.commands.executeCommand('viewstor._fetchPage',
                ctx.connectionId, ctx.tableName, ctx.schema, 0, msg.pageSize, msg.orderBy, ctx.databaseName, panelKey);
            }
          }
          break;
        case 'reloadWithSort':
          if (isTableMode) {
            vscode.commands.executeCommand('viewstor._fetchPage',
              ctx.connectionId, ctx.tableName, ctx.schema, 0, msg.pageSize, msg.orderBy, ctx.databaseName, panelKey);
          }
          break;
        case 'refreshCount':
          if (isTableMode) {
            vscode.commands.executeCommand('viewstor._refreshCount',
              ctx.connectionId, ctx.tableName, ctx.schema, panelKey, ctx.databaseName);
          }
          break;
        case 'cancelQuery':
          if (ctx.connectionId) {
            vscode.commands.executeCommand('viewstor._cancelQuery', ctx.connectionId);
          }
          break;
        case 'runCustomQuery':
          if (isTableMode) {
            vscode.commands.executeCommand('viewstor._runCustomTableQuery',
              ctx.connectionId, ctx.tableName, ctx.schema, msg.query, msg.pageSize, ctx.databaseName, panelKey);
          }
          break;
        case 'saveEdits':
          if (!canEdit) break;
          vscode.commands.executeCommand('viewstor._saveEdits',
            ctx.connectionId, ctx.tableName, ctx.schema, ctx.pkColumns, msg.edits, ctx.databaseName, panelKey);
          break;
        case 'saveAll': {
          const finish = (result?: unknown) => {
            if (this.messageDisposables.get(panelKey) !== disposable) return;
            return panel.webview.postMessage({ type: 'saveResult', id: msg.id, result });
          };
          if (!canEdit) return finish();
          return vscode.commands.executeCommand('viewstor._saveAll',
            ctx.connectionId, ctx.tableName, ctx.schema, ctx.pkColumns, msg.inserts, msg.edits, ctx.databaseName, panelKey)
            .then(finish, error => {
              finish();
              void vscode.window.showErrorMessage(String(error));
            });
        }
        case 'staleJsonEdit':
          void vscode.window.showWarningMessage(vscode.l10n.t('The result row changed. Your JSON edits were not applied to the grid.'));
          break;
        case 'editJsonInTab':
          if (isKafka || !msg.rowId) {
            void vscode.workspace.openTextDocument({ language: 'json', content: msg.json })
              .then(document => vscode.window.showTextDocument(document, { preview: true }));
          } else if (tfm) {
            tfm.openJsonEditor(msg.json, {
              panelKey,
              rowIdx: msg.rowIdx,
              rowId: msg.rowId,
              colName: msg.colName,
              colDataType: msg.colDataType,
            });
          }
          break;
        case 'exportAllData':
          if (isTableMode && !ctx.queryMode) {
            vscode.commands.executeCommand('viewstor._exportAllData',
              ctx.connectionId, ctx.tableName, ctx.schema, msg.format, msg.orderBy, msg.customQuery, ctx.databaseName);
          } else {
            vscode.commands.executeCommand('viewstor.exportResults',
              { columns: msg.columns, rows: msg.rows, format: msg.format });
          }
          break;
        case 'insertRow':
          if (isTableMode && canEdit) {
            vscode.commands.executeCommand('viewstor._insertRow',
              ctx.connectionId, ctx.tableName, ctx.schema, msg.row, ctx.databaseName, panelKey);
          }
          break;
        case 'insertRows':
          if (isTableMode && canEdit) {
            vscode.commands.executeCommand('viewstor._insertRows',
              ctx.connectionId, ctx.tableName, ctx.schema, msg.rows, ctx.databaseName, panelKey);
          }
          break;
        case 'deleteRows':
          if (isTableMode && canEdit) {
            vscode.commands.executeCommand('viewstor._deleteRows',
              ctx.connectionId, ctx.tableName, ctx.schema, ctx.pkColumns, msg.rows, ctx.databaseName, msg.pkTypes, panelKey);
          }
          break;
        case 'refreshKafka':
          if (isKafka && ctx.connectionId && ctx.tableName) {
            void vscode.commands.executeCommand<{ error?: string }>('viewstor.mcp.openTableData', ctx.connectionId, ctx.tableName)
              .then(outcome => {
                if (outcome?.error) void vscode.window.showErrorMessage(outcome.error);
              });
          }
          break;
        case 'rerunLastQuery':
          vscode.commands.executeCommand('viewstor.runQuery');
          break;
        case 'visualize':
          vscode.commands.executeCommand('viewstor.visualizeResults', {
            columns: msg.columns,
            rows: msg.rows,
            query: isKafka ? undefined : this.sourceQueries.get(panelKey),
            connectionId: isKafka ? undefined : ctx.connectionId,
            databaseName: ctx.databaseName,
            databaseType: ctx.databaseType,
            color: ctx.color,
            tableName: isKafka ? undefined : ctx.tableName,
            schema: ctx.schema,
            resultPanelKey: panelKey,
          });
          break;
        case 'showOnMap':
          vscode.commands.executeCommand('viewstor.showOnMap', {
            columns: msg.columns,
            rows: msg.rows,
            color: ctx.color,
            tableName: ctx.tableName,
            schema: ctx.schema,
          });
          break;
      }
    });
    this.messageDisposables.set(panelKey, disposable);
  }

  postMessage(panelKey: string, message: unknown, sourceQuery?: string | null) {
    const panel = this.panels.get(panelKey);
    panel?.webview.postMessage(message);
    const msg = message as Record<string, unknown>;
    if (msg.type !== 'updateData') return;

    if (panel && sourceQuery !== undefined) {
      if (sourceQuery === null) this.sourceQueries.delete(panelKey);
      else this.sourceQueries.set(panelKey, sourceQuery);
    }
    this._chartNotifier?.(panelKey, msg.columns as QueryColumn[], msg.rows as Record<string, unknown>[], sourceQuery);
  }
}

function esc(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/<\//g, '<\\/').replace(/<!--/g, '<\\!--');
}

function getLoadingPhrases(): string[] {
  return [
    vscode.l10n.t('Searching high and low...'),
    vscode.l10n.t('Looking under every stone...'),
    vscode.l10n.t('Rummaging through the shelves...'),
    vscode.l10n.t('Checking every nook and cranny...'),
    vscode.l10n.t('Shaking the data tree...'),
  ];
}

/** @internal Exported for testing */
export function buildLoadingHtml(phrases: string[], color?: string): string {
  const colorBorder = color ? `border-top: 2px solid ${color}; background: color-mix(in srgb, ${color} 15%, var(--vscode-editor-background));` : '';
  return `<!DOCTYPE html>
<html>
<head>
<style>
  * { box-sizing: border-box; }
  body { font-family: var(--vscode-font-family); padding:0; margin:0; display:flex; align-items:center; justify-content:center; height:100vh; background:var(--vscode-editor-background); ${colorBorder} }
  ${LOADING_CSS}
</style>
</head>
<body>
  <div class="loading-content">
    ${LOADING_SVG}
    <div id="loadingPhrase" class="loading-phrase">${esc(phrases[0] || '')}</div>
  </div>
<script>
(function() {
  var phrases = ${safeJsonForScript(phrases)};
  var idx = 0;
  if (phrases.length > 1) {
    setInterval(function() {
      var el = document.getElementById('loadingPhrase');
      if (!el) return;
      el.style.opacity = '0';
      setTimeout(function() {
        idx = (idx + 1) % phrases.length;
        el.textContent = phrases[idx];
        el.style.opacity = '1';
      }, 300);
    }, 5000);
  }
})();
</script>
</body>
</html>`;
}

/** @internal Exported for testing */
export function buildResultHtml(result: QueryResult, opts?: ShowOptions & { columnWidths?: [string, number][] }, uris?: ResultWebviewUris): string {

  const colorBg = opts?.color ? `background: color-mix(in srgb, ${opts.color} 15%, var(--vscode-editor-background));` : '';
  const colorBorder = opts?.color ? `border-top: 2px solid ${opts.color}; ${colorBg}` : '';
  const colorBorderBottom = opts?.color ? `border-bottom: 2px solid ${opts.color}; ${colorBg}` : '';
  const activePageSize = opts?.pageSize || DEFAULT_PAGE_SIZE;
  const currentPage = opts?.currentPage || 0;
  const totalRowCount = opts?.totalRowCount ?? result.rows.length;
  const isEstimatedCount = !!opts?.isEstimatedCount;
  const isKafka = opts?.databaseType === 'kafka';
  const isTableMode = !!(opts?.connectionId && opts?.tableName) && !isKafka;
  const browseQuery = isTableMode
    ? `SELECT * FROM ${opts?.schema ? quoteIdentifier(opts.schema, opts.databaseType) + '.' : ''}${quoteIdentifier(opts?.tableName || '', opts?.databaseType)}`
    : '';
  const defaultQuery = opts?.query || browseQuery;

  const headLinks = uris
    ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${uris.cspSource} data:; style-src ${uris.cspSource} 'unsafe-inline'; font-src ${uris.cspSource}; script-src ${uris.cspSource} 'unsafe-inline';">
  <link id="vscode-codicon-stylesheet" rel="stylesheet" href="${uris.codiconUri}">
  <link rel="stylesheet" href="${uris.tokensUri}">
  <script src="${uris.shellUri}"></script>
  <script type="module" src="${uris.elementsUri}"></script>`
    : '';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
${headLinks}
<style>
  ${loadWebviewAsset('styles/context-menu.css')}
  ${loadWebviewAsset('styles/data-grid.css')}
</style>
${uris ? `<link rel="stylesheet" href="${uris.resultPanelUri}">` : ''}
<style>
  /* Inline color overrides (per-connection color) */
  ${colorBorder ? `.toolbar { ${colorBorder} }` : ''}
  ${colorBorderBottom ? `.footer { ${colorBorderBottom} }` : ''}
</style>
<script>
${loadWebviewAsset('scripts/context-menu.js')}
${loadWebviewAsset('scripts/data-grid.js')}
</script>
<script>
${loadWebviewAsset('scripts/sql-highlight.js')}
</script>
</head>
<body class="${isKafka ? (opts?.tableName ? 'kafka-result' : 'kafka-result kafka-query') : ''}">
  <div class="toolbar" role="toolbar" aria-label="Result controls">
    <div class="toolbar-group toolbar-group-status" role="group" aria-label="Query status">
      <span id="statsInfo">${result.executionTimeMs}ms${result.truncated ? ' · truncated' : ''}${result.affectedRows !== undefined ? ' · ' + result.affectedRows + ' affected' : ''}</span>
    </div>
    <div class="toolbar-sep" aria-hidden="true"></div>
    <div class="toolbar-group toolbar-group-search" role="group" aria-label="Search results">
      <vscode-textfield id="searchInput" aria-label="Search results" class="search-field" placeholder="Search...">
        <vscode-icon slot="content-before" name="search" title="Search"></vscode-icon>
      </vscode-textfield>
      <span id="searchCount" class="search-count"></span>
    </div>
    <div class="toolbar-sep" aria-hidden="true"></div>
    <div class="toolbar-group toolbar-group-export" role="group" aria-label="Export and visualize">
      <vscode-button id="exportBtn" secondary icon="export">Export</vscode-button>
      <vscode-button id="visualizeBtn" secondary title="Visualize as chart" aria-label="Visualize as chart" icon="graph"></vscode-button>
      <vscode-button id="mapBtn" secondary title="Show on map" aria-label="Show on map" icon="map"></vscode-button>
    </div>
    <div class="toolbar-spacer"></div>
    <div class="toolbar-group toolbar-group-edit" role="group" aria-label="Edit rows">
      <vscode-button id="addRowBtn" secondary class="hidden" aria-label="Add row" icon="add">Row</vscode-button>
      <vscode-button id="deleteRowBtn" secondary class="hidden" disabled aria-label="Delete selected rows" icon="remove">Row</vscode-button>
      <vscode-button id="saveBtn" class="hidden">Save Changes</vscode-button>
      <vscode-button id="refreshBtn" secondary title="Refresh" aria-label="Refresh" icon="refresh"></vscode-button>
      <vscode-button id="discardBtn" secondary class="hidden">Discard</vscode-button>
    </div>
    <div class="toolbar-sep" aria-hidden="true"></div>
    <div class="toolbar-group toolbar-group-pagination" role="group" aria-label="Pagination">
      <vscode-button id="prevPage" secondary disabled title="Previous page" aria-label="Previous page" icon="chevron-left"></vscode-button>
      <span id="pageInfo"></span>
      <vscode-button id="nextPage" secondary title="Next page" aria-label="Next page" icon="chevron-right"></vscode-button>
      <span class="page-size-label">Rows:
        <vscode-single-select id="pageSize" aria-label="Rows per page">
          ${PAGE_SIZE_OPTIONS.map(n => `<vscode-option value="${n}"${n === activePageSize ? ' selected' : ''}>${n}</vscode-option>`).join('')}
        </vscode-single-select>
      </span>
    </div>
  </div>
  ${isTableMode && opts?.databaseType !== 'qdrant' && opts?.databaseType !== 'mongodb' && opts?.databaseType !== 'neo4j' ? `<div class="query-bar">
    <div class="query-editor-wrap">
      <div class="query-editor-highlight" id="queryHighlight" aria-hidden="true"></div>
      <textarea class="query-editor-textarea has-highlight" id="queryInput" rows="1" wrap="off" spellcheck="false">${esc(defaultQuery)}</textarea>
    </div>
    <vscode-button id="queryRun" title="Run query (Enter); new line (Shift+Enter)" icon="play">Run</vscode-button>
  </div>` : ''}
  <div class="container">
    <div id="loadingOverlay" class="loading-overlay hidden">
      <div class="loading-content">
        ${LOADING_SVG}
        <div id="loadingPhrase" class="loading-phrase">${esc((opts?.loadingPhrases || [])[0] || '')}</div>
        <vscode-button id="cancelQuery" style="margin-top:12px;">Cancel</vscode-button>
      </div>
    </div>
    <table>
      <thead><tr id="headerRow"></tr></thead>
      <tbody id="dataBody"></tbody>
    </table>
  </div>
  <div class="footer">
    <span id="footerRowCount"></span>
    <vscode-button id="refreshCount" secondary title="Get exact row count" aria-label="Get exact row count" icon="sync"></vscode-button>
    <div class="toolbar-spacer"></div>
    <vscode-button id="footerRefreshBtn" secondary title="Refresh" aria-label="Refresh" icon="refresh"></vscode-button>
    <vscode-button id="footerExportBtn" secondary icon="export">Export</vscode-button>
    <vscode-button id="footerAddRowBtn" secondary class="hidden" aria-label="Add row" icon="add">Row</vscode-button>
    <vscode-button id="footerDeleteRowBtn" secondary class="hidden" disabled aria-label="Delete selected rows" icon="remove">Row</vscode-button>
    <vscode-button id="footerSaveBtn" class="hidden">Save Changes</vscode-button>
    <vscode-button id="footerDiscardBtn" secondary class="hidden">Discard</vscode-button>
    <vscode-button id="footerPrev" secondary disabled title="Previous page" aria-label="Previous page" icon="chevron-left"></vscode-button>
    <span id="footerPageInfo"></span>
    <vscode-button id="footerNext" secondary title="Next page" aria-label="Next page" icon="chevron-right"></vscode-button>
  </div>
  <dialog id="unsaved" aria-labelledby="unsavedMessage">
    <p id="unsavedMessage">Unsaved changes will be lost. Continue?</p>
    <vscode-button id="cancelNavigation" secondary autofocus>Cancel</vscode-button>
    <vscode-button id="discardNavigation">Discard</vscode-button>
  </dialog>
  <div id="overlay" class="overlay hidden"></div>
  <div id="exportPopup" class="popup hidden" style="width:360px;">
    <div class="popup-header">
      <span>Export Data</span>
      <vscode-button id="exportClose" secondary title="Close" aria-label="Close" icon="close"></vscode-button>
    </div>
    <div class="popup-body export-form">
      <label for="exportFormat">Format</label>
      <vscode-single-select id="exportFormat" aria-label="Format">
        <vscode-option value="csv">CSV</vscode-option>
        <vscode-option value="tsv">TSV</vscode-option>
        <vscode-option value="csv-semicolon">CSV (semicolon)</vscode-option>
        <vscode-option value="json">JSON</vscode-option>
        <vscode-option value="markdown">Markdown Table</vscode-option>
      </vscode-single-select>
      <p id="exportInfo"></p>
      <vscode-button id="exportConfirm">Export</vscode-button>
    </div>
  </div>
<script>
(function() {
  const vscode = acquireVsCodeApi();
  let columns = ${safeJsonForScript(result.columns)};
  let pageRows = ${safeJsonForScript(result.rows)};
  const pkColumns = ${safeJsonForScript(opts?.pkColumns || [])};
  const columnInfo = ${safeJsonForScript(opts?.columnInfo || [])};
  let IS_READONLY = ${!!opts?.readonly || isKafka || opts?.databaseType === 'qdrant' || opts?.databaseType === 'mongodb' || opts?.databaseType === 'neo4j'};
  const IS_KAFKA = ${isKafka};
  const IS_MYSQL = ${opts?.databaseType === 'mysql'};
  const IS_MSSQL = ${opts?.databaseType === 'mssql'};
  const BROWSE_QUERY = ${safeJsonForScript(browseQuery)};
  let singlePage = false;
  let wasTruncated = false;
  const HAS_TOPIC = ${!!(isKafka && opts?.connectionId && opts?.tableName)};
  const IS_TABLE_MODE = ${isTableMode};
  const IS_QUERY_MODE = ${!!opts?.queryMode};
  let TOTAL_ROW_COUNT = ${totalRowCount};
  let IS_ESTIMATED_COUNT = ${isEstimatedCount};
  let currentPage = ${currentPage};
  let pageSize = ${activePageSize};
  let totalPages = Math.max(1, Math.ceil(TOTAL_ROW_COUNT / pageSize));

  let sortColumns = ${safeJsonForScript(opts?.orderBy || [])};
  var _loadingPhrases = ${safeJsonForScript(opts?.loadingPhrases || [])};
  var _phraseIdx = 0;
  var _phraseInterval = null;

  const selectedCells = new Set();
  let selectionRevision = 0;
  let pendingSave;
  let anchorCell = null;

  // --- Lightweight JSON syntax highlighting ---
  function highlightJson(text) {
    var h = escHtml(text);
    h = h.replace(/"[^"]*"(?=[ ]*:)/g, function(m) { return '<span class="tk-key">' + m + '</span>'; });
    h = h.replace(/:[ ]*"[^"]*"/g, function(m) { var i = m.indexOf('"'); return m.slice(0,i) + '<span class="tk-str">' + m.slice(i) + '</span>'; });
    h = h.replace(/(:[ ]*)(true|false)/g, '$1<span class="tk-bool">$2</span>');
    h = h.replace(/(:[ ]*)(null)/g, '$1<span class="tk-null">$2</span>');
    h = h.replace(/(:[ ]*)(-?[0-9.]+)/g, '$1<span class="tk-num">$2</span>');
    return h;
  }

  // Shared with Diff Panel; the same shipped asset is inlined above.
  var highlightSql = window.ViewstorSql.highlightSql;

  function autoSizeQueryInput(textarea) {
    var maxHeight = 160;
    textarea.style.height = 'auto';
    var height = Math.min(textarea.scrollHeight, maxHeight);
    if (height > 0) textarea.style.height = height + 'px';
    textarea.style.overflowY = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }

  var sqlEditor;
  function updateQueryHighlight() {
    if (sqlEditor) {
      sqlEditor.sync();
      return;
    }
    var textarea = document.getElementById('queryInput');
    var highlight = document.getElementById('queryHighlight');
    if (!textarea || !highlight) return;
    highlight.innerHTML = highlightSql(textarea.value) + '\\n';
    autoSizeQueryInput(textarea);
    highlight.scrollLeft = textarea.scrollLeft;
    highlight.scrollTop = textarea.scrollTop;
  }

  let pendingEdits = new Map();
  let pendingNewRows = new Map(); // rowIdx → { values: {col: val}, editedCols: Set }
  var _lastInsertedRows = [];   // rows from RETURNING * — set before rerunQuery
  var _outOfQueryRows = [];     // inserted rows not found in requeried data
  var _outOfQueryPkSet = new Set(); // PK keys for O(1) lookup
  let originalRows = JSON.parse(JSON.stringify(pageRows));
  const undoStack = []; // { type: 'edit', rowIdx, colName, oldVal } | { type: 'addRow', rowIdx } | { type: 'deleteRow', rowIdx, row, originalRow, newRowEntry? }

  // Build columnInfo lookup: { colName → { nullable, defaultValue } }
  var colInfoMap = {};
  columnInfo.forEach(function(ci) { colInfoMap[ci.name] = ci; });

  const jsonTypes = new Set(['json','jsonb','Object']);
  const boolTypes = new Set(['boolean','Bool']);

  function escHtml(s) { const d=document.createElement('div'); d.textContent=s; return d.innerHTML; }

  function isComplexValue(value, column) {
    if (value !== null && typeof value === 'object') return true;
    if (IS_KAFKA && column?.name === 'value' && typeof value === 'string') {
      const start = value.trimStart()[0];
      if (start !== '{' && start !== '[') return false;
      try { JSON.parse(value); return true; } catch { return false; }
    }
    return false;
  }

  function formatCell(value, col) {
    if (value === '__DEFAULT__') return '<span class="default-val">DEFAULT</span>';
    if (value === null || value === undefined) return '<span class="null-val">NULL</span>';
    // Complex types (arrays, objects, JSON) — show truncated string
    if (isComplexValue(value)) {
      const str = Array.isArray(value) ? pgArrayToString(value) : JSON.stringify(value);
      return escHtml(str.length > 60 ? str.substring(0, 60) + '...' : str);
    }
    const str = String(value);
    if (jsonTypes.has(col.dataType)) {
      const short = str.length > 60 ? str.substring(0, 60) + '...' : str;
      return escHtml(short);
    }
    return escHtml(str);
  }

  function pgArrayToString(arr) {
    return '{' + arr.map(function(v) {
      if (v === null || v === undefined) return 'NULL';
      if (Array.isArray(v)) return pgArrayToString(v);
      if (typeof v === 'object') return JSON.stringify(v);
      var s = String(v);
      if (s === '' || s.includes(',') || s.includes('"') || s.includes('{') || s.includes('}') || s.includes(' ')) return '"' + s.replace(/"/g, '\\\\"') + '"';
      return s;
    }).join(',') + '}';
  }

  function dataTypeClass(dt) {
    if (/^interval/i.test(dt)) return 'timestamp';
    if (/^(u?int|bigint|smallint|tinyint|serial|bigserial|numeric|decimal|real|float|double|money|oid)/i.test(dt)) return 'numeric';
    if (/^(uuid|uniqueidentifier)$/i.test(dt)) return 'uuid';
    if (/^(timestamp|datetime|date|time)/i.test(dt)) return 'timestamp';
    if (/^(bool|boolean|bit)$/i.test(dt)) return 'boolean';
    return 'text';
  }

  // --- Rendering ---
  const widths = new Map(${safeJsonForScript(opts?.columnWidths || [])});
  function setWidth(cell, width) {
    cell.style.width = cell.style.minWidth = cell.style.maxWidth = width + 'px';
  }
  function renderHeader() {
    const headerRow = document.getElementById('headerRow');
    headerRow.innerHTML = '<th class="row-num-header">#</th>' + columns.map((c, i) => {
      const sortIdx = sortColumns.findIndex(s => s.column === c.name);
      let icon = '';
      if (sortIdx >= 0) {
        const dir = sortColumns[sortIdx].direction;
        icon = '<span class="sort-icon">' + (dir === 'asc' ? '▲' : '▼');
        if (sortColumns.length > 1) icon += '<sup>' + (sortIdx+1) + '</sup>';
        icon += '</span>';
      }
      var tc = dataTypeClass(c.dataType);
      return '<th data-col="' + i + '" data-type-class="' + tc + '">' + escHtml(c.name) + icon + '<span class="col-type">' + escHtml(c.dataType) + '</span><div class="col-resize-handle"></div></th>';
    }).join('');
    headerRow.querySelectorAll('th[data-col]').forEach(th => {
      if (!IS_KAFKA && ${opts?.databaseType !== 'qdrant' && opts?.databaseType !== 'neo4j'}) {
        th.addEventListener('click', (e) => { if (e.target.classList && e.target.classList.contains('col-resize-handle')) return; handleSortClick(Number(th.dataset.col), e.shiftKey); });
      }
      th.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const ci = Number(th.dataset.col);
        window.ViewstorContextMenu.open({
          x: e.clientX,
          y: e.clientY,
          items: [{
            label: 'Select Column',
            onClick: () => {
              selectedCells.clear();
              for (let r = 0; r < pageRows.length; r++) selectedCells.add(cellKey(r, ci));
              anchorCell = { row: 0, col: ci };
              updateSelectionUI();
            },
          }],
        });
      });
      const index = Number(th.dataset.col);
      const name = columns[index].name;
      const saved = widths.get(name);
      if (saved) setWidth(th, saved);
      // Column resize handle
      var handle = th.querySelector('.col-resize-handle');
      if (handle) {
        function resize(width) {
          setWidth(th, width);
          const rows = document.getElementById('dataBody').rows;
          for (let i = 0; i < rows.length; i++) setWidth(rows[i].cells[index + 1], width);
          widths.set(name, width);
        }
        function save() {
          if (IS_TABLE_MODE) vscode.postMessage({ type: 'columnWidths', widths: Array.from(widths) });
        }
        handle.addEventListener('dblclick', () => {
          const cells = [th, ...Array.from(document.getElementById('dataBody').rows, row => row.cells[index + 1])];
          for (const cell of cells) setWidth(cell, 40);
          const measured = cells.reduce((max, cell) => Math.max(max, cell.scrollWidth + 2), 40);
          resize(Math.min(2000, measured));
          save();
        });
        handle.addEventListener('mousedown', function(e) {
          e.preventDefault();
          e.stopPropagation();
          const startX = e.clientX;
          const startWidth = th.offsetWidth;
          const originalWidth = widths.get(name);
          function onMove(ev) {
            resize(Math.max(40, Math.min(2000, startWidth + ev.clientX - startX)));
          }
          function onUp() {
            if (widths.get(name) !== originalWidth) save();
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
          }
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        });
      }
    });
  }

  function renderPage() {
    // Replacing the cells removes the visible selection. Drop its row indices too.
    selectedCells.clear();
    anchorCell = null;
    isDragging = isResizing = didDrag = false;
    selectionChanged();
    closeContextMenu();

    const offset = currentPage * pageSize;
    const body = document.getElementById('dataBody');
    const classes = columns.map(c => dataTypeClass(c.dataType));
    body.innerHTML = pageRows.map((row, ri) => {
      const globalRi = offset + ri;
      const newRow = pendingNewRows.get(ri.toString());
      const isNewRow = !!newRow;
      const changes = pendingEdits.get(ri.toString())?.changes;
      const editable = !IS_READONLY && (isNewRow || hasLoadedKey(ri));
      const isOutOfQuery = !isNewRow && _outOfQueryPkSet.size > 0 && pkColumns.length > 0 &&
        _outOfQueryPkSet.has(pkColumns.map(function(pk) { return String(row[pk]); }).join('\\0'));
      const rowNum = '<td class="row-num" data-rownum="' + ri + '">' + (isNewRow ? '+' : (globalRi + 1)) + '</td>';
      const cells = columns.map((c, ci) => {
        const modified = newRow ? newRow.editedCols.has(c.name) : changes && Object.hasOwn(changes, c.name);
        const modClass = modified ? ' modified' : '';
        const isComplex = row[c.name] !== null && row[c.name] !== undefined && row[c.name] !== '__DEFAULT__' && (jsonTypes.has(c.dataType) || isComplexValue(row[c.name], c));
        const jsonClass = isComplex ? ' json-cell' : '';
        const editClass = editable && !isComplex ? ' editable' : '';
        const tc = classes[ci];
        return '<td data-row="' + ri + '" data-col="' + ci + '" data-type-class="' + tc + '" class="' + modClass + jsonClass + editClass + '">' + formatCell(row[c.name], c) + '</td>';
      }).join('');
      var trClass = isNewRow ? ' class="new-row"' : isOutOfQuery ? ' class="out-of-query-row"' : '';
      return '<tr' + trClass + '>' + rowNum + cells + '</tr>';
    }).join('');

    if (widths.size) columns.forEach((column, i) => {
      const saved = widths.get(column.name);
      if (saved) for (const row of body.rows) setWidth(row.cells[i + 1], saved);
    });

    totalPages = singlePage ? 1 : Math.max(1, Math.ceil(TOTAL_ROW_COUNT / pageSize));
    const info = 'Page ' + (currentPage+1) + '/' + totalPages;
    document.getElementById('pageInfo').textContent = info;
    document.getElementById('footerPageInfo').textContent = info;
    const prefix = IS_ESTIMATED_COUNT ? '~' : '';
    document.getElementById('footerRowCount').textContent =
      prefix + TOTAL_ROW_COUNT + (wasTruncated ? '+' : '') + ' row' + (TOTAL_ROW_COUNT !== 1 ? 's' : '');
    document.getElementById('pageSize').disabled = singlePage;
    document.getElementById('refreshCount').disabled = !IS_TABLE_MODE || !!displayedQuery;
    document.getElementById('prevPage').disabled = currentPage === 0;
    document.getElementById('nextPage').disabled = currentPage >= totalPages - 1;
    document.getElementById('footerPrev').disabled = currentPage === 0;
    document.getElementById('footerNext').disabled = currentPage >= totalPages - 1;

    attachCellHandlers();
    if (searchTerm) highlightSearch();
  }

  function selectionChanged() {
    selectionRevision++;
    const disabled = !canDeleteSelection();
    document.getElementById('deleteRowBtn').disabled = disabled;
    document.getElementById('footerDeleteRowBtn').disabled = disabled;
  }

  function attachCellHandlers() {
    document.getElementById('dataBody').querySelectorAll('td[data-row]').forEach(td => {
      td.addEventListener('click', (e) => handleCellClick(td, e));
      td.addEventListener('dblclick', () => {
        const ri = Number(td.dataset.row);
        const ci = Number(td.dataset.col);
        const col = columns[ci];
        const val = pageRows[ri][col.name];
        if (val !== null && val !== undefined && val !== '__DEFAULT__' && (jsonTypes.has(col.dataType) || isComplexValue(val, col))) {
          const str = typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val);
          openJsonInTab(str, ri, col);
          return;
        }
        // Allow editing: existing rows need PK, new rows always editable
        if (IS_READONLY) return;
        if (hasLoadedKey(ri) || pendingNewRows.has(ri.toString())) {
          startEdit(td, ci, ri);
        } else if (!pkColumns.length) {
          console.warn('[viewstor] Editing blocked: table has no primary key columns. pkColumns=', pkColumns, 'readonly=', IS_READONLY);
        }
      });
    });
    // Row number: click selects row, right-click opens copy menu
    document.getElementById('dataBody').querySelectorAll('td[data-rownum]').forEach(td => {
      td.addEventListener('click', () => {
        const ri = Number(td.dataset.rownum);
        selectedCells.clear();
        for (let c = 0; c < columns.length; c++) selectedCells.add(cellKey(ri, c));
        anchorCell = { row: ri, col: 0 };
        updateSelectionUI();
      });
      td.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const ri = Number(td.dataset.rownum);
        // Select row first
        selectedCells.clear();
        for (let c = 0; c < columns.length; c++) selectedCells.add(cellKey(ri, c));
        anchorCell = { row: ri, col: 0 };
        updateSelectionUI();
        showContextMenu(e);
      });
    });
  }

  // --- Selection (drag-select + resize handle + unified border) ---
  function cellKey(r, c) { return r + ':' + c; }
  let isDragging = false;
  let isResizing = false;
  let didDrag = false;

  function handleCellClick(td, e) {
    closeContextMenu();
    if (didDrag) { didDrag = false; return; } // Don't reset after drag
    const row = Number(td.dataset.row);
    const col = Number(td.dataset.col);
    if (e.shiftKey && anchorCell) {
      selectRange(anchorCell.row, anchorCell.col, row, col, e.ctrlKey || e.metaKey);
    } else if (e.ctrlKey || e.metaKey) {
      const k = cellKey(row, col);
      if (selectedCells.has(k)) selectedCells.delete(k); else selectedCells.add(k);
      anchorCell = { row, col };
    } else {
      selectedCells.clear();
      selectedCells.add(cellKey(row, col));
      anchorCell = { row, col };
    }
    updateSelectionUI();
  }

  function selectRange(r1, c1, r2, c2, additive) {
    if (!additive) selectedCells.clear();
    const minR = Math.min(r1, r2), maxR = Math.max(r1, r2);
    const minC = Math.min(c1, c2), maxC = Math.max(c1, c2);
    for (let r = minR; r <= maxR; r++)
      for (let c = minC; c <= maxC; c++)
        selectedCells.add(cellKey(r, c));
  }

  // Drag-select with mouse
  document.getElementById('dataBody').addEventListener('mousedown', (e) => {
    closeContextMenu();
    // Check if clicking the resize handle
    if (e.target.classList && e.target.classList.contains('resize-handle')) {
      isResizing = true;
      e.preventDefault();
      return;
    }
    const td = e.target.closest('td[data-row]');
    if (!td || e.button !== 0) return;
    isDragging = true;
    didDrag = false;
    const row = Number(td.dataset.row);
    const col = Number(td.dataset.col);
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
      selectedCells.clear();
      anchorCell = { row, col };
      selectedCells.add(cellKey(row, col));
      updateSelectionUI();
    }
  });

  document.addEventListener('mousemove', (e) => {
    if (isResizing && anchorCell) {
      const td = document.elementFromPoint(e.clientX, e.clientY)?.closest('td[data-row]');
      if (!td) return;
      // Resize: keep anchor, extend to new cell
      const cells = [...selectedCells].map(k => { const [r,c] = k.split(':').map(Number); return {r,c}; });
      const minR = Math.min(...cells.map(c => c.r));
      const minC = Math.min(...cells.map(c => c.c));
      selectRange(minR, minC, Number(td.dataset.row), Number(td.dataset.col), false);
      updateSelectionUI();
      didDrag = true;
      return;
    }
    if (!isDragging || !anchorCell) return;
    const td = document.elementFromPoint(e.clientX, e.clientY)?.closest('td[data-row]');
    if (!td) return;
    selectRange(anchorCell.row, anchorCell.col, Number(td.dataset.row), Number(td.dataset.col), false);
    updateSelectionUI();
    didDrag = true;
  });

  document.addEventListener('mouseup', () => {
    isDragging = false;
    isResizing = false;
  });

  function updateSelectionUI() {
    // Remove old resize handles
    document.querySelectorAll('.resize-handle').forEach(el => el.remove());
    document.querySelectorAll('td.has-handle').forEach(td => { td.classList.remove('has-handle'); td.style.position = ''; });
    let maxR = -1, maxC = -1;
    document.querySelectorAll('#dataBody td[data-row]').forEach(td => {
      td.classList.remove('cell-selected', 'sel-top', 'sel-bottom', 'sel-left', 'sel-right');
      const r = Number(td.dataset.row), c = Number(td.dataset.col);
      if (selectedCells.has(cellKey(r, c))) {
        td.classList.add('cell-selected');
        if (!selectedCells.has(cellKey(r - 1, c))) td.classList.add('sel-top');
        if (!selectedCells.has(cellKey(r + 1, c))) td.classList.add('sel-bottom');
        if (!selectedCells.has(cellKey(r, c - 1))) td.classList.add('sel-left');
        if (!selectedCells.has(cellKey(r, c + 1))) td.classList.add('sel-right');
        if (r > maxR || (r === maxR && c > maxC)) { maxR = r; maxC = c; }
      }
    });
    // Add resize handle to bottom-right selected cell
    if (selectedCells.size > 0) {
      const brTd = document.querySelector('td[data-row="' + maxR + '"][data-col="' + maxC + '"]');
      if (brTd) {
        brTd.style.position = 'relative';
        brTd.classList.add('has-handle');
        const handle = document.createElement('div');
        handle.className = 'resize-handle';
        brTd.appendChild(handle);
      }
    }
    selectionChanged();
  }

  // --- Context menu ---
  // Click-outside / Escape are handled by the shared ViewstorContextMenu primitive.
  function closeContextMenu() { window.ViewstorContextMenu.close(); }
  function showContextMenu(e) {
    e.preventDefault();
    if (selectedCells.size === 0) return;
    const items = window.ViewstorDataGrid.buildCopyMenuItems(copySelection);
    if (canDeleteSelection()) {
      items.push({ separator: true });
      items.push({ label: 'Delete Row(s)', destructive: true, onClick: sendDeleteRows });
    }
    window.ViewstorContextMenu.open({ x: e.clientX, y: e.clientY, items });
  }
  document.getElementById('dataBody').addEventListener('contextmenu', showContextMenu);

  function getSelectionData() {
    const cells = [...selectedCells].map(k => { const [r,c] = k.split(':').map(Number); return {r,c}; });
    const rowIdxs = [...new Set(cells.map(c => c.r))].sort((a,b) => a-b);
    const colIdxs = [...new Set(cells.map(c => c.c))].sort((a,b) => a-b);
    return { rowIdxs, colIdxs };
  }

  function copySelection(fmt) {
    const { rowIdxs, colIdxs } = getSelectionData();
    const headers = colIdxs.map(c => columns[c].name);
    const rows = rowIdxs.map(r => colIdxs.map(c => {
      if (!selectedCells.has(cellKey(r, c))) return '';
      const val = pageRows[r][columns[c].name];
      return val === null || val === undefined ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
    }));
    const text = window.ViewstorDataGrid.copyAsText(headers, rows, fmt, (_, i) => isNumericCol(colIdxs[i]));
    navigator.clipboard.writeText(text);
  }

  var numericTypeRe = /^(int|integer|bigint|smallint|serial|bigserial|numeric|decimal|real|float|double|money|oid|Int8|Int16|Int32|Int64|UInt8|UInt16|UInt32|UInt64|Float32|Float64)/i;

  function isNumericCol(colIdx) {
    var dt = columns[colIdx].dataType;
    return numericTypeRe.test(dt) || boolTypes.has(dt);
  }

  const unsaved = document.getElementById('unsaved');
  // A button can restore SQL focus on keydown, before the browser inserts the key.
  unsaved.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') e.preventDefault();
  });
  document.getElementById('cancelNavigation').addEventListener('click', () => unsaved.close('cancel'));
  document.getElementById('discardNavigation').addEventListener('click', () => unsaved.close('discard'));

  document.addEventListener('keydown', (e) => {
    if (unsaved.open || pendingSave) return;
    if (e.key === 'Escape') { closeExportPopup(); closeContextMenu(); return; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyF') {
      e.preventDefault();
      const input = searchInput.wrappedElement;
      if (input) {
        input.focus();
        input.select();
      }
      return;
    }
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable], vscode-textfield, vscode-single-select')) return;
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyC' && selectedCells.size > 0) {
      e.preventDefault();
      copySelection('tsv');
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation(); // Keep VS Code from also undoing the last search input.
      performUndo();
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyV' && !e.shiftKey) {
      if (IS_READONLY || selectedCells.size === 0) return;
      e.preventDefault();
      const revision = selectionRevision;
      navigator.clipboard.readText().then(function(text) {
        if (!text || revision !== selectionRevision) return;
        performPaste(text);
      }).catch(function() {});
    }
  });

  // VS Code sandboxes webviews without native confirmation dialogs.
  function confirmNavigation() {
    if (!pendingEdits.size && !pendingNewRows.size) return true;
    if (unsaved.open) return false;
    unsaved.returnValue = '';
    unsaved.showModal();
    return new Promise(resolve => {
      unsaved.addEventListener('close', () => resolve(unsaved.returnValue === 'discard'), { once: true });
    });
  }

  async function handleSortClick(colIdx, shiftKey) {
    if (!await confirmNavigation()) return;
    const colName = columns[colIdx].name;
    let nextSort = sortColumns.map(s => ({ ...s }));
    const existing = nextSort.findIndex(s => s.column === colName);
    if (shiftKey) {
      if (existing >= 0) {
        if (nextSort[existing].direction === 'asc') nextSort[existing].direction = 'desc';
        else nextSort.splice(existing, 1);
      } else { nextSort.push({ column: colName, direction: 'asc' }); }
    } else {
      if (existing >= 0 && nextSort.length === 1) {
        if (nextSort[0].direction === 'asc') nextSort[0].direction = 'desc';
        else nextSort = [];
      } else { nextSort = [{ column: colName, direction: 'asc' }]; }
    }

    if (displayedQuery) {
      const sorted = applySortToQuery(displayedQuery, nextSort);
      if (sorted === displayedQuery) return;
      showLoading();
      if (queryInput && queryInput.value.trim().replace(/;+$/, '').trimEnd() === displayedQuery) {
        queryInput.value = sorted;
        updateQueryHighlight();
      }
      vscode.postMessage({ type: 'runCustomQuery', query: sorted, pageSize: pageSize });
    } else {
      showLoading();
      vscode.postMessage({ type: 'reloadWithSort', orderBy: nextSort, pageSize });
    }
  }

  var SQL_RESERVED_SET = new Set(['select','from','where','and','or','not','in','is','null','as','on','join','left','right','inner','outer','full','cross','order','by','group','having','limit','offset','insert','into','values','update','set','delete','create','alter','drop','table','index','view','distinct','between','like','ilike','exists','case','when','then','else','end','union','all','asc','desc','with','default','cascade','primary','key','references','foreign','constraint','returning','explain','analyze','true','false','boolean','integer','text','varchar','numeric','serial','bigserial','timestamp','timestamptz','date','time','interval','json','jsonb','uuid','array','bigint','smallint','real','double','precision','char','decimal','float','check','unique','grant','revoke','role','user','type','enum','schema','database','sequence','trigger','function','procedure','begin','commit','rollback','abort','do','for','if','loop','return','raise','exception']);
  function quoteId(name) {
    if (IS_MYSQL) {
      const quote = String.fromCharCode(96);
      return quote + name.replaceAll(quote, quote + quote) + quote;
    }
    if (/^[a-z_][a-z0-9_]*$/.test(name) && !SQL_RESERVED_SET.has(name)) return name;
    return '"' + name.replace(/"/g, '""') + '"';
  }

  function findOuterKw(sql, kw) {
    var depth = 0, idx = 0;
    while (idx < sql.length) {
      var ch = sql[idx];
      if (ch === '(') { depth++; idx++; continue; }
      if (ch === ')') { depth--; idx++; continue; }
      if (ch === "'") { idx++; while (idx < sql.length) { if (sql[idx] === "'" && sql[idx+1] === "'") { idx += 2; continue; } if (sql[idx] === "'") { idx++; break; } idx++; } continue; }
      if (depth === 0 && kw.test(sql.substring(idx))) return idx;
      idx++;
    }
    return -1;
  }

  function parseOrderByFromQuery(query) {
    var q = query.replace(/;+\\s*$/, '');
    var orderPos = findOuterKw(q, /^\\s*ORDER\\s+BY\\b/i);
    if (orderPos < 0) return [];
    var afterOrder = q.substring(orderPos);
    var kwMatch = afterOrder.match(/^\\s*ORDER\\s+BY\\s+/i);
    if (!kwMatch) return [];
    var rest = afterOrder.substring(kwMatch[0].length);
    var limitPos = findOuterKw(rest, /^\\s*(LIMIT|OFFSET)\\b/i);
    var clause = limitPos >= 0 ? rest.substring(0, limitPos) : rest;
    var parts = clause.split(',');
    var result = [];
    for (var pi = 0; pi < parts.length; pi++) {
      var raw = parts[pi].trim();
      if (!raw) continue;
      // Skip expressions / positional / qualified names — only simple "col [ASC|DESC]"
      var m = raw.match(/^(?:"([^"]+)"|\`([^\`]+)\`|([A-Za-z_][A-Za-z0-9_]*))(?:\\s+(ASC|DESC))?\\s*$/i);
      if (!m) continue;
      var name = m[1] || m[2] || m[3];
      var dir = (m[4] || 'ASC').toLowerCase();
      result.push({ column: name, direction: dir });
    }
    return result;
  }

  function applySortToQuery(query, sorts) {
    var q = query.replace(/;+\\s*$/, '');
    if (IS_MSSQL && !sorts.length) return query;
    // Remove outermost ORDER BY (skip subqueries)
    var orderPos = findOuterKw(q, /^\\s*ORDER\\s+BY\\b/i);
    if (orderPos >= 0) {
      var afterOrder = q.substring(orderPos);
      var endMatch = afterOrder.match(/\\s+ORDER\\s+BY\\b/i);
      var orderLen = endMatch ? endMatch[0].length : 0;
      var rest = q.substring(orderPos + orderLen);
      var limitPos = findOuterKw(rest, /^\\s*(LIMIT|OFFSET)\\b/i);
      if (limitPos >= 0) { q = q.substring(0, orderPos) + rest.substring(limitPos); }
      else { q = q.substring(0, orderPos); }
    }
    if (sorts.length > 0) {
      var orderClause = ' ORDER BY ' + sorts.map(function(s) {
        return quoteId(s.column) + ' ' + s.direction.toUpperCase();
      }).join(', ');
      var lp = findOuterKw(q, /^\\s*(LIMIT|OFFSET)\\b/i);
      if (lp >= 0) {
        q = q.substring(0, lp) + orderClause + q.substring(lp);
      } else {
        q += orderClause;
      }
    }
    return q;
  }

  // --- Editing ---
  function startEdit(td, colIdx, rowIdx) {
    if (td.classList.contains('editing')) return;
    const col = columns[colIdx];
    const currentVal = pageRows[rowIdx][col.name];
    const valStr = currentVal === null || currentVal === undefined || currentVal === '__DEFAULT__' ? '' : (typeof currentVal === 'object' ? JSON.stringify(currentVal) : String(currentVal));
    td.classList.add('editing');
    if (col.enumValues && col.enumValues.length > 0) {
      makeSelect(td, col, rowIdx, valStr, currentVal, col.enumValues);
    } else if (boolTypes.has(col.dataType)) {
      const opts = ['true', 'false'];
      if (col.nullable) opts.push('__NULL__');
      makeSelectBool(td, col, rowIdx, currentVal, opts);
    } else {
      makeInput(td, col, rowIdx, valStr);
    }
  }

  function makeSelect(td, col, rowIdx, valStr, currentVal, options) {
    const select = document.createElement('select');
    if (col.nullable) { const o = document.createElement('option'); o.value='__NULL__'; o.textContent='(NULL)'; if(currentVal===null||currentVal===undefined) o.selected=true; select.appendChild(o); }
    options.forEach(v => { const o = document.createElement('option'); o.value=v; o.textContent=v; if(v===valStr) o.selected=true; select.appendChild(o); });
    select.addEventListener('change', () => finishEdit(td, col, rowIdx, select.value==='__NULL__'?null:select.value));
    select.addEventListener('blur', () => { if (td.classList.contains('editing')) finishEdit(td, col, rowIdx, select.value==='__NULL__'?null:select.value); });
    select.addEventListener('keydown', e => { if(e.key==='Escape') cancelEdit(td,col,rowIdx); });
    td.textContent=''; td.appendChild(select); select.focus();
  }

  function makeSelectBool(td, col, rowIdx, currentVal, options) {
    const select = document.createElement('select');
    options.forEach(v => { const o = document.createElement('option'); if(v==='__NULL__'){o.value='__NULL__';o.textContent='(NULL)';if(currentVal===null||currentVal===undefined)o.selected=true;}else{o.value=v;o.textContent=v;if(String(currentVal)===v)o.selected=true;} select.appendChild(o); });
    select.addEventListener('change', () => { let val=select.value==='__NULL__'?null:select.value==='true'; finishEdit(td,col,rowIdx,val); });
    select.addEventListener('blur', () => { if (!td.classList.contains('editing')) return; let val=select.value==='__NULL__'?null:select.value==='true'; finishEdit(td,col,rowIdx,val); });
    select.addEventListener('keydown', e => { if(e.key==='Escape') cancelEdit(td,col,rowIdx); });
    td.textContent=''; td.appendChild(select); select.focus();
  }

  function makeInput(td, col, rowIdx, valStr) {
    const input = document.createElement('input');
    input.type='text'; input.value=valStr;
    var isNew = pendingNewRows.has(rowIdx.toString());
    var ci = colInfoMap[col.name];
    if (isNew && ci && ci.defaultValue != null) input.placeholder = 'DEFAULT';
    function resolveVal() {
      if (input.value === '') {
        // For new rows with DEFAULT, empty means keep DEFAULT
        if (isNew && ci && ci.defaultValue != null) return '__DEFAULT__';
        return null;
      }
      return input.value;
    }
    input.addEventListener('blur', () => { if (td.classList.contains('editing')) finishEdit(td, col, rowIdx, resolveVal()); });
    input.addEventListener('keydown', e => { if(e.key==='Enter') finishEdit(td,col,rowIdx,resolveVal()); if(e.key==='Escape') cancelEdit(td,col,rowIdx); });
    td.textContent=''; td.appendChild(input); input.focus(); input.select();
  }

  function finishEdit(td, col, rowIdx, newVal) {
    td.classList.remove('editing');
    td.classList.remove('invalid-cell');
    const oldVal = originalRows[rowIdx][col.name];
    const prevVal = pageRows[rowIdx][col.name];
    if (jsonTypes.has(col.dataType) && typeof newVal === 'string') { try { newVal = JSON.parse(newVal); } catch {} }
    const newStr = typeof newVal === 'object' && newVal !== null ? JSON.stringify(newVal) : String(newVal);
    const prevStr = typeof prevVal === 'object' && prevVal !== null ? JSON.stringify(prevVal) : String(prevVal);
    if (newStr !== prevStr) {
      undoStack.push({ type: 'edit', rowIdx, colName: col.name, oldVal: prevVal });
    }
    pageRows[rowIdx][col.name] = newVal;
    td.innerHTML = formatCell(newVal, col);
    if (searchTerm && (newVal == null ? '' : newStr) !== (prevVal == null ? '' : prevStr)) highlightSearch();

    // Track edits for new rows separately
    if (pendingNewRows.has(rowIdx.toString())) {
      var nr = pendingNewRows.get(rowIdx.toString());
      nr.values[col.name] = newVal;
      nr.editedCols.add(col.name);
      td.classList.add('modified');
      updateSaveButtons();
      return;
    }

    const oldStr = typeof oldVal === 'object' && oldVal !== null ? JSON.stringify(oldVal) : String(oldVal);
    if (newStr !== oldStr) {
      const pkValues = {};
      const pkTypes = {};
      pkColumns.forEach(pk => {
        pkValues[pk] = originalRows[rowIdx][pk];
        var pkCol = columns.find(function(c) { return c.name === pk; });
        if (pkCol) pkTypes[pk] = pkCol.dataType;
      });
      if (!pendingEdits.has(rowIdx.toString())) pendingEdits.set(rowIdx.toString(), { rowIdx, changes: {}, columnTypes: {}, pkValues, pkTypes });
      pendingEdits.get(rowIdx.toString()).changes[col.name] = newVal;
      pendingEdits.get(rowIdx.toString()).columnTypes[col.name] = col.dataType;
      td.classList.add('modified');
    } else {
      const edit = pendingEdits.get(rowIdx.toString());
      if (edit) { delete edit.changes[col.name]; if (Object.keys(edit.changes).length === 0) pendingEdits.delete(rowIdx.toString()); }
      td.classList.remove('modified');
    }
    updateSaveButtons();
  }

  function cancelEdit(td, col, rowIdx) {
    td.classList.remove('editing');
    td.innerHTML = formatCell(pageRows[rowIdx][col.name], col);
  }

  function performUndo() {
    if (undoStack.length === 0) return;
    var action = undoStack.pop();

    if (action.type === 'edit') {
      var ri = action.rowIdx;
      var colName = action.colName;
      pageRows[ri][colName] = action.oldVal;

      // Update pendingEdits / pendingNewRows
      if (pendingNewRows.has(ri.toString())) {
        var nr = pendingNewRows.get(ri.toString());
        nr.values[colName] = action.oldVal;
        nr.editedCols.delete(colName);
      } else {
        var origVal = originalRows[ri][colName];
        var origStr = typeof origVal === 'object' && origVal !== null ? JSON.stringify(origVal) : String(origVal);
        var restoredStr = typeof action.oldVal === 'object' && action.oldVal !== null ? JSON.stringify(action.oldVal) : String(action.oldVal);
        if (origStr === restoredStr) {
          // Back to original — remove from pendingEdits
          var edit = pendingEdits.get(ri.toString());
          if (edit) { delete edit.changes[colName]; delete edit.columnTypes[colName]; if (Object.keys(edit.changes).length === 0) pendingEdits.delete(ri.toString()); }
        } else {
          // Still differs from original — update pendingEdits
          if (pendingEdits.has(ri.toString())) {
            pendingEdits.get(ri.toString()).changes[colName] = action.oldVal;
          }
        }
      }
      renderPage();
      updateSaveButtons();
    } else if (action.type === 'addRow') {
      var ri = action.rowIdx;
      pendingNewRows.delete(ri.toString());
      pageRows.splice(ri, 1);
      originalRows.splice(ri, 1);
      renderPage();
      updateSaveButtons();
    }
  }

  function performPaste(text) {
    var lines = text.replace(/\\r\\n$/, '').replace(/\\n$/, '').split(/\\r?\\n/);
    var grid = lines.map(function(line) { return line.split('\\t'); });
    if (grid.length === 0) return;

    var cells = [...selectedCells].map(function(k) { var parts = k.split(':').map(Number); return { r: parts[0], c: parts[1] }; });
    var rowIdxs = [...new Set(cells.map(function(c) { return c.r; }))].sort(function(a, b) { return a - b; });
    var colIdxs = [...new Set(cells.map(function(c) { return c.c; }))].sort(function(a, b) { return a - b; });
    var isSingle = grid.length === 1 && grid[0].length === 1;

    for (var ri = 0; ri < rowIdxs.length; ri++) {
      var rowIdx = rowIdxs[ri];
      if (!hasLoadedKey(rowIdx) && !pendingNewRows.has(rowIdx.toString())) continue;
      for (var ci = 0; ci < colIdxs.length; ci++) {
        var colIdx = colIdxs[ci];
        if (!selectedCells.has(cellKey(rowIdx, colIdx))) continue;
        if (colIdx >= columns.length) continue;

        var clipRow = isSingle ? 0 : ri % grid.length;
        var clipCol = isSingle ? 0 : ci % (grid[clipRow] ? grid[clipRow].length : 1);
        var rawVal = grid[clipRow] && grid[clipRow][clipCol] != null ? grid[clipRow][clipCol] : '';
        var newVal = (rawVal === '' || rawVal.toUpperCase() === 'NULL') ? null : rawVal;

        var col = columns[colIdx];
        var prevVal = pageRows[rowIdx][col.name];
        var prevStr = typeof prevVal === 'object' && prevVal !== null ? JSON.stringify(prevVal) : String(prevVal);
        var newStr = newVal === null ? 'null' : String(newVal);
        if (prevStr !== newStr) {
          undoStack.push({ type: 'edit', rowIdx: rowIdx, colName: col.name, oldVal: prevVal });
        }
        pageRows[rowIdx][col.name] = newVal;

        // Update tracking structures
        if (pendingNewRows.has(rowIdx.toString())) {
          var nr = pendingNewRows.get(rowIdx.toString());
          nr.values[col.name] = newVal;
          nr.editedCols.add(col.name);
        } else {
          var origVal = originalRows[rowIdx][col.name];
          var origStr = typeof origVal === 'object' && origVal !== null ? JSON.stringify(origVal) : String(origVal);
          if (newStr !== origStr) {
            var pkValues = {};
            var pkTypes = {};
            pkColumns.forEach(function(pk) {
              pkValues[pk] = originalRows[rowIdx][pk];
              var pkCol = columns.find(function(c) { return c.name === pk; });
              if (pkCol) pkTypes[pk] = pkCol.dataType;
            });
            if (!pendingEdits.has(rowIdx.toString())) pendingEdits.set(rowIdx.toString(), { rowIdx: rowIdx, changes: {}, columnTypes: {}, pkValues: pkValues, pkTypes: pkTypes });
            pendingEdits.get(rowIdx.toString()).changes[col.name] = newVal;
            pendingEdits.get(rowIdx.toString()).columnTypes[col.name] = col.dataType;
          } else {
            var edit = pendingEdits.get(rowIdx.toString());
            if (edit) { delete edit.changes[col.name]; if (Object.keys(edit.changes).length === 0) pendingEdits.delete(rowIdx.toString()); }
          }
        }
      }
    }
    renderPage();
    updateSaveButtons();
  }

  function updateSaveButtons() {
    const hasChanges = pendingEdits.size > 0 || pendingNewRows.size > 0;
    document.getElementById('saveBtn').classList.toggle('hidden', !hasChanges);
    document.getElementById('discardBtn').classList.toggle('hidden', !hasChanges);
    document.getElementById('footerSaveBtn').classList.toggle('hidden', !hasChanges);
    document.getElementById('footerDiscardBtn').classList.toggle('hidden', !hasChanges);
  }

  // Validate new rows: return array of { rowIdx, missingCols } for rows with unfilled required columns
  function validateNewRows() {
    var errors = [];
    pendingNewRows.forEach(function(nr, key) {
      var missing = [];
      columns.forEach(function(col) {
        var ci = colInfoMap[col.name];
        var val = nr.values[col.name];
        // Required = not nullable AND no default value
        var isRequired = ci && !ci.nullable && ci.defaultValue == null;
        if (isRequired && (val === null || val === undefined)) {
          missing.push(col.name);
        }
      });
      if (missing.length > 0) errors.push({ rowIdx: parseInt(key), missingCols: missing });
    });
    return errors;
  }

  // Highlight invalid cells and return true if valid
  function highlightInvalidCells(errors) {
    // Clear previous highlights
    document.querySelectorAll('td.invalid-cell').forEach(function(td) { td.classList.remove('invalid-cell'); });
    if (errors.length === 0) return true;
    errors.forEach(function(err) {
      err.missingCols.forEach(function(colName) {
        var ci = columns.findIndex(function(c) { return c.name === colName; });
        if (ci >= 0) {
          var td = document.querySelector('td[data-row="' + err.rowIdx + '"][data-col="' + ci + '"]');
          if (td) td.classList.add('invalid-cell');
        }
      });
    });
    return false;
  }

  function setSaving(active) {
    document.getElementById('cancelQuery').classList.toggle('hidden', active);
    document.querySelectorAll('.toolbar, .footer, .query-bar, .container table').forEach(el => { el.inert = active; });
    if (active) showLoading();
    else hideLoading();
  }

  document.getElementById('saveBtn').addEventListener('click', () => {
    if (pendingSave) return;
    // Validate new rows first
    var validationErrors = validateNewRows();
    if (validationErrors.length > 0) {
      highlightInvalidCells(validationErrors);
      var allMissing = [];
      validationErrors.forEach(function(err) { allMissing = allMissing.concat(err.missingCols); });
      var unique = allMissing.filter(function(v, i, a) { return a.indexOf(v) === i; });
      vscode.postMessage({ type: 'missingColumns', columns: unique });
      return;
    }
    highlightInvalidCells([]);

    // Collect all changes and send as a single atomic message
    var newRowInserts = [];
    if (pendingNewRows.size > 0) {
      pendingNewRows.forEach(function(nr) {
        var colValues = {};
        var colTypes = {};
        columns.forEach(function(col) {
          colValues[col.name] = nr.values[col.name];
          colTypes[col.name] = col.dataType;
        });
        newRowInserts.push({ values: colValues, columnTypes: colTypes });
      });
    }
    var editsList = pendingEdits.size > 0 ? [...pendingEdits.values()] : [];
    pendingSave = crypto.randomUUID();
    selectionRevision++;
    setSaving(true);
    vscode.postMessage({ type: 'saveAll', id: pendingSave, inserts: newRowInserts, edits: editsList });
  });

  document.getElementById('discardBtn').addEventListener('click', () => resetEdits());

  // A preview doesn't change database keys. Keep only the drafts that still need saving.
  function resetEdits(result) {
    const saved = result?.savedIndexes && new Set(result.savedIndexes);
    const inserts = [...pendingNewRows.values()];
    pageRows.length -= inserts.length;
    originalRows.length = pageRows.length;
    pendingNewRows.clear();
    inserts.forEach((entry, i) => {
      if (!saved || saved.has(i)) return;
      pendingNewRows.set(String(pageRows.length), entry);
      pageRows.push(entry.values);
      originalRows.push({});
    });
    for (const [i, edit] of [...pendingEdits.values()].entries()) {
      if (saved && !saved.has(inserts.length + i)) continue;
      const row = edit.rowIdx;
      if (result) {
        // A successful key change can make the old key refer to a different row.
        // Wait for a reload before allowing another write against this row.
        originalRows[row] = pkColumns.some(pk => Object.hasOwn(edit.changes, pk))
          ? null : JSON.parse(JSON.stringify(pageRows[row]));
      } else {
        pageRows[row] = JSON.parse(JSON.stringify(originalRows[row]));
      }
      pendingEdits.delete(String(edit.rowIdx));
    }
    undoStack.length = 0;
    renderPage();
    updateSaveButtons();
  }

  // --- Add / Delete Rows ---
  function updateRowActions() {
    for (const id of ['addRowBtn', 'footerAddRowBtn']) {
      document.getElementById(id).classList.toggle('hidden', IS_READONLY || !IS_TABLE_MODE);
    }
    for (const id of ['deleteRowBtn', 'footerDeleteRowBtn']) {
      document.getElementById(id).classList.toggle('hidden', IS_READONLY || !IS_TABLE_MODE || !pkColumns.length);
    }
  }
  updateRowActions();

  document.getElementById('addRowBtn').addEventListener('click', () => {
    var newRow = {};
    columns.forEach(function(c) {
      var ci = colInfoMap[c.name];
      newRow[c.name] = (ci && ci.defaultValue != null) ? '__DEFAULT__' : null;
    });
    pageRows.push(newRow);
    originalRows.push(JSON.parse(JSON.stringify(newRow)));
    var rowIdx = pageRows.length - 1;
    pendingNewRows.set(rowIdx.toString(), { values: newRow, editedCols: new Set() });
    undoStack.push({ type: 'addRow', rowIdx });
    renderPage();
    updateSaveButtons();
    // Scroll to the new row
    var body = document.getElementById('dataBody');
    if (body && body.lastElementChild) body.lastElementChild.scrollIntoView({ block: 'nearest' });
  });

  function sendDeleteRows() {
    if (!canDeleteSelection()) return;
    var rowSet = new Set();
    selectedCells.forEach(function(key) { rowSet.add(parseInt(key.split(':')[0])); });
    var rowsToDelete = [];
    var pTypes = {};
    pkColumns.forEach(function(pk) {
      var c = columns.find(function(col) { return col.name === pk; });
      if (c) pTypes[pk] = c.dataType;
    });
    rowSet.forEach(function(ri) {
      var pkVals = {};
      pkColumns.forEach(function(pk) { pkVals[pk] = originalRows[ri][pk]; });
      rowsToDelete.push(pkVals);
    });
    vscode.postMessage({ type: 'deleteRows', rows: rowsToDelete, pkTypes: pTypes });
  }

  function hasLoadedKey(row) {
    const source = originalRows[row];
    return !!source && pkColumns.length > 0 && pkColumns.every(pk => Object.hasOwn(source, pk) && source[pk] != null);
  }

  function canDeleteSelection() {
    if (!selectedCells.size || IS_READONLY || !IS_TABLE_MODE) return false;
    for (const key of selectedCells) {
      const row = key.slice(0, key.indexOf(':'));
      if (pendingNewRows.has(row) || !hasLoadedKey(row)) return false;
    }
    return true;
  }

  document.getElementById('deleteRowBtn').addEventListener('click', sendDeleteRows);

  // --- JSON: open in native VS Code tab ---
  // The same index can point to another row by the time the editor saves.
  const jsonRowIds = new WeakMap();
  function openJsonInTab(jsonStr, rowIdx, col) {
    if (pkColumns.length && !pendingNewRows.has(String(rowIdx)) && !hasLoadedKey(rowIdx)) {
      vscode.postMessage({ type: 'editJsonInTab', json: jsonStr });
      return;
    }
    const row = pageRows[rowIdx];
    if (!jsonRowIds.has(row)) jsonRowIds.set(row, crypto.randomUUID());
    vscode.postMessage({ type: 'editJsonInTab', json: jsonStr, rowIdx, rowId: jsonRowIds.get(row), colName: col.name, colDataType: col.dataType });
  }

  // --- Export Popup ---
  function showExportPopup() {
    const info = document.getElementById('exportInfo');
    if (!IS_TABLE_MODE || IS_QUERY_MODE) {
      info.textContent = 'Exports ' + pageRows.length + ' rows from the current result.';
    } else if (queryInput) {
      const maxRows = IS_MYSQL || IS_MSSQL ? '100,000' : (${MAX_RESULT_ROWS}).toLocaleString('en-US');
      info.textContent = 'Exports up to ' + maxRows + ' rows from ' + (displayedQuery ? 'the last successful query.' : 'the table.');
    } else {
      info.textContent = 'Exports rows from the table.';
    }
    document.getElementById('exportPopup').classList.remove('hidden');
    document.getElementById('overlay').classList.remove('hidden');
  }
  function closeExportPopup() {
    document.getElementById('exportPopup').classList.add('hidden');
    document.getElementById('overlay').classList.add('hidden');
  }
  document.getElementById('refreshBtn').addEventListener('click', async () => {
    if (!await confirmNavigation()) return;
    if (IS_KAFKA) {
      if (HAS_TOPIC) vscode.postMessage({ type: 'refreshKafka' });
      return;
    }
    if (IS_TABLE_MODE) {
      if (queryInput && !queryInput.value.trim()) {
        queryInput.value = BROWSE_QUERY;
        updateQueryHighlight();
        runCustomQuery(BROWSE_QUERY);
      } else {
        reloadDisplayedRows();
      }
    } else {
      vscode.postMessage({ type: 'rerunLastQuery' });
    }
  });
  document.getElementById('exportBtn').addEventListener('click', showExportPopup);
  document.getElementById('visualizeBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'visualize', columns, rows: pageRows });
  });
  document.getElementById('mapBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'showOnMap', columns, rows: pageRows });
  });
  document.getElementById('exportClose').addEventListener('click', closeExportPopup);
  document.getElementById('exportConfirm').addEventListener('click', () => {
    const fmt = document.getElementById('exportFormat').value;
    if (IS_TABLE_MODE && !IS_QUERY_MODE) {
      vscode.postMessage({ type: 'exportAllData', format: fmt, orderBy: sortColumns, customQuery: displayedQuery });
    } else {
      vscode.postMessage({ type: 'exportAllData', format: fmt, columns, rows: pageRows });
    }
    closeExportPopup();
  });

  document.getElementById('overlay').addEventListener('click', closeExportPopup);

  // --- Pagination (server-side for table mode) ---
  async function goPage(delta) {
    const np = currentPage + delta;
    if (np < 0 || np >= totalPages) return;
    if (!await confirmNavigation()) return;
    if (IS_TABLE_MODE) {
      showLoading();
      vscode.postMessage({ type: 'changePage', page: np, pageSize, orderBy: sortColumns, customQuery: displayedQuery });
    }
  }
  document.getElementById('prevPage').addEventListener('click', () => goPage(-1));
  document.getElementById('nextPage').addEventListener('click', () => goPage(1));
  document.getElementById('footerPrev').addEventListener('click', () => goPage(-1));
  document.getElementById('footerNext').addEventListener('click', () => goPage(1));

  document.getElementById('pageSize').addEventListener('change', async (e) => {
    if (!await confirmNavigation()) {
      e.target.value = String(pageSize);
      return;
    }
    pageSize = Number(e.target.value);
    if (IS_TABLE_MODE) {
      showLoading();
      vscode.postMessage({ type: 'changePageSize', pageSize, orderBy: sortColumns, customQuery: displayedQuery });
    }
  });

  // Footer button delegates
  document.getElementById('footerRefreshBtn').addEventListener('click', () => document.getElementById('refreshBtn').click());
  document.getElementById('footerExportBtn').addEventListener('click', () => document.getElementById('exportBtn').click());
  document.getElementById('footerAddRowBtn').addEventListener('click', () => document.getElementById('addRowBtn').click());
  document.getElementById('footerDeleteRowBtn').addEventListener('click', () => document.getElementById('deleteRowBtn').click());
  document.getElementById('footerSaveBtn').addEventListener('click', () => document.getElementById('saveBtn').click());
  document.getElementById('footerDiscardBtn').addEventListener('click', () => document.getElementById('discardBtn').click());

  function showLoading() {
    _phraseIdx = 0;
    var el = document.getElementById('loadingPhrase');
    if (el && _loadingPhrases.length > 0) el.textContent = _loadingPhrases[0];
    document.getElementById('loadingOverlay').classList.remove('hidden');
    if (_loadingPhrases.length > 1 && !_phraseInterval) {
      _phraseInterval = setInterval(function() {
        var pe = document.getElementById('loadingPhrase');
        if (!pe) return;
        pe.style.opacity = '0';
        setTimeout(function() {
          _phraseIdx = (_phraseIdx + 1) % _loadingPhrases.length;
          pe.textContent = _loadingPhrases[_phraseIdx];
          pe.style.opacity = '1';
        }, 300);
      }, 5000);
    }
  }
  function hideLoading() {
    document.getElementById('loadingOverlay').classList.add('hidden');
    if (_phraseInterval) { clearInterval(_phraseInterval); _phraseInterval = null; }
  }

  // Query bar — run custom query
  var queryInput = document.getElementById('queryInput');
  // Editor results have already run. SQL prefilled by MCP is still a draft.
  let displayedQuery = IS_QUERY_MODE && queryInput ? queryInput.value.trim().replace(/;+$/, '').trimEnd() : undefined;
  if (displayedQuery) sortColumns = parseOrderByFromQuery(displayedQuery);
  var queryRunBtn = document.getElementById('queryRun');
  if (queryInput) {
    queryInput.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); requestQuery(); }
    });
    queryInput.addEventListener('input', updateQueryHighlight);
    queryInput.addEventListener('scroll', function() {
      var highlight = document.getElementById('queryHighlight');
      if (highlight) {
        highlight.scrollLeft = queryInput.scrollLeft;
        highlight.scrollTop = queryInput.scrollTop;
      }
    });
    async function requestQuery() {
      if (await confirmNavigation()) runCustomQuery(queryInput.value.trim());
    }
    queryRunBtn.addEventListener('click', requestQuery);
    window.ViewstorSql.loadOnFocus([queryInput], ${safeJsonForScript(uris?.editorUri || '')}, (editor, [initial]) => {
      sqlEditor = editor.attach(queryInput, ${safeJsonForScript(opts?.databaseType || '')}, vscode, requestQuery, initial);
    });
    updateQueryHighlight();
  }
  function reloadDisplayedRows() {
    runCustomQuery(displayedQuery || BROWSE_QUERY);
  }

  function runCustomQuery(q) {
    if (!q) return;
    showLoading();
    if (q === BROWSE_QUERY) {
      vscode.postMessage({ type: 'changePage', page: displayedQuery ? 0 : currentPage,
        pageSize, orderBy: displayedQuery ? [] : sortColumns });
    } else {
      vscode.postMessage({ type: 'runCustomQuery', query: q, pageSize });
    }
  }

  document.getElementById('cancelQuery').addEventListener('click', () => {
    if (pendingSave) return;
    vscode.postMessage({ type: 'cancelQuery' });
    hideLoading();
  });

  document.getElementById('refreshCount').addEventListener('click', () => {
    if (IS_TABLE_MODE) {
      document.getElementById('refreshCount').disabled = true;
      vscode.postMessage({ type: 'refreshCount' });
    }
  });

  // Handle messages from extension
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'updateRowCount' && !displayedQuery) {
      const btn = document.getElementById('refreshCount');
      btn.disabled = false;
      document.getElementById('footerRowCount').textContent = msg.count + ' row' + (msg.count !== 1 ? 's' : '');
    }
    if (msg.type === 'hideLoading') { hideLoading(); }
    if (msg.type === 'insertedRows') {
      // Store inserted rows — will be checked after rerun to highlight out-of-query rows
      _lastInsertedRows = msg.rows;
    }
    if (msg.type === 'saveResult' && pendingSave && msg.id === pendingSave) {
      pendingSave = undefined;
      setSaving(false);
      if (msg.result === 'preview') resetEdits();
      else if (msg.result?.insertedRows) {
        resetEdits(msg.result);
        _lastInsertedRows = msg.result.insertedRows;
        reloadDisplayedRows();
      } else if (msg.result?.savedIndexes?.length) resetEdits(msg.result);
    }
    if (msg.type === 'rerunQuery') reloadDisplayedRows();
    if (msg.type === 'applyJsonEdit') {
      if (pendingSave || !originalRows[msg.rowIdx] || !msg.rowId || jsonRowIds.get(pageRows[msg.rowIdx]) !== msg.rowId) {
        vscode.postMessage({ type: 'staleJsonEdit' });
        return;
      }
      var colIdx = columns.findIndex(function(c) { return c.name === msg.colName; });
      if (colIdx >= 0) {
        var col = columns[colIdx];
        var td = document.querySelector('td[data-row="' + msg.rowIdx + '"][data-col="' + colIdx + '"]');
        if (td) finishEdit(td, col, msg.rowIdx, msg.newValue);
      }
    }
    if (msg.type === 'updateData') {
      if (pendingSave) {
        pendingSave = undefined;
        setSaving(false);
      }
      displayedQuery = msg.customQuery;
      sortColumns = displayedQuery ? parseOrderByFromQuery(displayedQuery) : msg.orderBy || [];
      if (IS_MYSQL) {
        IS_READONLY = ${!!opts?.readonly} || Boolean(displayedQuery);
        updateRowActions();
      }
      columns = msg.columns;
      pageRows = msg.rows;
      TOTAL_ROW_COUNT = msg.rowCount;
      singlePage = Boolean(msg.singlePage);
      wasTruncated = Boolean(msg.truncated);
      if (msg.currentPage !== undefined) currentPage = msg.currentPage;
      if (msg.totalPages !== undefined) totalPages = msg.totalPages;
      if (msg.isEstimatedCount !== undefined) IS_ESTIMATED_COUNT = msg.isEstimatedCount;
      pendingEdits.clear();
      pendingNewRows.clear();
      undoStack.length = 0;

      // Check if recently inserted rows are in the refreshed data
      _outOfQueryRows = [];
      _outOfQueryPkSet = new Set();
      if (_lastInsertedRows.length > 0 && pkColumns.length > 0) {
        var existingPks = new Set();
        pageRows.forEach(function(pRow) {
          existingPks.add(pkColumns.map(function(pk) { return String(pRow[pk]); }).join('\\0'));
        });
        _lastInsertedRows.forEach(function(iRow) {
          var key = pkColumns.map(function(pk) { return String(iRow[pk]); }).join('\\0');
          if (!existingPks.has(key)) {
            _outOfQueryRows.push(iRow);
            _outOfQueryPkSet.add(key);
          }
        });
        // Append out-of-query rows to display
        _outOfQueryRows.forEach(function(r) { pageRows.push(r); });
        _lastInsertedRows = [];
      }

      originalRows = JSON.parse(JSON.stringify(pageRows));
      document.getElementById('statsInfo').textContent = msg.executionTimeMs + 'ms';
      renderHeader();
      renderPage();
      updateSaveButtons();
      hideLoading();
    }
  });

  // --- Search ---
  let searchTerm = '';
  let searchHits = [];
  let searchIdx = -1;
  const searchInput = document.getElementById('searchInput');
  const searchCount = document.getElementById('searchCount');

  searchInput.addEventListener('input', () => {
    searchTerm = searchInput.value.toLowerCase();
    highlightSearch();
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && searchHits.length > 0) {
      e.preventDefault();
      searchIdx = (searchIdx + 1) % searchHits.length;
      focusSearchHit();
    }
  });

  function highlightSearch() {
    document.querySelectorAll('td.search-hit, td.search-focus').forEach(td => {
      td.classList.remove('search-hit');
      td.classList.remove('search-focus');
    });
    searchHits = [];
    searchIdx = -1;
    if (!searchTerm) { searchCount.textContent = ''; return; }
    document.querySelectorAll('#dataBody td[data-row]').forEach(td => {
      const ri = Number(td.dataset.row);
      const ci = Number(td.dataset.col);
      const val = pageRows[ri][columns[ci].name];
      const str = val === null || val === undefined ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
      if (str.toLowerCase().includes(searchTerm)) {
        td.classList.add('search-hit');
        searchHits.push(td);
      }
    });
    searchCount.textContent = searchHits.length > 0 ? searchHits.length + ' found' : 'no match';
  }

  function focusSearchHit() {
    document.querySelectorAll('td.search-focus').forEach(td => td.classList.remove('search-focus'));
    if (searchIdx >= 0 && searchIdx < searchHits.length) {
      const td = searchHits[searchIdx];
      td.classList.add('search-focus');
      td.scrollIntoView({ block: 'center', inline: 'center' });
      searchCount.textContent = (searchIdx + 1) + ' / ' + searchHits.length;
    }
  }

  renderHeader();
  renderPage();
  if (!IS_READONLY) updateSaveButtons();
})();
</script>
</body>
</html>`;
}
