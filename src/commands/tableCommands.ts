import * as vscode from 'vscode';
import { CommandContext, logQueryToOutput, logAndShowError, getRequiredDriver, wrapError, customQueryCountCache } from './shared';
import { tablePanelKey } from '../views/resultPanel';
import { SortColumn } from '../types/query';
import { isUnsafeSqliteJsonNumber, enhanceColumnError, buildUpdateSql, buildDeleteSql, buildInsertDefaultSql, buildInsertRowSql, splitCustomQueryLimit, isReadOnlyQuery, RowEdit } from '../utils/queryHelpers';
import { classifyAgentQuery } from '../mcp/queryRisk';
import { dbg } from '../utils/debug';

function tableTitle(table: string, schema?: string, connection?: string, database?: string): string {
  const name = schema ? `${schema}.${table}` : table;
  return database ? `${name} — ${connection} / ${database}` : `${name} — ${connection}`;
}

export function registerTableCommands(context: vscode.ExtensionContext, ctx: CommandContext) {
  const { connectionManager, resultPanelManager, tempFileManager } = ctx;

  async function writableDriver(connectionId: string, databaseName?: string) {
    const driver = await getRequiredDriver(connectionManager, connectionId, databaseName);
    if (connectionManager.isConnectionReadonly(connectionId)) {
      logAndShowError(vscode.l10n.t('Connection is read-only.'));
      return;
    }
    return driver;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('viewstor.showTableData', async (item?: import('../views/connectionTree').ConnectionTreeItem) => {
      if (!item?.connectionId || !item.schemaObject) return;

      const state = connectionManager.get(item.connectionId);
      const title = tableTitle(item.schemaObject.name, item.schemaObject.schema, state?.config.name, item.databaseName);
      const panelKey = tablePanelKey(item.connectionId, item.databaseName, item.schemaObject.schema, item.schemaObject.name);
      const color = connectionManager.getConnectionColor(item.connectionId);
      resultPanelManager.showLoading(title, { color, panelKey });
      const pageSize = 100;

      try {
        const driver = state?.connected
          ? await connectionManager.ensureDriver(item.connectionId, item.databaseName)
          : await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Connecting...') },
            () => connectionManager.ensureDriver(item.connectionId!, item.databaseName),
          );
        const tableInfo = await driver.getTableInfo(item.schemaObject.name, item.schemaObject.schema, { columnsOnly: true });
        const pkColumns = tableInfo.columns.filter(c => c.isPrimaryKey).map(c => c.name);

        let totalRowCount: number | undefined;
        let isEstimatedCount = false;
        if (driver.getEstimatedRowCount) {
          totalRowCount = await driver.getEstimatedRowCount(item.schemaObject.name, item.schemaObject.schema);
          if (totalRowCount !== undefined && totalRowCount < 10000 && driver.getTableRowCount) {
            totalRowCount = await driver.getTableRowCount(item.schemaObject.name, item.schemaObject.schema);
            isEstimatedCount = false;
          } else {
            isEstimatedCount = true;
          }
        }

        const result = await driver.getTableData(item.schemaObject!.name, item.schemaObject!.schema, pageSize, 0);
        if (result.error) {
          if (result.query) logQueryToOutput(result.query, `Error: ${result.error.split('\n')[0]}`, true);
          resultPanelManager.closePanel(panelKey);
          logAndShowError(vscode.l10n.t('Failed to load data: {0}', result.error));
          return;
        }
        if (result.query) logQueryToOutput(result.query, `${result.rowCount} rows, ${result.executionTimeMs} ms`, false);
        const readonly = connectionManager.isConnectionReadonly(item.connectionId);
        const columnInfoForWebview = tableInfo.columns.map(c => ({
          name: c.name, nullable: c.nullable, defaultValue: c.defaultValue,
        }));
        resultPanelManager.show(result, title, {
          panelKey,
          connectionId: item.connectionId,
          tableName: item.schemaObject.name,
          schema: item.schemaObject.schema,
          pkColumns, color, readonly, pageSize, currentPage: 0, totalRowCount, isEstimatedCount,
          databaseName: item.databaseName,
          databaseType: state?.config.type,
          columnInfo: columnInfoForWebview,
        });
      } catch (err) {
        resultPanelManager.closePanel(panelKey);
        logAndShowError(vscode.l10n.t('Failed to load data: {0}', wrapError(err)));
      }
    }),

    vscode.commands.registerCommand('viewstor._fetchPage', async (connectionId: string, tableName: string, schema: string | undefined, page: number, pageSize: number, orderBy?: SortColumn[], databaseName?: string, explicitPanelKey?: string) => {
      const driver = await getRequiredDriver(connectionManager, connectionId, databaseName);
      if (!driver) return;

      const panelKey = explicitPanelKey ?? tablePanelKey(connectionId, databaseName, schema, tableName);
      try {
        let totalRowCount: number | undefined;
        let isEstimatedCount = false;
        if (driver.getEstimatedRowCount) {
          totalRowCount = await driver.getEstimatedRowCount(tableName, schema);
          if (totalRowCount !== undefined && totalRowCount < 10000 && driver.getTableRowCount) {
            totalRowCount = await driver.getTableRowCount(tableName, schema);
            isEstimatedCount = false;
          } else {
            isEstimatedCount = true;
          }
        }
        const offset = page * pageSize;

        const result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Loading {0}...', tableName) },
          () => driver.getTableData(tableName, schema, pageSize, offset, orderBy),
        );
        if (result.error) {
          if (result.query) logQueryToOutput(result.query, `Error: ${result.error.split('\n')[0]}`, true);
          logAndShowError(vscode.l10n.t('Failed to load data: {0}', result.error));
          resultPanelManager.postMessage(panelKey, { type: 'hideLoading' });
          return;
        }
        if (result.query) logQueryToOutput(result.query, `${result.rowCount} rows, ${result.executionTimeMs} ms`, false);
        resultPanelManager.postMessage(panelKey, {
          type: 'updateData',
          columns: result.columns,
          rows: result.rows,
          rowCount: totalRowCount ?? result.rowCount,
          executionTimeMs: result.executionTimeMs,
          currentPage: page,
          orderBy,
          totalPages: totalRowCount ? Math.max(1, Math.ceil(totalRowCount / pageSize)) : 1,
          isEstimatedCount,
        }, null);
      } catch (err) {
        logAndShowError(vscode.l10n.t('Failed to load data: {0}', wrapError(err)));
      }
    }),

    vscode.commands.registerCommand('viewstor._saveEdits', async (connectionId: string, tableName: string, schema: string | undefined, pkColumns: string[], edits: RowEdit[], databaseName?: string, explicitPanelKey?: string) => {
      dbg('saveEdits', 'connectionId:', connectionId, 'table:', tableName, 'schema:', schema, 'pkColumns:', pkColumns, 'edits:', edits.length, 'db:', databaseName, 'panelKey:', explicitPanelKey);
      const driver = await writableDriver(connectionId, databaseName);
      if (!driver) { dbg('saveEdits', 'no driver found'); return; }

      const state = connectionManager.get(connectionId);
      const panelKey = explicitPanelKey ?? tablePanelKey(connectionId, databaseName, schema, tableName);

      const statements = edits.map(edit => buildUpdateSql(tableName, schema, pkColumns, edit, state?.config.type) + ';');

      const confirmEdits = vscode.workspace.getConfiguration('viewstor').get<boolean>('confirmEdits', true);

      if (confirmEdits) {
        const fullSql = statements.join('\n');
        await tempFileManager.openSqlEditor(fullSql, {
          panelKey, connectionId, tableName, databaseName, context: 'saveEdits',
        });
        return;
      } else {
        const errors: string[] = [];
        for (const sql of statements) {
          const result = await driver.execute(sql.replace(/;+\s*$/, ''));
          if (result.error) errors.push(result.error);
        }

        if (errors.length > 0) {
          logAndShowError(vscode.l10n.t('Save errors: {0}', errors.join('; ')));
        } else {
          vscode.window.showInformationMessage(vscode.l10n.t('{0} row(s) saved.', statements.length));
        }
      }
    }),

    vscode.commands.registerCommand('viewstor._insertRow', async (connectionId: string, tableName: string, schema: string | undefined, _row: Record<string, unknown>, databaseName?: string, explicitPanelKey?: string) => {
      const driver = await writableDriver(connectionId, databaseName);
      if (!driver) return;

      const state = connectionManager.get(connectionId);
      const panelKey = explicitPanelKey ?? tablePanelKey(connectionId, databaseName, schema, tableName);

      const tableInfo = await driver.getTableInfo(tableName, schema);
      const colNames = tableInfo.columns.map(c => c.name);
      const sql = buildInsertDefaultSql(tableName, schema, colNames, state?.config.type) + ';';

      const confirmEdits = vscode.workspace.getConfiguration('viewstor').get<boolean>('confirmEdits', true);
      if (confirmEdits) {
        await tempFileManager.openSqlEditor(sql, {
          panelKey, connectionId, tableName, databaseName, context: 'insertRow',
        });
        return;
      }

      const result = await driver.execute(sql.replace(/;+\s*$/, ''));
      if (result.error) {
        logAndShowError(vscode.l10n.t('Insert failed: {0}', result.error));
      } else {
        vscode.window.showInformationMessage(vscode.l10n.t('Row inserted.'));
        resultPanelManager.postMessage(panelKey, { type: 'rerunQuery' });
      }
    }),

    vscode.commands.registerCommand('viewstor._insertRows', async (connectionId: string, tableName: string, schema: string | undefined, rows: Array<{ values: Record<string, unknown>; columnTypes: Record<string, string> }>, databaseName?: string, explicitPanelKey?: string) => {
      dbg('insertRows', 'table:', tableName, 'rowCount:', rows.length);
      const driver = await writableDriver(connectionId, databaseName);
      if (!driver) return;

      const state = connectionManager.get(connectionId);
      const statements = rows.map(row => buildInsertRowSql(tableName, schema, row.values, row.columnTypes, state?.config.type) + ';');
      const confirmEdits = vscode.workspace.getConfiguration('viewstor').get<boolean>('confirmEdits', true);
      const panelKey = explicitPanelKey ?? tablePanelKey(connectionId, databaseName, schema, tableName);

      if (confirmEdits) {
        const fullSql = statements.join('\n');
        await tempFileManager.openSqlEditor(fullSql, {
          panelKey, connectionId, tableName, databaseName, context: 'insertRow',
        });
      } else {
        const errors: string[] = [];
        const insertedRows: Record<string, unknown>[] = [];
        for (const sql of statements) {
          const result = await driver.execute(sql.replace(/;+\s*$/, ''));
          if (result.error) errors.push(result.error);
          else if (state?.config.type !== 'mysql' && result.rows.length > 0) insertedRows.push(...result.rows);
        }
        if (errors.length > 0) {
          logAndShowError(vscode.l10n.t('Insert errors: {0}', errors.join('; ')));
        } else {
          vscode.window.showInformationMessage(vscode.l10n.t('{0} row(s) inserted.', statements.length));
          if (insertedRows.length > 0) {
            resultPanelManager.postMessage(panelKey, { type: 'insertedRows', rows: insertedRows });
          }
          resultPanelManager.postMessage(panelKey, { type: 'rerunQuery' });
        }
      }
    }),

    vscode.commands.registerCommand('viewstor._saveAll', async (connectionId: string, tableName: string, schema: string | undefined, pkColumns: string[], inserts: Array<{ values: Record<string, unknown>; columnTypes: Record<string, string> }>, edits: RowEdit[], databaseName?: string, explicitPanelKey?: string) => {
      dbg('saveAll', 'table:', tableName, 'inserts:', inserts.length, 'edits:', edits.length);
      const driver = await writableDriver(connectionId, databaseName);
      if (!driver) return;

      const state = connectionManager.get(connectionId);
      const panelKey = explicitPanelKey ?? tablePanelKey(connectionId, databaseName, schema, tableName);

      if (state?.config.type === 'sqlite') {
        // Inline edits and clipboard pastes bypass the JSON editor. Check the whole batch before writing.
        const unsafe = (values: Record<string, unknown>, types?: Record<string, string>) =>
          Object.keys(values).some(key => /^jsonb?$/i.test(types?.[key] ?? '') && isUnsafeSqliteJsonNumber(values[key]));
        if (inserts.some(row => unsafe(row.values, row.columnTypes)) || edits.some(row => unsafe(row.changes, row.columnTypes))) {
          void vscode.window.showErrorMessage(vscode.l10n.t('This number is outside the supported range for a SQLite JSON cell.'));
          return;
        }
      }

      const insertStatements = inserts.map(row => buildInsertRowSql(tableName, schema, row.values, row.columnTypes, state?.config.type) + ';');
      const editStatements = edits.map(edit => buildUpdateSql(tableName, schema, pkColumns, edit, state?.config.type) + ';');
      const allStatements = [...insertStatements, ...editStatements];
      if (allStatements.length === 0) return;

      const confirmEdits = vscode.workspace.getConfiguration('viewstor').get<boolean>('confirmEdits', true);
      if (confirmEdits) {
        const fullSql = allStatements.join('\n');
        const sqlContext = inserts.length > 0 && edits.length > 0 ? 'saveEdits' : inserts.length > 0 ? 'insertRow' : 'saveEdits';
        await tempFileManager.openSqlEditor(fullSql, {
          panelKey, connectionId, tableName, databaseName, context: sqlContext,
        });
        return 'preview';
      }

      // Execution is per statement. If only some writes succeed, don't retry those rows.
      const saved: number[] = [];
      const errors: string[] = [];
      const insertedRows: Record<string, unknown>[] = [];
      for (const [i, sql] of allStatements.entries()) {
        const insert = i < inserts.length;
        if (i === inserts.length && errors.length) break;
        try {
          const result = await driver.execute(sql.replace(/;+\s*$/, ''));
          if (result.error) {
            errors.push(result.error);
          } else {
            saved.push(i);
            if (insert && state?.config.type !== 'mysql' && result.rows.length) insertedRows.push(...result.rows);
          }
        } catch (error) {
          errors.push(String(error));
          break;
        }
      }
      if (errors.length) {
        const message = saved.length < inserts.length ? vscode.l10n.t('Insert errors: {0}', errors.join('; '))
          : vscode.l10n.t('Save errors: {0}', errors.join('; '));
        logAndShowError(message);
        return { savedIndexes: saved };
      }
      vscode.window.showInformationMessage(vscode.l10n.t('{0} row(s) saved.', allStatements.length));
      return { insertedRows };
    }),

    vscode.commands.registerCommand('viewstor._deleteRows', async (connectionId: string, tableName: string, schema: string | undefined, pkColumns: string[], rows: Record<string, unknown>[], databaseName?: string, pkTypes?: Record<string, string>, explicitPanelKey?: string) => {
      const driver = await writableDriver(connectionId, databaseName);
      if (!driver) return;

      const state = connectionManager.get(connectionId);
      const statements = rows.map(pkValues => buildDeleteSql(tableName, schema, pkColumns, pkValues, pkTypes, state?.config.type) + ';');
      const panelKey = explicitPanelKey ?? tablePanelKey(connectionId, databaseName, schema, tableName);
      await tempFileManager.openSqlEditor(statements.join('\n'), {
        panelKey, connectionId, tableName, databaseName, context: 'deleteRows',
      });
    }),

    vscode.commands.registerCommand('viewstor._runCustomTableQuery', async (connectionId: string, tableName: string, schema: string | undefined, query: string, pageSize: number, databaseName?: string, explicitPanelKey?: string, requestedPage?: number, agentInitiated = false) => {
      const origin = connectionManager.get(connectionId);
      const allowed = () => !agentInitiated || (connectionManager.get(connectionId) === origin &&
        !connectionManager.getAgentAccessError(connectionId, 'data-read'));
      if (!allowed()) return;
      const driver = await getRequiredDriver(connectionManager, connectionId, databaseName);
      if (!driver || !allowed()) return;
      const state = connectionManager.get(connectionId);
      const panelKey = explicitPanelKey ?? tablePanelKey(connectionId, databaseName, schema, tableName);
      try {
        const cleaned = query.trim().replace(/;+$/, '').trimEnd();

        // Block anything that mutates data — the table view SQL is for exploration, not DDL/DML
        if (agentInitiated ? !origin || classifyAgentQuery(origin.config.type, cleaned).kind !== 'read' : !isReadOnlyQuery(cleaned, state?.config.type)) {
          logAndShowError(vscode.l10n.t('Only read-only queries (SELECT / WITH / EXPLAIN / SHOW / VALUES) are allowed in the table SQL bar.'));
          resultPanelManager.postMessage(panelKey, { type: 'hideLoading' });
          return;
        }

        // Only navigation supplies a page. A fresh run must recount even if the SQL is unchanged.
        if (requestedPage === undefined) customQueryCountCache.delete(panelKey);
        const page = requestedPage ?? 0;
        const { baseQuery, userLimit, userOffset } = splitCustomQueryLimit(cleaned);

        let paginatedQuery: string;
        let totalCount: number | undefined;
        let isEstimatedCount = false;

        // A fixed window is executed unchanged. Paging it would repeat the same rows.
        const singlePage = state?.config.type === 'mssql' || userOffset !== undefined
          || (userLimit !== undefined && userLimit <= pageSize);

        if (singlePage) {
          paginatedQuery = cleaned;
        } else {
          const offset = page * pageSize;
          // Cap pageLimit to what user asked for, so LIMIT 250 / pageSize 100 yields 100+100+50
          let pageLimit = pageSize;
          if (userLimit !== undefined) {
            pageLimit = Math.max(0, Math.min(pageSize, userLimit - offset));
          }
          paginatedQuery = `${baseQuery} LIMIT ${pageLimit} OFFSET ${offset}`;

          // Keep the user's LIMIT inside COUNT so a small result need not scan the whole table.
          const cached = customQueryCountCache.get(panelKey);
          if (cached?.query === cleaned) {
            totalCount = cached.count;
          } else {
            try {
              if (!allowed()) return;
              const countResult = await driver.execute(`SELECT COUNT(*) AS cnt FROM (${cleaned}) _viewstor_cnt`);
              if (!allowed()) return;
              if (!countResult.error && countResult.rows.length > 0) {
                const row = countResult.rows[0] as Record<string, unknown>;
                const raw = row.cnt ?? Object.values(row)[0];
                const parsed = typeof raw === 'number' ? raw : parseInt(String(raw), 10);
                if (Number.isFinite(parsed)) {
                  totalCount = parsed;
                  customQueryCountCache.set(panelKey, { query: cleaned, count: parsed });
                }
              }
            } catch {
              // count failed — fall through to heuristic below
            }
          }
        }

        const result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Running query...') },
          () => allowed() ? driver.execute(paginatedQuery) : Promise.resolve(undefined),
        );
        if (!result || !allowed()) return;
        if (result.error) {
          const shortQ = paginatedQuery.length > 255 ? paginatedQuery.substring(0, 255) + '...' : paginatedQuery;
          const enhanced = await enhanceColumnError(result.error, paginatedQuery, driver);
          logAndShowError(`${enhanced}\n\n---\n${shortQ}`);
          logQueryToOutput(paginatedQuery, `Error: ${result.error.split('\n')[0]}`, true);
          resultPanelManager.postMessage(panelKey, { type: 'hideLoading' });
          return;
        }
        logQueryToOutput(paginatedQuery, `${result.rowCount} rows, ${result.executionTimeMs} ms`, false);

        if (singlePage) {
          totalCount = result.rows.length;
        } else if (totalCount === undefined) {
          // Count unknown — base total on what we see: assume at least one more page if page was full
          const seen = page * pageSize + result.rowCount;
          isEstimatedCount = result.rowCount === pageSize && (userLimit === undefined || seen < userLimit);
          totalCount = isEstimatedCount ? seen + 1 : seen;
        }

        resultPanelManager.postMessage(panelKey, {
          type: 'updateData',
          columns: result.columns,
          rows: result.rows,
          rowCount: totalCount,
          executionTimeMs: result.executionTimeMs,
          currentPage: singlePage ? 0 : page,
          totalPages: singlePage ? 1 : Math.max(1, Math.ceil(totalCount / pageSize)),
          singlePage,
          truncated: Boolean(result.truncated),
          customQuery: cleaned,
          isEstimatedCount,
        }, paginatedQuery);
      } catch (err) {
        const shortQ = query.length > 255 ? query.substring(0, 255) + '...' : query;
        const errorMsg = wrapError(err);
        logAndShowError(`${errorMsg}\n\n---\n${shortQ}`);
        resultPanelManager.postMessage(panelKey, { type: 'hideLoading' });
      }
    }),

    vscode.commands.registerCommand('viewstor._refreshCount', async (connectionId: string, tableName: string, schema: string | undefined, panelKey: string, databaseName?: string) => {
      const driver = await getRequiredDriver(connectionManager, connectionId, databaseName);
      if (!driver || !driver.getTableRowCount) return;
      try {
        const count = await driver.getTableRowCount(tableName, schema);
        resultPanelManager.postMessage(panelKey, { type: 'updateRowCount', count });
      } catch (err) {
        logAndShowError(vscode.l10n.t('Failed to count rows: {0}', wrapError(err)));
      }
    }),

    vscode.commands.registerCommand('viewstor._openJsonInTab', async (jsonStr: string) => {
      const doc = await vscode.workspace.openTextDocument({
        content: jsonStr,
        language: 'json',
      });
      await vscode.window.showTextDocument(doc, { preview: false });
    }),

    // MCP: open table data view with optional custom query
    vscode.commands.registerCommand('viewstor._openTableDataFromMcp', async (
      connectionId: string, tableName: string, schema?: string,
      databaseName?: string, customQuery?: string, execute?: boolean,
    ) => {
      const state = connectionManager.get(connectionId);
      const allowed = () => connectionManager.get(connectionId) === state &&
        !connectionManager.getAgentAccessError(connectionId, 'ui-open');
      if (!allowed()) return;
      const driver = await getRequiredDriver(connectionManager, connectionId, databaseName);
      if (!driver || !allowed()) return;

      const title = tableTitle(tableName, schema, state?.config.name, databaseName);
      const panelKey = tablePanelKey(connectionId, databaseName, schema, tableName);
      const color = connectionManager.getConnectionColor(connectionId);
      const readonly = connectionManager.isConnectionReadonly(connectionId);
      const pageSize = 100;

      try {
        const tableInfo = await driver.getTableInfo(tableName, schema, { columnsOnly: true });
        if (!allowed()) return;
        const pkColumns = tableInfo.columns.filter(c => c.isPrimaryKey).map(c => c.name);

        let totalRowCount: number | undefined;
        let isEstimatedCount = false;
        if (driver.getEstimatedRowCount) {
          totalRowCount = await driver.getEstimatedRowCount(tableName, schema);
          if (!allowed()) return;
          if (totalRowCount !== undefined && totalRowCount < 10000 && driver.getTableRowCount) {
            totalRowCount = await driver.getTableRowCount(tableName, schema);
          } else {
            isEstimatedCount = true;
          }
        }

        if (!allowed()) return;
        const result = await driver.getTableData(tableName, schema, pageSize, 0);
        if (!allowed()) return;
        if (result.error) {
          if (state?.config.type === 'kafka') throw new Error(result.error);
          return;
        }

        const columnInfoForWebview = tableInfo.columns.map(c => ({
          name: c.name, nullable: c.nullable, defaultValue: c.defaultValue,
        }));
        resultPanelManager.show(result, title, {
          panelKey,
          connectionId,
          tableName,
          schema,
          pkColumns, color, readonly, pageSize, currentPage: 0, totalRowCount, isEstimatedCount,
          databaseName,
          databaseType: state?.config.type,
          columnInfo: columnInfoForWebview,
          query: customQuery,
        });

        if (customQuery && execute && state?.config.type !== 'kafka') {
          await new Promise(resolve => setTimeout(resolve, 200));
          if (!allowed()) return;
          await vscode.commands.executeCommand(
            'viewstor._runCustomTableQuery',
            connectionId, tableName, schema, customQuery, pageSize, databaseName, panelKey, undefined, true,
          );
        }
      } catch (err) {
        if (allowed() && state?.config.type === 'kafka') throw err;
      }
    }),
  );
}
