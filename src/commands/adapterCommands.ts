import * as vscode from 'vscode';
import * as path from 'node:path';
import type { ConnectionManager } from '../connections/connectionManager';
import type { ConnectionConfig, DatabaseType } from '../types/connection';
import { adapters, isAdapterType, type AdapterType } from '../adapters/adapterRegistry';
import { installAdapter, uninstallAdapter, isAdapterInstalled, setAdapterDir } from '../adapters/adapterManager';
import { wrapError } from '../utils/errors';

export function registerAdapterCommands(context: vscode.ExtensionContext, manager: ConnectionManager) {
  const production = context.extensionMode === vscode.ExtensionMode.Production;
  if (production) setAdapterDir(path.join(context.globalStorageUri.fsPath, 'adapters'));
  context.subscriptions.push(vscode.commands.registerCommand('viewstor.manageAdapters', async () => {
    if (!production) return vscode.window.showInformationMessage(vscode.l10n.t('Development adapters are managed by npm.'));
    const types = Object.keys(adapters) as AdapterType[];
    const choices = types.map(type => ({
      type,
      label: (isAdapterInstalled(type) ? '$(check) ' : '$(cloud-download) ') + type,
      description: adapters[type].packageName + '@' + adapters[type].version,
    }));
    const picked = await vscode.window.showQuickPick([
      { label: vscode.l10n.t('Install all missing adapters'), type: 'all' as const },
      ...choices,
    ], { title: vscode.l10n.t('Manage Database Adapters') });
    if (!picked) return;
    if (picked.type === 'all') {
      for (const type of types) if (!await installAdapterWithProgress(type)) return;
      return;
    }
    const type = picked.type;
    if (!isAdapterInstalled(type)) return installAdapterWithProgress(type);
    const remove = vscode.l10n.t('Uninstall');
    if (await vscode.window.showWarningMessage(vscode.l10n.t('Uninstall the {0} adapter?', type), { modal: true }, remove) !== remove) return;
    if (manager.isAdapterInUse(type)) {
      return vscode.window.showWarningMessage(vscode.l10n.t('Disconnect {0} connections before uninstalling.', type));
    }
    try {
      await uninstallAdapter(type);
    } catch (error) {
      void vscode.window.showErrorMessage(wrapError(error));
    }
  }));
}

export async function installAdapterWithProgress(type: DatabaseType): Promise<boolean> {
  if (!isAdapterType(type) || isAdapterInstalled(type)) return true;
  const http = vscode.workspace.getConfiguration('http');
  const controller = new AbortController();
  try {
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: vscode.l10n.t('Installing {0} adapter…', type),
      cancellable: true,
    }, async (_, token) => {
      const cancel = token.onCancellationRequested(() => controller.abort());
      try {
        await installAdapter(type, {
          signal: controller.signal, proxy: http.get<string>('proxy'), strictSSL: http.get<boolean>('proxyStrictSSL'),
        });
      } finally {
        cancel.dispose();
      }
    });
    return true;
  } catch (error) {
    if (!controller.signal.aborted) void vscode.window.showErrorMessage(wrapError(error));
    return false;
  }
}

export async function ensureAdapterInstalled(manager: ConnectionManager, config: ConnectionConfig): Promise<void> {
  const state = manager.get(config.id);
  const install = vscode.l10n.t('Install');
  const choice = await vscode.window.showInformationMessage(vscode.l10n.t('Install the {0} adapter?', config.type), install);
  if (choice !== install || !await installAdapterWithProgress(config.type)) throw new vscode.CancellationError();
  if (state?.config !== config || manager.get(config.id) !== state) throw new Error('Connection changed while installing adapter.');
}
