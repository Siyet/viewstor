import * as vscode from 'vscode';
import { CommandContext, getRequiredDriver, wrapError } from './shared';
import type { ConnectionTreeItem } from '../views/connectionTree';
import type { DiffColumnMapping, DiffSource, DiffOptions } from '../diff/diffTypes';
import type { PendingDiff } from '../diff/diffPanel';
import type { ConnectionState } from '../types/connection';
import type { QueryResult } from '../types/query';
import type { TableInfo } from '../types/schema';
import { collectComparableTables } from '../diff/diffTablePicker';
import {
  completeCompareColumnSelection,
  createCompareColumnPlan,
  findCompatiblePrimaryKey,
} from '../diff/diffColumnSelection';
import { dbg } from '../utils/debug';

export function registerDiffCommands(context: vscode.ExtensionContext, ctx: CommandContext) {
  const { connectionManager, diffPanelManager } = ctx;

  context.subscriptions.push(
    // Context menu on table: "Compare with..."
    vscode.commands.registerCommand('viewstor.compareWith', async (item?: ConnectionTreeItem) => {
      dbg('compareWith', 'item:', item?.connectionId, item?.schemaObject?.name);
      if (!item?.connectionId || !item.schemaObject) { dbg('compareWith', 'no item'); return; }
      if (!diffPanelManager) { dbg('compareWith', 'no diffPanelManager'); return; }

      const { connectionId, databaseName, schemaObject: table } = item;
      const leftState = connectionManager.get(connectionId);
      if (!leftState?.connected) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Connect to the source table before comparing.'));
        return;
      }

      const initial = { connectionId, databaseName, schema: table.schema, tableName: table.name, origin: leftState };
      await diffPanelManager.showPending({
        label: tableLabel(initial),
        connectionId,
        databaseName,
        schema: table.schema,
        tableName: table.name,
      }, createPicker(initial), leftState).pick();
    }),

    // Command palette: "Compare Data"
    vscode.commands.registerCommand('viewstor.compareData', async () => {
      if (!diffPanelManager) return;

      if (connectionManager.getAll().filter(s => s.connected).length === 0) {
        vscode.window.showWarningMessage(vscode.l10n.t('No connected databases. Connect first.'));
        return;
      }

      diffPanelManager.showPending(undefined, createPicker());
    }),
  );

  function createPicker(initial?: TableChoice) {
    let picking = false;
    const selected: { left?: TableChoice; right?: TableChoice } = { left: initial };
    return async (pending: PendingDiff, side: 'left' | 'right') => {
      if (picking || pending.token.isCancellationRequested || !diffPanelManager) return;
      picking = true;
      try {
        const current = (choices = [selected.left, selected.right]) => {
          if (pending.token.isCancellationRequested) return false;
          for (const choice of choices) {
            if (choice && (connectionManager.get(choice.connectionId) !== choice.origin || !choice.origin.connected)) {
              throw new Error(initial
                ? vscode.l10n.t('A comparison connection changed. Reopen Compare With from the table.')
                : vscode.l10n.t('A comparison connection changed. Select the table again.'));
            }
          }
          return true;
        };
        if (initial && !current([initial])) return;
        const prompt = initial
          ? vscode.l10n.t('Select table to compare with "{0}"', initial.tableName)
          : side === 'left' ? vscode.l10n.t('Select LEFT table') : vscode.l10n.t('Select RIGHT table');
        const picked = await pickTableWithLoading(connectionManager, prompt, pending.token);
        if (!picked || !current([picked])) return;
        selected[side] = picked;
        if (!initial) {
          void pending.panel.webview.postMessage({ type: 'selected', side, label: tableLabel(picked) });
        }
        const { left, right } = selected;
        if (!left || !right || !current()) return;
        if (!initial) void pending.panel.webview.postMessage({ type: 'loading', active: true });

        const leftDriver = await getRequiredDriver(connectionManager, left.connectionId, left.databaseName);
        if (!current() || !leftDriver) return;
        const rightDriver = await getRequiredDriver(connectionManager, right.connectionId, right.databaseName);
        if (!current() || !rightDriver) return;
        const rowLimit = vscode.workspace.getConfiguration('viewstor').get<number>('diffRowLimit', 10000);

        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Comparing data...') },
          async () => {
            if (!current()) return;
            dbg('compareWith', 'fetching table info and data...');
            const [leftInfo, rightInfo, leftData, rightData] = await Promise.all([
              leftDriver.getTableInfo(left.tableName, left.schema),
              rightDriver.getTableInfo(right.tableName, right.schema),
              leftDriver.getTableData(left.tableName, left.schema, rowLimit, 0),
              rightDriver.getTableData(right.tableName, right.schema, rowLimit, 0),
            ]);
            if (!current()) return;
            assertDiffDataLoaded(leftData, rightData);

            // Fetch table objects (indexes, constraints, etc.) — non-critical, fallback to undefined
            let leftObjects, rightObjects;
            try {
              [leftObjects, rightObjects] = await Promise.all([
                leftDriver.getTableObjects ? leftDriver.getTableObjects(left.tableName, left.schema) : undefined,
                rightDriver.getTableObjects ? rightDriver.getTableObjects(right.tableName, right.schema) : undefined,
              ]);
            } catch { /* schema objects unavailable — diff will show columns only */ }

            // Fetch table statistics from both sides when both drivers support it.
            // Cross-type comparisons (e.g. PG ↔ ClickHouse) are no longer gated out —
            // `computeStatsDiff` (called in DiffPanelManager) restricts the view to the
            // explicit semantic allowlist and reports the hidden per-side counts so the
            // user can compare row counts without presenting same-named but incompatible
            // storage metrics as equivalent.
            let leftStats, rightStats;
            if (!current()) return;
            if (leftDriver.getTableStatistics && rightDriver.getTableStatistics) {
              try {
                [leftStats, rightStats] = await Promise.all([
                  leftDriver.getTableStatistics(left.tableName, left.schema),
                  rightDriver.getTableStatistics(right.tableName, right.schema),
                ]);
              } catch { /* statistics unavailable — diff will omit stats tab */ }
            }

            if (!current()) return;
            const keyColumns = await chooseKeyColumns(leftInfo, rightInfo, pending.token);
            if (!keyColumns || !current()) return;
            const columnMappings = await chooseCompareColumns(leftInfo, rightInfo, keyColumns, pending.token);
            if (!columnMappings || !current()) return;

            const leftSource: DiffSource = {
              label: `${left.origin.config.name} → ${left.tableName}`,
              columns: leftData.columns,
              rows: leftData.rows,
              connectionId: left.connectionId,
              tableName: left.tableName,
              schema: left.schema,
              databaseName: left.databaseName,
            };

            const rightSource: DiffSource = {
              label: `${right.origin.config.name} → ${right.tableName}`,
              columns: rightData.columns,
              rows: rightData.rows,
              connectionId: right.connectionId,
              tableName: right.tableName,
              schema: right.schema,
              databaseName: right.databaseName,
            };

            const options: DiffOptions = { keyColumns, columnMappings, rowLimit };

            diffPanelManager.show(leftSource, rightSource, options,
              { columns: leftInfo.columns },
              { columns: rightInfo.columns },
              leftObjects,
              rightObjects,
              leftStats,
              rightStats,
              undefined,
              pending,
            );
          },
        );
      } catch (err) {
        if (pending.token.isCancellationRequested) return;
        const message = wrapError(err);
        dbg('compareWith', 'ERROR:', message, err instanceof Error ? err.stack : '');
        void vscode.window.showErrorMessage(vscode.l10n.t('Compare failed: {0}', message));
      } finally {
        picking = false;
        if (!initial && !pending.token.isCancellationRequested) {
          void pending.panel.webview.postMessage({ type: 'loading', active: false });
        }
      }
    };
  }
}

type TableChoice = Omit<TablePickItem, 'label' | 'description'>;

function tableLabel(choice: TableChoice): string {
  return [choice.origin.config.name, choice.databaseName, [choice.schema, choice.tableName].filter(Boolean).join('.')]
    .filter(Boolean).join(' → ');
}

function assertDiffDataLoaded(left: QueryResult, right: QueryResult): void {
  if (left.error) throw new Error(left.error);
  if (right.error) throw new Error(right.error);
}

/**
 * Resolve row-matching keys that exist on both sides. Prefer a complete PK from
 * the left source, then from the right source (important for table ↔ view
 * comparisons). If neither side exposes a usable PK, ask only about common
 * columns and suggest a conventional `id` column.
 */
async function chooseKeyColumns(
  left: TableInfo, right: TableInfo, token?: vscode.CancellationToken,
): Promise<string[] | undefined> {
  const rightNames = new Set(right.columns.map(column => column.name));
  const compatiblePrimaryKey = findCompatiblePrimaryKey(left, right);
  if (compatiblePrimaryKey) return compatiblePrimaryKey;

  const common = left.columns.filter(column => rightNames.has(column.name));
  if (common.length === 0) {
    throw new Error(vscode.l10n.t('The selected tables have no common columns to use for row matching.'));
  }

  const suggested = common.find(column => column.name.toLocaleLowerCase() === 'id')
    ?? (common.filter(column => /_id$/i.test(column.name)).length === 1
      ? common.find(column => /_id$/i.test(column.name))
      : undefined);
  const rightTypes = new Map(right.columns.map(column => [column.name, column.dataType]));
  const colPick = await vscode.window.showQuickPick(
    common.map(column => ({
      label: column.name,
      description: column.dataType === rightTypes.get(column.name)
        ? column.dataType
        : `${column.dataType} ↔ ${rightTypes.get(column.name)}`,
      picked: column.name === suggested?.name,
    })),
    {
      canPickMany: true,
      placeHolder: vscode.l10n.t('No shared primary key found. Select common column(s) that uniquely identify a row:'),
    },
    token,
  );
  if (!colPick || colPick.length === 0) return undefined;
  return colPick.map(column => column.label);
}

/**
 * Keep row comparison and schema comparison separate. When the sources expose
 * different column sets, show exact pairs, suggested similar-name mappings,
 * and the remaining one-sided fields. Matching keys are visible but mandatory;
 * unsafe mappings remain unchecked until the user explicitly selects them.
 */
async function chooseCompareColumns(
  left: TableInfo,
  right: TableInfo,
  keyColumns: string[],
  token?: vscode.CancellationToken,
): Promise<DiffColumnMapping[] | undefined> {
  const plan = createCompareColumnPlan(left, right, keyColumns);
  if (!plan.requiresSelection) return plan.fixedMappings;

  const picked = await vscode.window.showQuickPick(
    plan.candidates.map(column => ({
      id: column.id,
      label: column.label,
      description: column.description,
      picked: column.picked,
    })),
    {
      canPickMany: true,
      placeHolder: vscode.l10n.t('Select columns to compare. Exact matches are preselected; matching keys are always included.'),
    },
    token,
  );
  if (!picked) return undefined;
  return completeCompareColumnSelection(plan, picked.map(column => column.id));
}

interface TablePickItem {
  label: string;
  description: string;
  connectionId: string;
  tableName: string;
  schema?: string;
  databaseName?: string;
  origin: ConnectionState;
}

/**
 * Show a QuickPick with a loading spinner while fetching table list from all connected databases.
 * The picker appears immediately with "Loading..." and becomes interactive when data arrives.
 */
function pickTableWithLoading(
  connectionManager: import('../connections/connectionManager').ConnectionManager,
  placeholder: string,
  token?: vscode.CancellationToken,
): Promise<TablePickItem | undefined> {
  if (token?.isCancellationRequested) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const picker = vscode.window.createQuickPick<TablePickItem>();
    picker.placeholder = placeholder;
    picker.busy = true;
    picker.enabled = false;
    picker.show();

    let resolved = false;
    const done = (value: TablePickItem | undefined) => {
      if (resolved) return;
      resolved = true;
      cancellation?.dispose();
      picker.dispose();
      resolve(value);
    };

    const cancellation = token?.onCancellationRequested(() => done(undefined));
    loadAllTables(connectionManager, () => resolved).then(items => {
      if (resolved) return;
      if (items.length === 0) {
        vscode.window.showWarningMessage(vscode.l10n.t('No tables available for comparison.'));
        done(undefined);
        return;
      }
      picker.items = items;
      picker.busy = false;
      picker.enabled = true;
    }, () => done(undefined));

    picker.onDidAccept(() => {
      done(picker.selectedItems[0]);
    });

    picker.onDidHide(() => {
      done(undefined);
    });
  });
}

async function loadAllTables(
  connectionManager: import('../connections/connectionManager').ConnectionManager,
  aborted: () => boolean,
): Promise<TablePickItem[]> {
  const items: TablePickItem[] = [];
  const allConnections = connectionManager.getAll().filter(state => state.connected);
  // Read two independent connections at a time without flooding the database pools.
  const batchSize = 2;
  for (let i = 0; i < allConnections.length && !aborted(); i += batchSize) {
    const schemas = await Promise.all(allConnections.slice(i, i + batchSize).map(async conn => {
      try {
        return { conn, schema: await connectionManager.getDriver(conn.config.id)?.getSchema() };
      } catch {
        return { conn, schema: undefined };
      }
    }));
    if (aborted()) break;

    for (const { conn, schema } of schemas) {
      if (!schema || connectionManager.get(conn.config.id) !== conn || !conn.connected) continue;
      let tables;
      try {
        tables = collectComparableTables(schema);
      } catch { continue; }
      for (const table of tables) {
        items.push({
          label: table.tableName,
          description: table.schema
            ? `${table.schema} — ${conn.config.name}`
            : conn.config.name,
          connectionId: conn.config.id,
          origin: conn,
          tableName: table.tableName,
          schema: table.schema,
        });
      }
    }
  }
  return items;
}
