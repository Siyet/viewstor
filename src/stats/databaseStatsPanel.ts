import * as vscode from 'vscode';
import * as path from 'path';
import type { DatabaseStatistics, TopTableEntry } from '../types/schema';
import { wrapError } from '../utils/errors';

/**
 * Manages a single Database Statistics webview panel per host/connection/database
 * tuple. Also responds to `refresh` messages from the webview so the caller
 * controls the refresh semantics (settings-aware, respects hidden schemas).
 */
export interface DatabaseStatsSnapshot {
  stats: DatabaseStatistics;
  isCurrent(): boolean;
  openTable(row: TopTableEntry): Promise<void>;
}

export interface DatabaseStatsShowOptions {
  connectionId: string;
  connectionName: string;
  databaseName?: string;
  initial: DatabaseStatsSnapshot;
  onRefresh: () => Promise<DatabaseStatsSnapshot | { error: string }>;
  autoRefreshSeconds: number;
}

interface PanelEntry {
  panel: vscode.WebviewPanel;
  options: DatabaseStatsShowOptions;
  timer?: NodeJS.Timeout;
  ready: boolean;
  refreshing: boolean;
  latest: DatabaseStatsSnapshot | { error: string };
  updatedAt: string;
}

export class DatabaseStatsPanelManager {
  private panels = new Map<string, PanelEntry>();

  constructor(private readonly context: vscode.ExtensionContext) {}

  reveal(connectionId: string, databaseName?: string): boolean {
    const entry = this.panels.get(this.keyFor(connectionId, databaseName));
    if (!entry) return false;
    entry.panel.reveal(vscode.ViewColumn.Active);
    this.postLatest(entry);
    void this.handleRefresh(this.keyFor(connectionId, databaseName), entry);
    return true;
  }

  show(options: DatabaseStatsShowOptions): void {
    const key = this.keyFor(options.connectionId, options.databaseName);
    const existing = this.panels.get(key);
    if (existing) {
      existing.options = options;
      existing.latest = options.initial;
      existing.updatedAt = new Date().toISOString();
      existing.panel.reveal(vscode.ViewColumn.Active);
      this.postLatest(existing);
      this.scheduleAutoRefresh(existing);
      return;
    }

    const title = options.databaseName
      ? `${options.connectionName} / ${options.databaseName} — Stats`
      : `${options.connectionName} — Stats`;

    const panel = vscode.window.createWebviewPanel(
      'viewstor.databaseStats',
      title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(this.context.extensionPath, 'dist'))],
      },
    );
    panel.iconPath = new vscode.ThemeIcon('graph');

    const distRoot = vscode.Uri.file(path.join(this.context.extensionPath, 'dist'));
    const tokensUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'tokens.css'));
    const codiconUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'codicon.css'));
    const styleUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'database-stats-panel.css'));
    const shellUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'webview-shell.js'));
    const elementsUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'vscode-elements.js'));
    const formatUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'database-stats-format.js'));
    const scriptUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'database-stats-panel.js'));

    const entry: PanelEntry = {
      panel,
      options,
      ready: false,
      refreshing: false,
      latest: options.initial,
      updatedAt: new Date().toISOString(),
    };
    this.panels.set(key, entry);

    const subscription = panel.webview.onDidReceiveMessage(async message => {
      if (message?.type === 'ready') {
        entry.ready = true;
        this.postLatest(entry);
      } else if (message?.type === 'refresh') {
        await this.handleRefresh(key, entry);
      } else if (message?.type === 'openTable' && !('error' in entry.latest)) {
        const row = entry.latest.stats.topTables.find(table => table.name === message.name && table.schema === message.schema);
        if (row) await entry.latest.openTable(row);
      }
    });

    panel.onDidDispose(() => {
      subscription.dispose();
      if (entry.timer) clearInterval(entry.timer);
      this.panels.delete(key);
    });

    panel.webview.html = this.buildHtml(panel.webview, {
      tokensUri, codiconUri, styleUri, shellUri, elementsUri, formatUri, scriptUri,
      title,
    });
    this.scheduleAutoRefresh(entry);
  }

  private keyFor(connectionId: string, database?: string): string {
    return JSON.stringify([connectionId, database ?? null]);
  }

  private postLatest(entry: PanelEntry): void {
    if (!entry.ready) return;
    if (!('error' in entry.latest) && !entry.latest.isCurrent()) {
      entry.latest = { error: 'Connection or visibility settings changed. Refresh statistics.' };
    }
    const message = 'error' in entry.latest
      ? { type: 'error', message: entry.latest.error }
      : { type: 'setStats', stats: entry.latest.stats, timestamp: entry.updatedAt };
    void entry.panel.webview.postMessage(message);
  }

  private async handleRefresh(key: string, entry: PanelEntry): Promise<void> {
    if (entry.refreshing) return;
    entry.refreshing = true;
    const options = entry.options;
    try {
      const result = await options.onRefresh();
      if (this.panels.get(key) !== entry || entry.options !== options) return;
      entry.latest = result;
      if (!('error' in result)) entry.updatedAt = new Date().toISOString();
      this.postLatest(entry);
    } catch (err) {
      if (this.panels.get(key) !== entry || entry.options !== options) return;
      entry.latest = { error: wrapError(err) };
      this.postLatest(entry);
    } finally {
      entry.refreshing = false;
    }
  }

  private scheduleAutoRefresh(entry: PanelEntry): void {
    if (entry.timer) clearInterval(entry.timer);
    entry.timer = undefined;
    const seconds = entry.options.autoRefreshSeconds;
    if (seconds <= 0) return;
    const key = this.keyFor(entry.options.connectionId, entry.options.databaseName);
    entry.timer = setInterval(() => {
      if (entry.ready && entry.panel.visible) void this.handleRefresh(key, entry);
    }, seconds * 1000);
  }

  private buildHtml(
    webview: vscode.Webview,
    uris: {
      tokensUri: vscode.Uri;
      codiconUri: vscode.Uri;
      styleUri: vscode.Uri;
      shellUri: vscode.Uri;
      elementsUri: vscode.Uri;
      formatUri: vscode.Uri;
      scriptUri: vscode.Uri;
      title: string;
    },
  ): string {
    const cspSource = webview.cspSource;
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; font-src ${cspSource}; script-src ${cspSource};">
  <link rel="stylesheet" href="${uris.codiconUri}">
  <link rel="stylesheet" href="${uris.tokensUri}">
  <link rel="stylesheet" href="${uris.styleUri}">
  <title>${esc(uris.title)}</title>
  <script src="${uris.shellUri}"></script>
  <script type="module" src="${uris.elementsUri}"></script>
</head>
<body>
  <div class="stats-container">
    <header class="stats-header">
      <h2 id="statsTitle">${esc(uris.title)}</h2>
      <div class="stats-header-meta">
        <span id="statsTimestamp" class="dimmed" aria-live="polite">Loading statistics…</span>
        <vscode-button id="btnRefresh" secondary title="Refresh statistics">
          <vscode-icon slot="content-before" name="refresh"></vscode-icon>
          Refresh
        </vscode-button>
      </div>
    </header>

    <div id="errorBanner" class="error-banner" role="alert" hidden></div>

    <section class="stats-section">
      <h3>Overview</h3>
      <div id="overviewTiles" class="tiles"></div>
    </section>

    <section class="stats-section">
      <h3>Top tables</h3>
      <div id="sizeRankingNotice" class="dimmed" hidden>Size ranking unavailable. Tables listed by name.</div>
      <div class="stats-table-scroll" role="region" aria-label="Top tables" tabindex="0">
      <table id="topTables" class="stats-table">
        <thead>
          <tr>
            <th data-sort="name"><button type="button" class="stats-sort">Name</button></th>
            <th data-sort="rows" class="num"><button type="button" class="stats-sort">Rows (est.)</button></th>
            <th data-sort="size" class="num"><button type="button" class="stats-sort">Size</button></th>
            <th data-sort="indexes" class="num"><button type="button" class="stats-sort">Indexes</button></th>
            <th data-sort="dead" class="num"><button type="button" class="stats-sort">Dead %</button></th>
            <th>Last vacuum</th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
      </div>
      <div id="topTablesEmpty" class="empty-state" hidden>No tables reported.</div>
    </section>

    <section class="stats-section">
      <h3>Connection-level metrics</h3>
      <ul id="connectionLevel" class="metrics-list"></ul>
    </section>
  </div>
  <script src="${uris.formatUri}"></script>
  <script src="${uris.scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    for (const entry of this.panels.values()) {
      if (entry.timer) clearInterval(entry.timer);
      entry.panel.dispose();
    }
    this.panels.clear();
  }
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
