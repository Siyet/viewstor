import { isAdapterInstalled } from '../adapters/adapterManager';
import { isAdapterType, adapters } from '../adapters/adapterRegistry';
import { installAdapterWithProgress } from '../commands/adapterCommands';
import * as vscode from 'vscode';
import * as path from 'path';
import { ConnectionConfig, DatabaseType, DEFAULT_PORTS, isKafkaSaslMechanism } from '../types/connection';
import { parseAgentAccess } from '../mcp/agentAccess';
import { ConnectionManager } from '../connections/connectionManager';
import { parseAgentWriteApproval } from '../mcp/queryRisk';
import { createDriver } from '../drivers';

export interface ConnectionFormDefaults {
  folderId?: string;
  readonly?: boolean;
}

// Driver messages can contain credentials or a connection URI. Send only known diagnostics to the form.
function connectionFailure(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const errors = [error, cause, ...(error instanceof AggregateError ? error.errors : [])]
    .filter((err): err is Error => err instanceof Error);
  // Prefer structured codes over words in the error text, which can include database names.
  const codes = errors.map(err => 'code' in err && typeof err.code === 'string' ? err.code : '');
  for (const text of [...codes, ...errors.map(err => err.message)]) {
    if (/\bECONNREFUSED\b/.test(text)) return vscode.l10n.t('Connection refused. Check the host and port.');
    if (/\b(?:ENOTFOUND|EAI_AGAIN)\b/.test(text)) return vscode.l10n.t('Host not found. Check the host name.');
    if (/\b(?:ETIMEDOUT|ETIMEOUT|timed out|timeout)\b/i.test(text)) return vscode.l10n.t('Connection timed out. Check the network and port.');
    if (/\b(?:28P01|28000|ELOGIN|ER_ACCESS_DENIED_ERROR|WRONGPASS|NOAUTH|authentication (?:methods )?failed|SASL: .*client password must be)\b/i.test(text)) {
      return vscode.l10n.t('Authentication failed. Check your credentials.');
    }
    if (/\b(?:3D000|ER_BAD_DB_ERROR)\b/.test(text)) return vscode.l10n.t('Database not found. Check the database name.');
    if (/\b(?:TLS|SSL|certificate)\b/i.test(text)) return vscode.l10n.t('Check the TLS settings and certificate.');
    if (/SQLITE_CANTOPEN|cannot open database/i.test(text)) return vscode.l10n.t('Check the database file path and permissions.');
    if (text.startsWith('Missing database adapter:')) return vscode.l10n.t('Install the database adapter first.');
  }
  return vscode.l10n.t('The connection test failed. Check the driver settings.');
}

export class ConnectionFormPanel {
  private panel: vscode.WebviewPanel | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connectionManager: ConnectionManager,
  ) {}

  open(config?: ConnectionConfig, defaults?: ConnectionFormDefaults) {
    const folderDefaults = defaults || {};

    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      this.panel.webview.postMessage({ type: 'setConfig', config: config || null, defaults: folderDefaults });
      return;
    }

    const title = config ? `Edit: ${config.name}` : 'New Connection';

    this.panel = vscode.window.createWebviewPanel(
      'viewstor.connectionForm',
      title,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.file(path.join(this.context.extensionPath, 'dist')),
        ],
      },
    );

    this.panel.iconPath = new vscode.ThemeIcon('database');

    const distRoot = vscode.Uri.file(path.join(this.context.extensionPath, 'dist'));
    const tokensUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'tokens.css'));
    const codiconUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'codicon.css'));
    const styleUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'connection-form.css'));
    const shellUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'webview-shell.js'));
    const elementsUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'vscode-elements.js'));
    const colorPickerUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'color-picker.js'));
    const scriptUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'connection-form.js'));

    this.panel.webview.html = this.buildHtml(
      { tokensUri, codiconUri, styleUri, shellUri, elementsUri, colorPickerUri, scriptUri },
      config,
      folderDefaults,
    );

    this.panel.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.type) {
          case 'adapterStatus':
          case 'installAdapter': {
            const type = message.databaseType;
            if (isAdapterType(type) && message.type === 'installAdapter' && !isAdapterInstalled(type)) {
              await installAdapterWithProgress(type);
            }
            this.panel?.webview.postMessage({
              type: 'adapterStatus', databaseType: type,
              missing: isAdapterType(type) && !isAdapterInstalled(type) ? adapters[type].packageName : undefined,
            });
            break;
          }
          case 'save':
            await this.handleSave(message.config);
            break;
          case 'testConnection':
            await this.handleTest(message.config, message.testId);
            break;
          case 'fetchDatabases':
            await this.handleFetchDatabases(message.config);
            break;
          case 'cancel':
            this.panel?.dispose();
            break;
        }
      },
      undefined,
      this.context.subscriptions,
    );

    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
  }

  private async handleSave(data: Record<string, string>) {
    const config = this.parseFormData(data);
    const existing = this.connectionManager.get(config.id);

    if (existing) {
      config.agentCreated = existing.config.agentCreated;
      await this.connectionManager.update(config);
      vscode.window.showInformationMessage(vscode.l10n.t('Connection "{0}" updated.', config.name));
    } else {
      await this.connectionManager.add(config);
      vscode.window.showInformationMessage(vscode.l10n.t('Connection "{0}" added.', config.name));
    }

    this.panel?.dispose();
  }

  private async handleTest(data: Record<string, string>, testId: number) {
    const config = this.parseFormData(data);
    const panel = this.panel;

    let success = false;
    let message: string;
    try {
      success = await this.connectionManager.testConnection(config);
      message = success ? vscode.l10n.t('Connection successful!') : vscode.l10n.t('The server did not pass the connection check.');
    } catch (err) {
      message = connectionFailure(err);
    }
    if (panel !== this.panel) return;
    panel?.webview.postMessage({ type: 'testResult', testId, status: success ? 'success' : 'failure', message });
  }

  private async handleFetchDatabases(data: Record<string, string>) {
    const config = this.parseFormData(data);
    // Use default system DB for listing databases
    if (config.type === 'postgresql' && !config.database) {
      config.database = 'postgres';
    } else if (config.type === 'mssql' && !config.database) {
      config.database = 'master';
    }
    try {
      const driver = createDriver(config.type);
      await driver.connect(config);
      let databases: string[] = [];
      if (config.type === 'postgresql') {
        const res = await driver.execute('SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname');
        databases = res.rows.map((r: Record<string, unknown>) => String(r.datname));
      } else if (config.type === 'clickhouse') {
        const res = await driver.execute('SHOW DATABASES');
        databases = res.rows.map((r: Record<string, unknown>) => String(r.name || Object.values(r)[0]));
      } else if (config.type === 'mongodb') {
        const res = await driver.execute('db._admin.listDatabases()');
        databases = res.rows.map(row => String(row.name));
      } else if (config.type === 'mysql') {
        const res = await driver.execute('SHOW DATABASES');
        databases = res.rows.map(row => String(row.Database));
      } else if (config.type === 'mssql') {
        const res = await driver.execute('SELECT name FROM sys.databases WHERE database_id > 4 AND state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name');
        databases = res.rows.map((r: Record<string, unknown>) => String(r.name));
      }
      await driver.disconnect();
      this.panel?.webview.postMessage({ type: 'databaseList', databases });
    } catch {
      this.panel?.webview.postMessage({ type: 'databaseList', databases: [] });
    }
  }

  private parseFormData(data: Record<string, string>): ConnectionConfig {
    const kafka = data.type === 'kafka';
    const mechanism = isKafkaSaslMechanism(data.saslMechanism) ? data.saslMechanism : 'plain';
    return {
      id: data.id || generateId(),
      name: data.name,
      type: data.type as DatabaseType,
      host: data.host || 'localhost',
      port: Number(data.port || DEFAULT_PORTS[data.type as DatabaseType]),
      username: data.username || undefined,
      password: data.password || undefined,
      database: kafka ? undefined : data.database || undefined,
      databases: !kafka && data.databases ? data.databases.split(',').map((s: string) => s.trim()).filter(Boolean) : undefined,
      options: data.type === 'mongodb' ? { authSource: data.mongoAuthDb || 'admin', replicaSet: data.mongoReplicaSet }
        : data.type === 'neo4j' ? { protocol: data.neoProtocol, authType: data.neoAuth }
        : data.type === 'mysql' ? { charset: data.mysqlCharset || 'utf8mb4', serverPublicKey: data.mysqlPublicKey } : kafka ? { saslMechanism: mechanism } : undefined,
      ssl: data.ssl === 'true',
      color: data.color || undefined,
      readonly: data.readonly === 'true' ? true : undefined,
      folderId: data.folderId || undefined,
      scope: (data.scope as 'user' | 'project') || 'user',
      safeMode: data.safeMode ? (data.safeMode as 'off' | 'warn' | 'block') : undefined,
      agentAccess: data.agentAccess ? parseAgentAccess(data.agentAccess) : undefined,
      agentWriteApproval: data.scope === 'project' ? undefined : parseAgentWriteApproval(data.agentWriteApproval),
      agentAnonymization: data.agentAnonymization ? (data.agentAnonymization as 'off' | 'heuristic' | 'strict') : undefined,
      agentAnonymizationStrategy: data.agentAnonymizationStrategy ? (data.agentAnonymizationStrategy as 'hash' | 'shape' | 'null' | 'redacted') : undefined,
      proxy: !kafka && data.proxyType && data.proxyType !== 'none' ? {
        type: data.proxyType as 'ssh' | 'socks5' | 'http',
        sshHost: data.sshHost || undefined,
        sshPort: parseInt(data.sshPort, 10) || 22,
        sshUsername: data.sshUsername || undefined,
        sshPassword: data.sshPassword || undefined,
        sshPrivateKey: data.sshPrivateKey || undefined,
        sshPassphrase: data.sshPassphrase || undefined,
        sshHops: data.sshHop2Enabled === 'true' && data.sshHop2Host ? [{
          host: data.sshHop2Host,
          port: parseInt(data.sshHop2Port, 10) || 22,
          username: data.sshHop2Username || undefined,
          password: data.sshHop2Password || undefined,
          privateKey: data.sshHop2PrivateKey || undefined,
          passphrase: data.sshHop2Passphrase || undefined,
        }] : undefined,
        proxyHost: data.proxyHost || undefined,
        proxyPort: parseInt(data.proxyPort, 10) || 1080,
        proxyUsername: data.proxyUsername || undefined,
        proxyPassword: data.proxyPassword || undefined,
      } : undefined,
      hiddenSchemas: !kafka && data.hiddenSchemas ? (() => {
        const schemas = data.hiddenSchemas.split(',').map((s: string) => s.trim()).filter(Boolean);
        if (schemas.length === 0) return undefined;
        const db = data.database || 'default';
        return { [db]: schemas };
      })() : undefined,
    };
  }

  private buildHtml(
    uris: {
      tokensUri: vscode.Uri;
      codiconUri: vscode.Uri;
      styleUri: vscode.Uri;
      shellUri: vscode.Uri;
      elementsUri: vscode.Uri;
      colorPickerUri: vscode.Uri;
      scriptUri: vscode.Uri;
    },
    config?: ConnectionConfig,
    defaults?: ConnectionFormDefaults,
  ): string {
    const c = config;
    const isEdit = !!c;
    const readonlyChecked = c ? !!c.readonly : !!defaults?.readonly;
    const folderId = c?.folderId || defaults?.folderId || '';
    const cspSource = (this.panel?.webview as vscode.Webview).cspSource;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource} 'unsafe-inline'; font-src ${cspSource}; script-src ${cspSource};">
  <link id="vscode-codicon-stylesheet" rel="stylesheet" href="${uris.codiconUri}">
  <link rel="stylesheet" href="${uris.tokensUri}">
  <link rel="stylesheet" href="${uris.styleUri}">
  <script src="${uris.shellUri}"></script>
  <script type="module" src="${uris.elementsUri}"></script>
</head>
<body>
  <div class="form-container">
    <h2>${isEdit ? 'Edit Connection' : 'New Connection'}</h2>

    <input type="hidden" id="connId" value="${esc(c?.id)}">
    <input type="hidden" id="folderId" value="${esc(folderId)}">

    <div class="form-group">
      <label for="connName">Connection Name</label>
      <vscode-textfield id="connName" placeholder="My Database" value="${esc(c?.name)}"></vscode-textfield>
    </div>

    <div class="form-group">
      <label for="dbType">Database Type</label>
      <vscode-single-select id="dbType"${isEdit ? ' disabled' : ''}>
        <vscode-option value="postgresql"${c?.type === 'postgresql' ? ' selected' : ''}>PostgreSQL</vscode-option>
        <vscode-option value="redis"${c?.type === 'redis' ? ' selected' : ''}>Redis</vscode-option>
        <vscode-option value="clickhouse"${c?.type === 'clickhouse' ? ' selected' : ''}>ClickHouse</vscode-option>
        <vscode-option value="sqlite"${c?.type === 'sqlite' ? ' selected' : ''}>SQLite</vscode-option>
        <vscode-option value="kafka"${c?.type === 'kafka' ? ' selected' : ''}>Apache Kafka</vscode-option>
        <vscode-option value="qdrant"${c?.type === 'qdrant' ? ' selected' : ''}>Qdrant</vscode-option>
        <vscode-option value="mongodb"${c?.type === 'mongodb' ? ' selected' : ''}>MongoDB</vscode-option>
        <vscode-option value="neo4j"${c?.type === 'neo4j' ? ' selected' : ''}>Neo4j</vscode-option>
        <vscode-option value="mysql"${c?.type === 'mysql' ? ' selected' : ''}>MySQL / MariaDB</vscode-option>
        <vscode-option value="mssql"${c?.type === 'mssql' ? ' selected' : ''}>SQL Server</vscode-option>
      </vscode-single-select>
    </div>

    <div id="adapterStep" hidden>
      <vscode-button id="downloadAdapter">Download adapter</vscode-button>
    </div>
    <div id="connectionSettings">
    <div class="form-row" id="hostPortRow">
      <div class="form-group flex-grow">
        <label for="host">Host</label>
        <vscode-textfield id="host" placeholder="localhost" value="${esc(c?.host || 'localhost')}"></vscode-textfield>
      </div>
      <div class="form-group port-field">
        <label for="port">Port</label>
        <vscode-textfield id="port" type="number" data-error="${esc(vscode.l10n.t('Port must be an integer from 1 to 65535.'))}" value="${c?.port || DEFAULT_PORTS[c?.type || 'postgresql']}"></vscode-textfield>
      </div>
    </div>

    <div id="kafkaHint" class="form-group hidden">
      <div class="field-hint">
        For multi-broker clusters, enter a comma-separated bootstrap list in the Host field
        (e.g. <code>broker1:9092, broker2:9092</code>).
      </div>
    </div>

    <div id="authFields">
      <div class="form-group">
        <label for="username">Username</label>
        <vscode-textfield id="username" value="${esc(c?.username)}"></vscode-textfield>
      </div>

      <div class="form-group">
        <label for="password">Password</label>
        <vscode-textfield id="password" type="password" value="${esc(c?.password)}"></vscode-textfield>
      </div>

      <div id="kafkaSaslGroup" class="form-group hidden">
        <label for="saslMechanism">Kafka SASL mechanism</label>
        <vscode-single-select id="saslMechanism">
          <vscode-option value="plain"${!c?.options?.saslMechanism || c.options.saslMechanism === 'plain' ? ' selected' : ''}>PLAIN</vscode-option>
          <vscode-option value="scram-sha-256"${c?.options?.saslMechanism === 'scram-sha-256' ? ' selected' : ''}>SCRAM-SHA-256</vscode-option>
          <vscode-option value="scram-sha-512"${c?.options?.saslMechanism === 'scram-sha-512' ? ' selected' : ''}>SCRAM-SHA-512</vscode-option>
        </vscode-single-select>
        <div class="field-hint">Leave Username and Password empty for a broker without SASL.</div>
      </div>
    </div>

    <div id="dbFields" class="form-group" style="position:relative;">
      <label for="dbInput">Databases</label>
      <div class="chips-container" id="chipsContainer">
        <input type="text" id="dbInput" class="chips-input" placeholder="Type database name..." autocomplete="off" />
      </div>
      <div id="dbDropdown" class="db-dropdown hidden"></div>
      <input type="hidden" id="database" value="${esc(c?.database)}" />
      <input type="hidden" id="databases" value="${esc(c?.databases?.join(','))}" />
    </div>

    <div id="qdrantApiKeyField" class="form-group hidden">
      <label for="qdrantApiKey">API Key</label>
      <vscode-textfield id="qdrantApiKey" type="password" placeholder="Optional" value="${c?.type === 'qdrant' ? esc(c?.password) : ''}"></vscode-textfield>
    </div>

    <div id="mongoAuthDbField" class="form-group hidden">
      <label for="mongoReplicaSet">Replica Set</label>
      <vscode-textfield id="mongoReplicaSet" placeholder="Optional" value="${esc(c?.options?.replicaSet || '')}"></vscode-textfield>
      <label for="mongoAuthDb">Authentication Database</label>
      <vscode-textfield id="mongoAuthDb" placeholder="admin" value="${esc(c?.type === 'mongodb' && c?.options?.authSource ? c.options.authSource : 'admin')}"></vscode-textfield>
      <div class="field-hint">
        Database used to authenticate credentials (default: <code>admin</code>).
      </div>
    </div>

    <div id="neoSettings" class="form-group hidden">
      <label for="neoProtocol">Protocol</label>
      <vscode-single-select id="neoProtocol">
        <vscode-option value="bolt">Bolt</vscode-option>
        <vscode-option value="neo4j"${c?.options?.protocol === 'neo4j' ? ' selected' : ''}>Neo4j (routing)</vscode-option>
      </vscode-single-select>
      <label for="neoAuth">Authentication</label>
      <vscode-single-select id="neoAuth">
        <vscode-option value="basic">Basic</vscode-option>
        <vscode-option value="bearer"${c?.options?.authType === 'bearer' ? ' selected' : ''}>Bearer token in Password</vscode-option>
        <vscode-option value="kerberos"${c?.options?.authType === 'kerberos' ? ' selected' : ''}>Kerberos ticket in Password</vscode-option>
    </div>

    <div id="mysqlSettings" class="form-group hidden">
      <label for="mysqlPublicKey">Server public key (optional PEM)</label>
      <vscode-textarea id="mysqlPublicKey" rows="3" value="${esc(c?.options?.serverPublicKey || '')}"></vscode-textarea>
      <label for="mysqlCharset">Character set</label>
      <vscode-single-select id="mysqlCharset">
        <vscode-option value="utf8mb4">utf8mb4</vscode-option>
        <vscode-option value="latin1"${c?.options?.charset === 'latin1' ? ' selected' : ''}>latin1</vscode-option>
      </vscode-single-select>
    </div>

    <div id="redisDbField" class="form-group hidden">
      <label for="redisDb">Database Number (0-15)</label>
      <vscode-textfield id="redisDb" type="number" min="0" max="15" value="${c?.type === 'redis' && c?.database ? esc(c.database) : '0'}"></vscode-textfield>
    </div>

    <div id="sqliteFileField" class="form-group hidden">
      <label for="sqliteFile">Database File</label>
      <vscode-textfield id="sqliteFile" placeholder="/path/to/database.sqlite" value="${c?.type === 'sqlite' ? esc(c?.database) : ''}"></vscode-textfield>
      <div class="field-hint">
        Path to an existing .sqlite/.db file, or a new file to create. Use <code>:memory:</code> for in-memory database.
      </div>
    </div>

    <div class="form-group checkbox-group" id="sslGroup">
      <vscode-checkbox id="ssl"${c?.ssl ? ' checked' : ''}>Use SSL</vscode-checkbox>
    </div>

    <div class="form-group" id="proxyGroup">
      <label for="proxyType">Proxy / Tunnel</label>
      <vscode-single-select id="proxyType">
        <vscode-option value="none"${(!c?.proxy || c?.proxy?.type === 'none') ? ' selected' : ''}>None</vscode-option>
        <vscode-option value="ssh"${c?.proxy?.type === 'ssh' ? ' selected' : ''}>SSH Tunnel</vscode-option>
        <vscode-option value="socks5"${c?.proxy?.type === 'socks5' ? ' selected' : ''}>SOCKS5 Proxy</vscode-option>
        <vscode-option value="http"${c?.proxy?.type === 'http' ? ' selected' : ''}>HTTP Proxy</vscode-option>
      </vscode-single-select>
    </div>

    <div id="sshFields" class="hidden">
      <div class="form-row">
        <div class="form-group flex-grow">
          <label for="sshHost">SSH Host</label>
          <vscode-textfield id="sshHost" placeholder="bastion.example.com" value="${esc(c?.proxy?.sshHost)}"></vscode-textfield>
        </div>
        <div class="form-group port-field">
          <label for="sshPort">SSH Port</label>
          <vscode-textfield id="sshPort" type="number" value="${c?.proxy?.sshPort || 22}"></vscode-textfield>
        </div>
      </div>
      <div class="form-group">
        <label for="sshUsername">SSH Username</label>
        <vscode-textfield id="sshUsername" value="${esc(c?.proxy?.sshUsername)}"></vscode-textfield>
      </div>
      <div class="form-group">
        <label for="sshPassword">SSH Password</label>
        <vscode-textfield id="sshPassword" type="password" value="${esc(c?.proxy?.sshPassword)}"></vscode-textfield>
      </div>
      <div class="form-group">
        <label for="sshPrivateKey">Private Key (paste content)</label>
        <vscode-textarea id="sshPrivateKey" rows="3" monospace value="${esc(c?.proxy?.sshPrivateKey)}"></vscode-textarea>
      </div>
      <div class="form-group">
        <label for="sshPassphrase">Private Key Passphrase</label>
        <vscode-textfield id="sshPassphrase" type="password" value="${esc(c?.proxy?.sshPassphrase)}"></vscode-textfield>
      </div>
      <div class="form-group checkbox-group">
        <vscode-checkbox id="sshHop2Enabled"${(c?.proxy?.sshHops && c.proxy.sshHops.length > 0) ? ' checked' : ''}>Connect through a second SSH hop (jump host)</vscode-checkbox>
      </div>
      <div id="sshHop2Fields" class="hidden">
        <div class="form-row">
          <div class="form-group flex-grow">
            <label for="sshHop2Host">Host</label>
            <vscode-textfield id="sshHop2Host" placeholder="db-host.internal" value="${esc(c?.proxy?.sshHops?.[0]?.host)}"></vscode-textfield>
          </div>
          <div class="form-group port-field">
            <label for="sshHop2Port">Port</label>
            <vscode-textfield id="sshHop2Port" type="number" value="${c?.proxy?.sshHops?.[0]?.port || 22}"></vscode-textfield>
          </div>
        </div>
        <div class="form-group">
          <label for="sshHop2Username">Username</label>
          <vscode-textfield id="sshHop2Username" value="${esc(c?.proxy?.sshHops?.[0]?.username)}"></vscode-textfield>
        </div>
        <div class="form-group">
          <label for="sshHop2Password">Password</label>
          <vscode-textfield id="sshHop2Password" type="password" value="${esc(c?.proxy?.sshHops?.[0]?.password)}"></vscode-textfield>
        </div>
        <div class="form-group">
          <label for="sshHop2PrivateKey">Private Key (paste content)</label>
          <vscode-textarea id="sshHop2PrivateKey" rows="3" monospace value="${esc(c?.proxy?.sshHops?.[0]?.privateKey)}"></vscode-textarea>
        </div>
        <div class="form-group">
          <label for="sshHop2Passphrase">Private Key Passphrase</label>
          <vscode-textfield id="sshHop2Passphrase" type="password" value="${esc(c?.proxy?.sshHops?.[0]?.passphrase)}"></vscode-textfield>
        </div>
      </div>
    </div>

    <div id="proxyFields" class="hidden">
      <div class="form-row">
        <div class="form-group flex-grow">
          <label for="proxyHost">Proxy Host</label>
          <vscode-textfield id="proxyHost" placeholder="proxy.example.com" value="${esc(c?.proxy?.proxyHost)}"></vscode-textfield>
        </div>
        <div class="form-group port-field">
          <label for="proxyPort">Proxy Port</label>
          <vscode-textfield id="proxyPort" type="number" value="${c?.proxy?.proxyPort || 1080}"></vscode-textfield>
        </div>
      </div>
      <div class="form-group">
        <label for="proxyUsername">Proxy Username</label>
        <vscode-textfield id="proxyUsername" value="${esc(c?.proxy?.proxyUsername)}"></vscode-textfield>
      </div>
      <div class="form-group">
        <label for="proxyPassword">Proxy Password</label>
        <vscode-textfield id="proxyPassword" type="password" value="${esc(c?.proxy?.proxyPassword)}"></vscode-textfield>
      </div>
    </div>

    <div class="form-group">
      <label for="connColor">Color</label>
      <div class="color-row">
        <span class="color-swatch-preview" id="colorSwatchPreview" title="Pick a color">
          <span class="swatch-fill" id="colorSwatchFill"></span>
          <input type="color" id="connColorPicker" value="${esc(c?.color || '#1e1e1e')}" />
        </span>
        <vscode-textfield id="connColor" placeholder="#e06c75" value="${esc(c?.color)}"></vscode-textfield>
        <vscode-button id="btnRandomColor" secondary title="Pick a random color">Random</vscode-button>
        <vscode-button id="btnClearColor" secondary>Clear</vscode-button>
      </div>
      <div class="color-palette" id="colorPalette"></div>
    </div>

    <div class="form-group checkbox-group">
      <vscode-checkbox id="readonlyMode"${readonlyChecked ? ' checked' : ''}>Read-only (disable data editing)</vscode-checkbox>
    </div>

    <vscode-collapsible id="advancedSection" title="Advanced">
      <div class="collapsible-body">
        <div class="form-group">
          <label for="safeMode">Safe mode</label>
          <vscode-single-select id="safeMode">
            <vscode-option value=""${!c?.safeMode ? ' selected' : ''}>Default (from settings)</vscode-option>
            <vscode-option value="block"${c?.safeMode === 'block' ? ' selected' : ''}>Block — blocks dangerous queries</vscode-option>
            <vscode-option value="warn"${c?.safeMode === 'warn' ? ' selected' : ''}>Warn — recommended for daily work</vscode-option>
            <vscode-option value="off"${c?.safeMode === 'off' ? ' selected' : ''}>Off — no checks</vscode-option>
          </vscode-single-select>
          <div class="field-hint">
            Auto-adds LIMIT to SELECTs, runs EXPLAIN to detect full table scans before execution.
          </div>
        </div>

        <div class="form-group">
          <label for="scope">Store in</label>
          <vscode-single-select id="scope">
            <vscode-option value="user"${(c?.scope || 'user') === 'user' ? ' selected' : ''}>User (global)</vscode-option>
            <vscode-option value="project"${c?.scope === 'project' ? ' selected' : ''}>Project (.vscode/viewstor.json)</vscode-option>
          </vscode-single-select>
          <div id="scopeHint" class="field-hint hidden">
            Password is not saved to the project file for security. You will be prompted on connect.
          </div>
        </div>

        <div class="form-group">
          <label for="agentAccess">AI agent access</label>
          <vscode-single-select id="agentAccess">
            <vscode-option value=""${!c?.agentAccess ? ' selected' : ''}>Default (inherit from folder / settings)</vscode-option>
            <vscode-option value="full"${c?.agentAccess === 'full' ? ' selected' : ''}>Full — schema + execute queries</vscode-option>
            <vscode-option value="schema-only"${c?.agentAccess === 'schema-only' ? ' selected' : ''}>Schema only — no query execution</vscode-option>
            <vscode-option value="none"${c?.agentAccess === 'none' ? ' selected' : ''}>None — hide from AI agents</vscode-option>
          </vscode-single-select>
          <div class="field-hint">
            Controls what VS Code chat and MCP tools can do. Project settings can only narrow access.
          </div>
        </div>

        <div class="form-group">
          <label for="agentWriteApproval">Agent write approval</label>
          <vscode-single-select id="agentWriteApproval"${c?.scope === 'project' ? ' disabled' : ''}>
            <vscode-option value=""${!c?.agentWriteApproval ? ' selected' : ''}>Inherit (ask by default)</vscode-option>
            <vscode-option value="always"${c?.agentWriteApproval === 'always' ? ' selected' : ''}>Ask for all non-read queries</vscode-option>
            <vscode-option value="ddl-and-admin"${c?.agentWriteApproval === 'ddl-and-admin' ? ' selected' : ''}>Ask for schema changes, administrative and unclassified queries</vscode-option>
            <vscode-option value="never"${c?.agentWriteApproval === 'never' ? ' selected' : ''}>Allow non-read queries without prompting</vscode-option>
          </vscode-single-select>
          <div class="field-hint">Only user settings can allow writes without confirmation. Standalone MCP requires explicit permission to run non-read queries.</div>
        </div>

        <div class="form-group" id="hiddenSchemasGroup">
          <label for="hiddenSchemas">Hidden schemas <span class="viewstor-meta">(comma-separated)</span></label>
          <vscode-textfield id="hiddenSchemas" placeholder="pg_catalog, information_schema" value="${esc(c?.hiddenSchemas ? Object.values(c.hiddenSchemas).flat().join(', ') : '')}"></vscode-textfield>
        </div>

        <div class="form-group">
          <label for="agentAnonymization">Agent anonymization</label>
          <vscode-single-select id="agentAnonymization">
            <vscode-option value=""${!c?.agentAnonymization ? ' selected' : ''}>Default (inherit from folder)</vscode-option>
            <vscode-option value="off"${c?.agentAnonymization === 'off' ? ' selected' : ''}>Off — return raw rows to agents</vscode-option>
            <vscode-option value="heuristic"${c?.agentAnonymization === 'heuristic' ? ' selected' : ''}>Heuristic — mask by column name</vscode-option>
            <vscode-option value="strict"${c?.agentAnonymization === 'strict' ? ' selected' : ''}>Strict — mask all text columns</vscode-option>
          </vscode-single-select>
          <div class="field-hint">
            Masks PII in rows returned via MCP tools (Claude Code, Cursor, etc.). Heuristic matches column names like <code>email</code>, <code>phone</code>, <code>ssn</code>. Strict masks every text-like column.
          </div>
        </div>

        <div class="form-group">
          <label for="agentAnonymizationStrategy">Anonymization strategy</label>
          <vscode-single-select id="agentAnonymizationStrategy">
            <vscode-option value=""${!c?.agentAnonymizationStrategy ? ' selected' : ''}>Default (inherit from folder)</vscode-option>
            <vscode-option value="hash"${c?.agentAnonymizationStrategy === 'hash' ? ' selected' : ''}>Hash — deterministic (JOIN-safe)</vscode-option>
            <vscode-option value="shape"${c?.agentAnonymizationStrategy === 'shape' ? ' selected' : ''}>Shape — preserves format (x@y.z)</vscode-option>
            <vscode-option value="null"${c?.agentAnonymizationStrategy === 'null' ? ' selected' : ''}>Null — replace with NULL</vscode-option>
            <vscode-option value="redacted"${c?.agentAnonymizationStrategy === 'redacted' ? ' selected' : ''}>Redacted — empty string</vscode-option>
          </vscode-single-select>
        </div>
      </div>
    </vscode-collapsible>

    </div>
    <div id="testResult" class="test-result hidden"></div>

    <div class="button-row">
      <vscode-button id="btnTest" secondary>Test Connection</vscode-button>
      <div class="spacer"></div>
      <vscode-button id="btnCancel" secondary>Cancel</vscode-button>
      <vscode-button id="btnSave">Save</vscode-button>
    </div>
  </div>

  <script src="${uris.colorPickerUri}"></script>
  <script src="${uris.scriptUri}"></script>
</body>
</html>`;
  }
}

function esc(value?: string): string {
  if (!value) return '';
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}
