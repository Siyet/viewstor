import * as vscode from 'vscode';
import * as path from 'path';
import { ConnectionFolder } from '../types/connection';
import { parseAgentAccess } from '../mcp/agentAccess';
import { ConnectionManager } from '../connections/connectionManager';
import { parseAgentWriteApproval } from '../mcp/queryRisk';

export class FolderFormPanel {
  private panel: vscode.WebviewPanel | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connectionManager: ConnectionManager,
  ) {}

  open(folder?: ConnectionFolder, parentFolderId?: string) {
    this.panel?.dispose();
    const title = folder ? `Folder: ${folder.name}` : 'New Folder';

    const panel = vscode.window.createWebviewPanel(
      'viewstor.folderForm',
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

    this.panel = panel;
    panel.iconPath = new vscode.ThemeIcon('folder');

    const distRoot = vscode.Uri.file(path.join(this.context.extensionPath, 'dist'));
    const tokensUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'tokens.css'));
    const codiconUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'codicon.css'));
    const styleUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'styles', 'connection-form.css'));
    const shellUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'webview-shell.js'));
    const elementsUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'vscode-elements.js'));
    const colorPickerUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'color-picker.js'));
    const scriptUri = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'scripts', 'folder-form.js'));

    this.panel.webview.html = this.buildHtml(
      { tokensUri, codiconUri, styleUri, shellUri, elementsUri, colorPickerUri, scriptUri },
      folder,
    );

    this.panel.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.type) {
          case 'save':
            await this.handleSave(message.data, folder, parentFolderId);
            panel.dispose();
            break;
          case 'cancel':
            panel.dispose();
            break;
        }
      },
      undefined,
      this.context.subscriptions,
    );

    panel.onDidDispose(() => {
      if (this.panel === panel) this.panel = undefined;
    });
  }

  private async handleSave(
    data: {
      name: string; color: string; readonly: string; scope: string;
      agentAnonymization?: string; agentAnonymizationStrategy?: string;
      agentWriteApproval?: string; agentAccess?: string;
    },
    existing?: ConnectionFolder,
    parentFolderId?: string,
  ) {
    const name = data.name.trim();
    const color = data.color.trim() || undefined;
    const readonly = data.readonly === 'true';
    const scope = existing?.scope ?? (data.scope === 'project' ? 'project' : 'user');
    const agentWriteApproval = scope === 'project' ? undefined : parseAgentWriteApproval(data.agentWriteApproval);
    const agentAnonymization = data.agentAnonymization
      ? (data.agentAnonymization as 'off' | 'heuristic' | 'strict')
      : undefined;
    const agentAnonymizationStrategy = data.agentAnonymizationStrategy
      ? (data.agentAnonymizationStrategy as 'hash' | 'shape' | 'null' | 'redacted')
      : undefined;

    const agentAccess = data.agentAccess ? parseAgentAccess(data.agentAccess) : undefined;
    const policies = { agentAccess, agentWriteApproval, agentAnonymization, agentAnonymizationStrategy };
    if (existing) {
      await this.connectionManager.updateFolder(existing.id, { name, color, readonly, ...policies });
      vscode.window.showInformationMessage(vscode.l10n.t('Folder "{0}" updated.', name));
    } else {
      await this.connectionManager.addFolder(name, color, readonly, parentFolderId, { scope, ...policies });
      vscode.window.showInformationMessage(vscode.l10n.t('Folder "{0}" created.', name));
    }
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
    folder?: ConnectionFolder,
  ): string {
    const f = folder;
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
    <h2>${f ? 'Folder Settings' : 'New Folder'}</h2>

    <div class="form-group">
      <label for="folderName">Folder Name</label>
      <vscode-textfield id="folderName" placeholder="My Folder" value="${esc(f?.name)}"></vscode-textfield>
    </div>

    <div class="form-group">
      <label for="folderColor">Color</label>
      <div class="color-row">
        <span class="color-swatch-preview" id="colorSwatchPreview" title="Pick a color">
          <span class="swatch-fill" id="colorSwatchFill"></span>
          <input type="color" id="folderColorPicker" value="${esc(f?.color || '#1e1e1e')}" />
        </span>
        <vscode-textfield id="folderColor" placeholder="#e06c75" value="${esc(f?.color)}"></vscode-textfield>
        <vscode-button id="btnRandomColor" secondary title="Pick a random color">Random</vscode-button>
        <vscode-button id="btnClearColor" secondary>Clear</vscode-button>
      </div>
      <div class="color-palette" id="colorPalette"></div>
    </div>

    <div class="form-group">
      <label for="scope">Store in</label>
      <vscode-single-select id="scope"${f ? ' disabled' : ''}>
        <vscode-option value="user"${(f?.scope || 'user') === 'user' ? ' selected' : ''}>User (global)</vscode-option>
        <vscode-option value="project"${f?.scope === 'project' ? ' selected' : ''}>Project (.vscode/viewstor.json)</vscode-option>
      </vscode-single-select>
    </div>

    <div class="form-group checkbox-group">
      <vscode-checkbox id="readonlyMode"${f?.readonly ? ' checked' : ''}>Read-only (default for new connections in this folder)</vscode-checkbox>
    </div>

    <div class="form-group">
      <label for="agentAccess">AI agent access</label>
      <vscode-single-select id="agentAccess">
        <vscode-option value=""${!f?.agentAccess ? ' selected' : ''}>Default (inherit from parent / settings)</vscode-option>
        <vscode-option value="full"${f?.agentAccess === 'full' ? ' selected' : ''}>Full — schema + execute queries</vscode-option>
        <vscode-option value="schema-only"${f?.agentAccess === 'schema-only' ? ' selected' : ''}>Schema only — no query execution</vscode-option>
        <vscode-option value="none"${f?.agentAccess === 'none' ? ' selected' : ''}>None — hide from AI agents</vscode-option>
      </vscode-single-select>
      <div class="field-hint">
        Default for connections in this folder and its subfolders. Project settings can only narrow access.
      </div>
    </div>

    <div class="form-group">
      <label for="agentWriteApproval">Agent write approval</label>
      <vscode-single-select id="agentWriteApproval"${f?.scope === 'project' ? ' disabled' : ''}>
        <vscode-option value=""${!f?.agentWriteApproval ? ' selected' : ''}>Inherit (ask by default)</vscode-option>
        <vscode-option value="always"${f?.agentWriteApproval === 'always' ? ' selected' : ''}>Ask for all non-read queries</vscode-option>
        <vscode-option value="ddl-and-admin"${f?.agentWriteApproval === 'ddl-and-admin' ? ' selected' : ''}>Ask for schema changes, administrative and unclassified queries</vscode-option>
        <vscode-option value="never"${f?.agentWriteApproval === 'never' ? ' selected' : ''}>Allow non-read queries without prompting</vscode-option>
      </vscode-single-select>
      <div class="field-hint">Only user settings can allow writes without confirmation. Standalone MCP requires explicit permission to run non-read queries.</div>
    </div>

    <div class="form-group">
      <label for="agentAnonymization">Agent anonymization</label>
      <vscode-single-select id="agentAnonymization">
        <vscode-option value=""${!f?.agentAnonymization ? ' selected' : ''}>None (default)</vscode-option>
        <vscode-option value="off"${f?.agentAnonymization === 'off' ? ' selected' : ''}>Off</vscode-option>
        <vscode-option value="heuristic"${f?.agentAnonymization === 'heuristic' ? ' selected' : ''}>Heuristic — mask by column name</vscode-option>
        <vscode-option value="strict"${f?.agentAnonymization === 'strict' ? ' selected' : ''}>Strict — mask all text columns</vscode-option>
      </vscode-single-select>
      <div class="field-hint">
        Default policy for connections in this folder (inherited unless a connection overrides it).
      </div>
    </div>

    <div class="form-group">
      <label for="agentAnonymizationStrategy">Anonymization strategy</label>
      <vscode-single-select id="agentAnonymizationStrategy">
        <vscode-option value=""${!f?.agentAnonymizationStrategy ? ' selected' : ''}>None (default)</vscode-option>
        <vscode-option value="hash"${f?.agentAnonymizationStrategy === 'hash' ? ' selected' : ''}>Hash — deterministic (JOIN-safe)</vscode-option>
        <vscode-option value="shape"${f?.agentAnonymizationStrategy === 'shape' ? ' selected' : ''}>Shape — preserves format</vscode-option>
        <vscode-option value="null"${f?.agentAnonymizationStrategy === 'null' ? ' selected' : ''}>Null</vscode-option>
        <vscode-option value="redacted"${f?.agentAnonymizationStrategy === 'redacted' ? ' selected' : ''}>Redacted — empty string</vscode-option>
      </vscode-single-select>
    </div>

    <div class="button-row">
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
