import * as vscode from 'vscode';
import type { CommandContext } from './shared';
import type { ConnectionTreeItem } from '../views/connectionTree';
import { DatabaseStatsPanelManager, type DatabaseStatsSnapshot } from '../stats/databaseStatsPanel';
import { clampTopTablesLimit, clampAutoRefreshSeconds, isValidDatabaseStatistics } from '../stats/databaseStatsFormat';
import type { ConnectionConfig } from '../types/connection';
import type { TopTableEntry } from '../types/schema';
import { wrapError } from '../utils/errors';

interface Target {
  connectionId: string;
  databaseName?: string;
}

function targets(config: ConnectionConfig): Target[] {
  const databases = [...new Set([config.database, ...(config.databases ?? [])].filter((name): name is string => Boolean(name)))];
  if (!databases.length) return [{ connectionId: config.id }];
  return databases.filter(database => !config.hiddenDatabases?.includes(database))
    .map(databaseName => ({ connectionId: config.id, databaseName }));
}

export function registerStatsCommands(context: vscode.ExtensionContext, ctx: CommandContext) {
  const { connectionManager } = ctx;
  const manager = new DatabaseStatsPanelManager(context);
  context.subscriptions.push(manager);
  const opening = new Set<string>();
  const settings = () => vscode.workspace.getConfiguration('viewstor');
  const unavailable = () => vscode.l10n.t('Connect to a visible database before opening statistics.');

  async function pickDatabase(connectionId?: string): Promise<Target | undefined> {
    if (connectionId !== undefined && connectionManager.get(connectionId)?.connected &&
        !connectionManager.getDriver(connectionId)?.getDatabaseStatistics) {
      void vscode.window.showWarningMessage(vscode.l10n.t('This database driver does not support statistics.'));
      return undefined;
    }
    const items = connectionManager.getAll().flatMap(state => {
      const { config } = state;
      if (connectionId !== undefined && config.id !== connectionId) return [];
      if (!state.connected || !connectionManager.getDriver(config.id)?.getDatabaseStatistics) return [];
      return targets(config).map(target => ({
        ...target,
        label: target.databaseName && target.databaseName !== config.database
          ? `${config.name} / ${target.databaseName}` : config.name,
        description: config.type,
      }));
    });
    if (!items.length) {
      void vscode.window.showWarningMessage(unavailable());
      return undefined;
    }
    if (connectionId !== undefined && items.length === 1) return items[0];
    return vscode.window.showQuickPick(items, {
      placeHolder: vscode.l10n.t('Select a database to view statistics'),
    });
  }

  function isVisible(config: ConnectionConfig, databaseName?: string, schema?: string, implicitDefault = false): boolean {
    const database = databaseName ?? config.database;
    if (database && config.hiddenDatabases?.includes(database)) return false;
    const hiddenSchemas = config.hiddenSchemas?.[database ?? ''] ?? (implicitDefault ? config.hiddenSchemas?.default : undefined);
    return !schema || !hiddenSchemas?.includes(schema);
  }

  const visibility = (config: ConnectionConfig) => JSON.stringify([config.hiddenDatabases, config.hiddenSchemas]);

  async function fetchStats(target: Target): Promise<DatabaseStatsSnapshot | { error: string }> {
    const { connectionId, databaseName } = target;
    const state = connectionManager.get(connectionId);
    const primary = connectionManager.getDriver(connectionId);
    if (!state?.connected || !primary || !isVisible(state.config, databaseName)) return { error: unavailable() };
    try {
      const driver = databaseName && databaseName !== state.config.database
        ? await connectionManager.getDriverForDatabase(connectionId, databaseName)
        : primary;
      const isCurrent = () => connectionManager.get(connectionId) === state && state.connected &&
        connectionManager.getDriver(connectionId) === primary;
      if (!isCurrent()) return { error: unavailable() };
      if (!driver.getDatabaseStatistics) {
        return { error: vscode.l10n.t('This database driver does not support statistics.') };
      }
      const before = visibility(state.config);
      const [hiddenDatabases, hiddenSchemasByDatabase] = JSON.parse(before) as
        [ConnectionConfig['hiddenDatabases'], ConnectionConfig['hiddenSchemas']];
      const result = await driver.getDatabaseStatistics({
        topTablesLimit: clampTopTablesLimit(settings().get('databaseStats.topTablesLimit')),
        hiddenDatabases: hiddenDatabases ?? undefined,
        hiddenSchemasByDatabase: hiddenSchemasByDatabase ?? undefined,
        defaultHiddenSchemas: databaseName === undefined && !state.config.database ? hiddenSchemasByDatabase?.default : undefined,
      });
      const currentVisibility = () => isCurrent() && visibility(state.config) === before;
      if (!currentVisibility()) return { error: unavailable() };
      if (!isValidDatabaseStatistics(result)) return { error: vscode.l10n.t('No statistics were returned.') };
      if (!isVisible(state.config, result.databaseName ?? databaseName)) return { error: unavailable() };
      return {
        stats: result,
        isCurrent: currentVisibility,
        openTable: row => openTable(target, row, currentVisibility, result.databaseName),
      };
    } catch (error) {
      return { error: wrapError(error) };
    }
  }

  async function openTable(target: Target, row: TopTableEntry, isCurrent: () => boolean, effectiveDatabase?: string) {
    const state = connectionManager.get(target.connectionId);
    if (!isCurrent() || !state?.connected || !isVisible(
      state.config, effectiveDatabase ?? target.databaseName, row.schema, target.databaseName === undefined && !state.config.database,
    )) {
      void vscode.window.showWarningMessage(unavailable());
      return;
    }
    // The primary driver already uses the resolved default database when no explicit name was supplied.
    await vscode.commands.executeCommand('viewstor.showTableData', {
      itemType: 'table',
      connectionId: target.connectionId,
      databaseName: target.databaseName,
      schemaObject: { type: 'table', name: row.name, schema: row.schema },
    });
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('viewstor.showDatabaseStatistics', async (item?: ConnectionTreeItem) => {
      const target = item?.connectionId && item.itemType === 'database'
        ? { connectionId: item.connectionId, databaseName: item.databaseName ?? item.schemaObject?.name }
        : await pickDatabase(item?.connectionId);
      if (!target) return;

      if (manager.reveal(target.connectionId, target.databaseName)) return;
      const key = JSON.stringify([target.connectionId, target.databaseName]);
      if (opening.has(key)) return;
      opening.add(key);
      try {
        const initial = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Loading database statistics...') },
          () => fetchStats(target),
        );
        if ('error' in initial) {
          void vscode.window.showErrorMessage(vscode.l10n.t('Database statistics failed: {0}', initial.error));
          return;
        }
        const connection = connectionManager.get(target.connectionId);
        if (!connection?.connected) return;

        manager.show({
          ...target,
          connectionName: connection.config.name,
          initial,
          autoRefreshSeconds: clampAutoRefreshSeconds(settings().get('databaseStats.autoRefreshSeconds')),
          onRefresh: () => fetchStats(target),
        });
      } finally {
        opening.delete(key);
      }
    }),
  );
}
