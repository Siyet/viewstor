/**
 * Unit tests for buildResultHtml — verifies the webview HTML
 * contains required DOM elements and doesn't produce broken JS.
 */
import { describe, it, expect, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import vm from 'vm';
import { readFileSync } from 'fs';
import { join } from 'path';

vi.mock('vscode', () => ({
  l10n: { t: (str: string) => str },
  Uri: { file: (p: string) => p, joinPath: (...parts: string[]) => parts.join('/') },
  ViewColumn: { One: 1 },
  commands: { executeCommand: vi.fn(async () => {}) },
  window: {
    createWebviewPanel: () => ({
      webview: { asWebviewUri: (uri: string) => uri, onDidReceiveMessage: vi.fn(() => ({ dispose() {} })) },
      onDidDispose() {},
    }),
  },
}));

import { ResultPanelManager, buildResultHtml } from '../views/resultPanel';
import { QueryResult } from '../types/query';

const styles = readFileSync(join(__dirname, '../webview/styles/result-panel.css'), 'utf8');

function makeResult(
  columns: Array<{ name: string; dataType: string }>,
  rows: Record<string, unknown>[],
  opts?: Partial<QueryResult>,
): QueryResult {
  return { columns, rows, rowCount: rows.length, executionTimeMs: 10, ...opts };
}

describe('buildResultHtml', () => {
  it('preserves the authored ordering in a SQL Server query when the last sort is cleared', () => {
    const html = buildResultHtml({ columns: [], rows: [], rowCount: 0, executionTimeMs: 0 }, { databaseType: 'mssql' });
    const script = html.slice(html.indexOf('  function quoteId'), html.indexOf('  // --- Editing ---'));
    const apply = new Function('IS_MSSQL', 'SQL_RESERVED_SET', script + '\nreturn applySortToQuery;')(true, new Set());
    const sql = 'SELECT id FROM dbo.items ORDER BY id OFFSET 2 ROWS';
    expect(apply(sql, [])).toBe(sql);
  });

  it('produces valid HTML with required elements', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }],
      [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('id="exportBtn"');
    expect(html).toContain('id="visualizeBtn"');
    expect(html).toContain('id="mapBtn"');
    expect(html).toContain('id="searchInput"');
    expect(html).toContain('id="statsInfo"');
  });

  it('installs the shared SQL highlighter before the Result Panel consumer', () => {
    const result = makeResult([{ name: 'id', dataType: 'integer' }], [{ id: 1 }]);
    const html = buildResultHtml(result, { connectionId: 'c', tableName: 'items' });
    const bootstrap = html.indexOf('root.ViewstorSql = Object.assign');
    const consumer = html.indexOf('var highlightSql = window.ViewstorSql.highlightSql');
    expect(bootstrap).toBeGreaterThan(-1);
    expect(consumer).toBeGreaterThan(bootstrap);
    expect(html.match(/root\.ViewstorSql = Object\.assign/g)).toHaveLength(1);
  });

  it('keeps Shift+Enter for multiline SQL and runs on plain Enter', () => {
    const result = makeResult([{ name: 'id', dataType: 'integer' }], [{ id: 1 }]);
    const html = buildResultHtml(result, { connectionId: 'c', tableName: 'items' });
    expect(html).toContain('if (e.key === \'Enter\' && !e.shiftKey)');
    expect(html).not.toContain('if (e.key === \'Enter\') { e.preventDefault(); runCustomQuery(); }');
    expect(html).toContain('title="Run query (Enter); new line (Shift+Enter)"');
    expect(html).toContain('highlight.scrollTop = queryInput.scrollTop');
    expect(html).toContain('autoSizeQueryInput(textarea)');
    expect(styles).toContain('color:var(--vscode-input-foreground)');
    expect(html).toContain('id="queryInput" rows="1" wrap="off"');
    expect(styles).toContain('white-space:pre');
    for (const token of ['kw', 'id', 'str', 'num', 'cmt']) expect(styles).toContain(`.tk-${token} {`);
    expect(styles).toContain('overflow-x:auto');
  });

  it('includes column headers', () => {
    const result = makeResult(
      [{ name: 'user_id', dataType: 'integer' }, { name: 'email', dataType: 'text' }],
      [{ user_id: 1, email: 'a@b.com' }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('user_id');
    expect(html).toContain('email');
    expect(html).toContain('integer');
    expect(html).toContain('text');
  });

  it('includes row data', () => {
    const result = makeResult(
      [{ name: 'x', dataType: 'integer' }],
      [{ x: 42 }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('42');
  });

  it('handles empty result set', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }],
      [],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('id="exportBtn"');
    // Should have thead but empty tbody
    expect(html).toContain('<thead>');
  });

  it('handles result with no columns', () => {
    const result = makeResult([], []);
    const html = buildResultHtml(result);
    expect(html).toContain('<!DOCTYPE html>');
  });

  it('escapes dangerous strings in inline JSON via safeJsonForScript', () => {
    const result = makeResult(
      [{ name: 'val', dataType: 'text' }],
      [{ val: '</script><script>alert(1)</script>' }],
    );
    const html = buildResultHtml(result);
    // safeJsonForScript escapes </ to <\/ — raw </script> must not appear inside inline JS
    expect(html).not.toContain('"</script>');
  });

  it('handles null values', () => {
    const result = makeResult(
      [{ name: 'val', dataType: 'text' }],
      [{ val: null }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('null-val');
  });

  it('handles JSON/object values', () => {
    const result = makeResult(
      [{ name: 'data', dataType: 'jsonb' }],
      [{ data: { key: 'value' } }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('json-cell');
  });

  it('includes pagination controls in table mode', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }],
      [{ id: 1 }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'test',
      tableName: 'users',
      pageSize: 100,
      currentPage: 0,
      totalRowCount: 500,
    });
    expect(html).toContain('id="prevPage"');
    expect(html).toContain('id="nextPage"');
    expect(html).toContain('id="pageSize"');
    expect(html).toContain('500');
  });

  it('applies color border when color is specified', () => {
    const result = makeResult([{ name: 'x', dataType: 'integer' }], [{ x: 1 }]);
    const html = buildResultHtml(result, { color: '#ff0000' });
    expect(html).toContain('border-top: 2px solid #ff0000');
  });

  it('handles boolean values', () => {
    const result = makeResult(
      [{ name: 'active', dataType: 'boolean' }],
      [{ active: true }, { active: false }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('true');
    expect(html).toContain('false');
  });

  it('handles array values (PG arrays) in inline JSON', () => {
    const result = makeResult(
      [{ name: 'tags', dataType: '_text' }],
      [{ tags: ['a', 'b', 'c'] }],
    );
    const html = buildResultHtml(result);
    // Array data is embedded in JSON — check it's present
    expect(html).toContain('"a","b","c"');
  });

  it('inline JS does not contain unescaped </script>', () => {
    const result = makeResult(
      [{ name: 'val', dataType: 'text' }],
      [{ val: '</script><script>alert(1)</script>' }],
    );
    const html = buildResultHtml(result);
    // safeJsonForScript should escape </script>
    const scriptSections = html.split('<script>');
    // Within each script section, there should be no unescaped </script> except the closing tag
    for (let idx = 1; idx < scriptSections.length; idx++) {
      const section = scriptSections[idx];
      const closingIdx = section.indexOf('</script>');
      const content = section.substring(0, closingIdx);
      expect(content).not.toContain('</script>');
    }
  });

  it('shows execution time in stats', () => {
    const result = makeResult(
      [{ name: 'x', dataType: 'integer' }],
      [{ x: 1 }],
      { executionTimeMs: 42 },
    );
    const html = buildResultHtml(result);
    expect(html).toContain('42ms');
  });

  it('shows truncated indicator when result is truncated', () => {
    const result = makeResult(
      [{ name: 'x', dataType: 'integer' }],
      [{ x: 1 }],
      { truncated: true },
    );
    const html = buildResultHtml(result);
    expect(html).toContain('truncated');
  });

  it('shows affected rows count', () => {
    const result = makeResult(
      [{ name: 'x', dataType: 'integer' }],
      [],
      { affectedRows: 5 },
    );
    const html = buildResultHtml(result);
    expect(html).toContain('5 affected');
  });

  it('hides edit buttons in readonly mode', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }],
      [{ id: 1 }],
    );
    const html = buildResultHtml(result, { readonly: true, connectionId: 'x', tableName: 't' });
    expect(html).toContain('IS_READONLY = true');
  });

  it('includes query bar in table mode', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }],
      [{ id: 1 }],
    );
    const html = buildResultHtml(result, { connectionId: 'x', tableName: 'users', schema: 'public' });
    expect(html).toContain('query-bar');
    expect(html).toContain('SELECT * FROM');
  });

  it('handles very large number of columns', () => {
    const cols = Array.from({ length: 50 }, (_, idx) => ({ name: `col_${idx}`, dataType: 'text' }));
    const row: Record<string, unknown> = {};
    cols.forEach(col => { row[col.name] = `val_${col.name}`; });
    const result = makeResult(cols, [row]);
    const html = buildResultHtml(result);
    expect(html).toContain('col_0');
    expect(html).toContain('col_49');
  });

  it('handles special characters in column names', () => {
    const result = makeResult(
      [{ name: 'user name', dataType: 'text' }, { name: 'count(*)', dataType: 'integer' }],
      [{ 'user name': 'Alice', 'count(*)': 42 }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('user name');
    // count(*) should be escaped
    expect(html).toContain('count(');
  });

  it('orders zebra, new-row, hover, and validation backgrounds by priority', () => {
    const html = styles;
    const zebra = 'tbody tr:nth-child(even) td { background:var(--viewstor-row-zebra';
    const newRow = 'tbody tr.new-row td { background:var(--vscode-diffEditor-insertedLineBackground';
    const hover = 'tbody tr:hover td, tbody tr.new-row:hover td { background:var(--vscode-list-hoverBackground); }';
    const invalid = 'td.invalid-cell { border-left:3px solid var(--vscode-inputValidation-errorBorder, #f44); background:var(--vscode-inputValidation-errorBackground, rgba(255,0,0,0.1)) !important; }';
    expect(html).toContain(zebra);
    expect(html).toContain(newRow);
    expect(html).toContain(hover);
    expect(html).toContain(invalid);
    expect(html.indexOf(zebra)).toBeLessThan(html.indexOf(newRow));
    expect(html.indexOf(newRow)).toBeLessThan(html.indexOf(hover));
  });

  it('renders responsive, accessible toolbar groups in logical order', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }],
      [{ id: 1 }],
    );
    const html = buildResultHtml(result);
    expect(html.match(/class="toolbar-group toolbar-group-/g)).toHaveLength(5);
    expect(html.match(/class="toolbar-sep" aria-hidden="true"/g)).toHaveLength(3);
    expect(html).toContain('role="toolbar" aria-label="Result controls"');
    expect(styles).toContain('@media (max-width:640px)');

    const groupOrder = [
      'toolbar-group-status',
      'toolbar-group-search',
      'toolbar-group-export',
      'toolbar-group-edit',
      'toolbar-group-pagination',
    ].map(className => html.indexOf(`class="toolbar-group ${className}"`));
    expect(groupOrder.every(index => index >= 0)).toBe(true);
    expect(groupOrder).toEqual([...groupOrder].sort((a, b) => a - b));
  });
});

// ============================================================
// Cell editing conditions
// ============================================================

describe('buildResultHtml — cell editing', () => {
  it('initializes pkColumns from ShowOptions', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }],
      [{ id: 1, name: 'Alice' }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'users',
      pkColumns: ['id'],
      readonly: false,
    });
    expect(html).toContain('const pkColumns = ["id"]');
    expect(html).toContain('IS_READONLY = false');
  });

  it('pkColumns defaults to empty array when not provided', () => {
    const result = makeResult(
      [{ name: 'x', dataType: 'integer' }],
      [{ x: 1 }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('const pkColumns = []');
  });

  it('marks non-JSON cells as editable when pkColumns present and not readonly', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }],
      [{ id: 1, name: 'Alice' }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'users',
      pkColumns: ['id'],
      readonly: false,
    });
    expect(html).toContain('editable');
    expect(styles).toContain('td.editable  { cursor: text; }');
  });

  it('does not mark cells as editable when readonly', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }],
      [{ id: 1, name: 'Alice' }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'users',
      pkColumns: ['id'],
      readonly: true,
    });
    // The initial HTML renders cells — check data-row cells don't have editable class
    // (editable class is only added by renderPage JS, but the initial HTML should not have it for readonly)
    expect(html).toContain('IS_READONLY = true');
  });

  it('does not mark cells as editable when no pkColumns', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }],
      [{ id: 1, name: 'Alice' }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'users',
      pkColumns: [],
      readonly: false,
    });
    expect(html).toContain('const pkColumns = []');
  });

  it('JSON cells get json-cell class, not editable', () => {
    const result = makeResult(
      [{ name: 'data', dataType: 'jsonb' }],
      [{ data: { key: 'value' } }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'users',
      pkColumns: ['id'],
      readonly: false,
    });
    expect(html).toContain('json-cell');
  });

  it('includes startEdit function in inline JS', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }],
      [{ id: 1 }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'users',
      pkColumns: ['id'],
    });
    expect(html).toContain('function startEdit(');
    expect(html).toContain('function makeInput(');
    expect(html).toContain('function finishEdit(');
  });

  it('includes console.warn for editing blocked by missing PKs', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }],
      [{ id: 1 }],
    );
    const html = buildResultHtml(result);
    expect(html).toContain('Editing blocked: table has no primary key');
  });

  it('multi-column PK is serialized correctly', () => {
    const result = makeResult(
      [{ name: 'a', dataType: 'integer' }, { name: 'b', dataType: 'integer' }],
      [{ a: 1, b: 2 }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'composite_pk',
      pkColumns: ['a', 'b'],
      readonly: false,
    });
    expect(html).toContain('const pkColumns = ["a","b"]');
  });
});

// ============================================================
// Inline JS syntax validation
// ============================================================

/**
 * Extract all <script>...</script> blocks from HTML and parse them with vm.Script.
 * Catches SyntaxError (duplicate const, missing brackets, etc.) that would
 * cause a blank webview at runtime but are invisible to string-based tests.
 */
function extractAndValidateScripts(html: string): void {
  const scriptRegex = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let idx = 0;
  while ((match = scriptRegex.exec(html)) !== null) {
    const code = match[1];
    if (!code.trim()) continue;
    idx++;
    try {
      // vm.Script parses the JS without executing it — catches SyntaxError
      new vm.Script(code, { filename: `inline-script-${idx}.js` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`SyntaxError in inline <script> block #${idx}: ${message}`);
    }
  }
}

describe('buildResultHtml — inline JS syntax', () => {
  it('inline JS is syntactically valid (empty result)', () => {
    const result = makeResult([{ name: 'id', dataType: 'integer' }], []);
    const html = buildResultHtml(result);
    expect(() => extractAndValidateScripts(html)).not.toThrow();
  });

  it('inline JS is syntactically valid (with data)', () => {
    const result = makeResult(
      [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }],
      [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }],
    );
    const html = buildResultHtml(result);
    expect(() => extractAndValidateScripts(html)).not.toThrow();
  });

  it('inline JS is syntactically valid (table mode with all options)', () => {
    const result = makeResult(
      [
        { name: 'id', dataType: 'integer' },
        { name: 'name', dataType: 'text' },
        { name: 'data', dataType: 'jsonb' },
        { name: 'active', dataType: 'boolean' },
      ],
      [{ id: 1, name: 'Test', data: { key: 'val' }, active: true }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'conn-1',
      tableName: 'users',
      schema: 'public',
      pkColumns: ['id'],
      color: '#ff0000',
      readonly: false,
      pageSize: 100,
      currentPage: 0,
      totalRowCount: 1000,
      isEstimatedCount: true,
      orderBy: [{ column: 'id', direction: 'asc' }],
      columnInfo: [
        { name: 'id', nullable: false, defaultValue: 'nextval(...)' },
        { name: 'name', nullable: false },
        { name: 'data', nullable: true },
        { name: 'active', nullable: true, defaultValue: 'true' },
      ],
    });
    expect(() => extractAndValidateScripts(html)).not.toThrow();
  });

  it('inline JS is syntactically valid (readonly mode)', () => {
    const result = makeResult(
      [{ name: 'x', dataType: 'integer' }],
      [{ x: 42 }],
    );
    const html = buildResultHtml(result, {
      connectionId: 'c',
      tableName: 't',
      readonly: true,
    });
    expect(() => extractAndValidateScripts(html)).not.toThrow();
  });

  it('inline JS is syntactically valid (query mode)', () => {
    const result = makeResult(
      [{ name: 'count', dataType: 'bigint' }],
      [{ count: 42 }],
    );
    const html = buildResultHtml(result, { queryMode: true });
    expect(() => extractAndValidateScripts(html)).not.toThrow();
  });

  it('inline JS is syntactically valid (data with special values)', () => {
    const result = makeResult(
      [
        { name: 'text_col', dataType: 'text' },
        { name: 'json_col', dataType: 'jsonb' },
        { name: 'null_col', dataType: 'text' },
        { name: 'num_col', dataType: 'numeric' },
      ],
      [
        {
          text_col: 'has "quotes" and <html> and </script> tags',
          json_col: { nested: { deep: true }, arr: [1, 2, 3] },
          null_col: null,
          num_col: 999999999.99,
        },
      ],
    );
    const html = buildResultHtml(result);
    expect(() => extractAndValidateScripts(html)).not.toThrow();
  });
});

function resultTypes(html: string): string {
  return [
    html.slice(html.indexOf('  const IS_KAFKA ='), html.indexOf('  const IS_MYSQL =')),
    html.slice(html.indexOf('  var colInfoMap ='), html.indexOf('  const boolTypes')),
  ].join('\n');
}

describe('Result controls', () => {
  it('updates search hits and Enter navigation after a cell edit', () => {
    const columns = [{ name: 'name', dataType: 'text' }];
    const pageRows = [{ name: 'Alice' }, { name: 'Bob' }, { name: 31 }];
    const html = buildResultHtml(makeResult(columns, pageRows));
    const input = { value: 'ali', addEventListener: vi.fn() };
    const count = { textContent: '' };
    const cells = pageRows.map((_, row) => ({
      dataset: { row, col: 0 }, classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() }, scrollIntoView: vi.fn(),
    }));
    const script = [
      resultTypes(html),
      html.slice(html.indexOf('  function finishEdit('), html.indexOf('  function cancelEdit(')),
      html.slice(html.indexOf('  // --- Search ---'), html.lastIndexOf('  renderHeader();')),
    ].join('\n');
    const edit = vm.runInNewContext(script + '\nfinishEdit', {
      columns, pageRows, originalRows: structuredClone(pageRows), pendingEdits: new Map(),
      pkColumns: ['name'], pendingNewRows: new Map(), undoStack: [], columnInfo: [],
      updateSaveButtons: vi.fn(), formatCell: String,
      document: { getElementById: (id: string) => id === 'searchInput' ? input : count, querySelectorAll: () => cells },
    });
    const onInput = input.addEventListener.mock.calls[0][1];
    const enter = () => input.addEventListener.mock.calls[1][1]({ key: 'Enter', preventDefault: vi.fn() });
    onInput();
    enter();
    expect(cells[0].scrollIntoView).toHaveBeenCalledOnce();
    edit(cells[0], columns[0], 0, 'Ann');
    expect(count.textContent).toBe('no match');
    edit(cells[1], columns[0], 1, 'Alison');
    expect(count.textContent).toBe('1 found');
    enter();
    expect(cells[1].scrollIntoView).toHaveBeenCalledOnce();
    edit(cells[0], columns[0], 0, 'Alice');
    expect(count.textContent).toBe('2 found');
    enter();
    expect(count.textContent).toBe('1 / 2');
    expect(cells[0].scrollIntoView).toHaveBeenCalledTimes(2);
    edit(cells[2], columns[0], 2, '31');
    expect(count.textContent).toBe('1 / 2');
    enter();
    expect(count.textContent).toBe('2 / 2');
  });

  it('restores a reverted draft on Undo and distinguishes SQL NULL from the text "null"', () => {
    const columns = [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }];
    const pageRows = [{ id: 7, name: null }];
    const html = buildResultHtml(makeResult(columns, pageRows));
    const script = [
      resultTypes(html),
      html.slice(html.indexOf('  function finishEdit('), html.indexOf('  function updateSaveButtons()')),
      html.slice(html.indexOf('  function cellKey('), html.indexOf('  function handleCellClick(')),
      html.slice(html.indexOf('  function hasLoadedKey('), html.indexOf('  function canDeleteSelection()')),
    ].join('\n');
    const pendingEdits = new Map();
    const cell = { classList: { remove: vi.fn(), add: vi.fn(), toggle: vi.fn() } };
    const { finishEdit, performPaste, performUndo } = vm.runInNewContext(
      script + '\n({ finishEdit, performPaste, performUndo })', {
        columns, pageRows, originalRows: structuredClone(pageRows), pendingEdits, pkColumns: ['id'],
        pendingNewRows: new Map(), undoStack: [], columnInfo: [], selectedCells: new Set(['0:1']),
        searchTerm: '', updateSaveButtons: vi.fn(), renderPage: vi.fn(), formatCell: String,
      });
    finishEdit(cell, columns[1], 0, 'draft');
    performPaste('NULL');
    expect(pendingEdits.size).toBe(0);
    performUndo();
    expect(pageRows[0].name).toBe('draft');
    expect(pendingEdits.get('0')).toEqual({
      rowIdx: 0, changes: { name: 'draft' }, columnTypes: { name: 'text' }, pkValues: { id: 7 }, pkTypes: { id: 'integer' },
    });
    performUndo();
    expect(pendingEdits.size).toBe(0);
    finishEdit(cell, columns[1], 0, 'null');
    expect(pendingEdits.get('0').changes.name).toBe('null');
    performUndo();
    expect(pageRows[0].name).toBeNull();
    expect(pendingEdits.size).toBe(0);
  });

  it('keeps SQLite JSON editor saves as text and opens binary values without a save target', () => {
    const col = { name: 'payload', dataType: 'json' };
    const pageRows: Record<string, unknown>[] = [{ id: 7, payload: '{}' }];
    const html = buildResultHtml(makeResult([col], pageRows), { databaseType: 'sqlite' });
    const script = [
      resultTypes(html),
      html.slice(html.indexOf('  function finishEdit('), html.indexOf('  function cancelEdit(')),
      html.slice(html.indexOf('  function hasLoadedKey('), html.indexOf('  function canDeleteSelection(')),
      html.slice(html.indexOf('  // --- JSON: open in native'), html.indexOf('  // --- Export Popup')),
      html.slice(html.indexOf('  window.addEventListener(\'message\''), html.indexOf('  // --- Search ---')),
    ].join('\n');
    const window = { addEventListener: vi.fn() };
    const postMessage = vi.fn();
    const cell = { classList: { remove: vi.fn(), toggle: vi.fn() } };
    const pendingEdits = new Map();
    const open = vm.runInNewContext(script + '\nopenJsonInTab', {
      window, columns: [col], columnInfo: [], pageRows, originalRows: structuredClone(pageRows), crypto: webcrypto,
      pkColumns: ['id'], pendingNewRows: new Map(), pendingSave: undefined, pendingEdits, undoStack: [],
      document: { querySelector: () => cell }, vscode: { postMessage },
      searchTerm: '', updateSaveButtons: vi.fn(), formatCell: String,
    });
    const receive = window.addEventListener.mock.calls[0][1];
    open('{}', 0, col);
    for (const newValue of ['"true"', '"null"', 'null', '[1, null]', '{"i":9007199254740993}']) {
      receive({ data: { ...postMessage.mock.calls[0][0], type: 'applyJsonEdit', newValue } });
      expect(pendingEdits.get('0').changes.payload).toBe(newValue);
    }
    pageRows[0].payload = { type: 'Buffer', data: [12] };
    open('{"type":"Buffer","data":[12]}', 0, col);
    expect(postMessage.mock.calls[1][0]).not.toHaveProperty('rowId');
  });

  it('only applies JSON saves to the row that opened the editor', () => {
    const col = { name: 'payload', dataType: 'jsonb' };
    const pageRows: Record<string, unknown>[] = [{ id: 501, payload: {} }];
    const html = buildResultHtml(makeResult([col], pageRows), { connectionId: 'pg', tableName: 'items' });
    const script = [
      resultTypes(html),
      html.slice(html.indexOf('  function hasLoadedKey('), html.indexOf('  function canDeleteSelection(')),
      html.slice(html.indexOf('  // --- JSON: open in native'), html.indexOf('  // --- Export Popup')),
      html.slice(html.indexOf('  window.addEventListener(\'message\''), html.indexOf('  // --- Search ---')),
    ].join('\n');
    const postMessage = vi.fn();
    const finishEdit = vi.fn();
    const window = { addEventListener: vi.fn() };
    const cell = {};
    const open = vm.runInNewContext(script + '\nopenJsonInTab', {
      window, pageRows, originalRows: pageRows, pkColumns: ['id'], pendingNewRows: new Map(),
      columnInfo: [], pendingSave: undefined, columns: [col], crypto: webcrypto, finishEdit,
      document: { querySelector: () => cell }, vscode: { postMessage },
    });
    const receive = window.addEventListener.mock.calls[0][1];
    open('{}', 0, col);
    const save = { ...postMessage.mock.calls[0][0], type: 'applyJsonEdit', newValue: { note: 'edited' } };
    receive({ data: save });
    expect(finishEdit).toHaveBeenCalledWith(cell, col, 0, save.newValue);

    pageRows[0] = { id: 601, payload: {} };
    open('{}', 0, col);
    receive({ data: save });
    expect(finishEdit).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'staleJsonEdit' });

    pageRows[0] = { payload: {} };
    open('{}', 0, col);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'editJsonInTab', json: '{}' });
  });

  it('keeps unsaved rows for retry and reloads only after a successful write', () => {
    const columns = [{ name: 'id', dataType: 'integer' }];
    const html = buildResultHtml(makeResult(columns, []), { connectionId: 'pg', tableName: 'items' });
    const script = [
      html.slice(html.indexOf('  document.getElementById(\'saveBtn\').addEventListener'), html.indexOf('  // --- Add / Delete Rows ---')),
      html.slice(html.indexOf('  window.addEventListener(\'message\''), html.indexOf('  // --- Search ---')),
    ].join('\n');
    const saveButton = { addEventListener: vi.fn() };
    const window = { addEventListener: vi.fn() };
    const postMessage = vi.fn();
    const reloadDisplayedRows = vi.fn();
    const rows = [{ id: 2 }, { id: 3 }, { id: 4 }];
    const originalRows = [{ id: 1 }, { id: '__DEFAULT__' }, { id: '__DEFAULT__' }];
    vm.runInNewContext(script, {
      columns, window, pageRows: rows, originalRows, pkColumns: ['id'],
      pendingEdits: new Map([['0', { rowIdx: 0, pkValues: { id: 1 }, changes: { id: 2 } }]]),
      pendingNewRows: new Map([['1', { values: rows[1] }], ['2', { values: rows[2] }]]),
      document: { getElementById: () => saveButton, querySelectorAll: () => [] }, vscode: { postMessage }, crypto: webcrypto,
      pendingSave: undefined, selectionRevision: 0, undoStack: [], reloadDisplayedRows,
      setSaving: vi.fn(), validateNewRows: () => [], highlightInvalidCells: vi.fn(),
      updateSaveButtons: vi.fn(), renderPage: vi.fn(),
    });
    const save = saveButton.addEventListener.mock.calls[0][1];
    const receive = window.addEventListener.mock.calls[0][1];
    save();
    save();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(rows.map(r => r.id)).toEqual([2, 3, 4]);
    const first = postMessage.mock.calls[0][0];
    receive({ data: { type: 'saveResult', id: first.id, result: { savedIndexes: [] } } });
    save();
    const second = postMessage.mock.calls[1][0];
    expect(second.inserts).toEqual(first.inserts);
    receive({ data: { type: 'saveResult', id: first.id, result: 'preview' } });
    receive({ data: { type: 'saveResult', id: second.id, result: { savedIndexes: [0] } } });
    save();
    const retry = postMessage.mock.calls[2][0];
    expect(retry.inserts).toEqual([first.inserts[1]]);
    expect(originalRows[1]).toEqual({ id: '__DEFAULT__' });
    expect(retry.edits[0].pkValues).toEqual({ id: 1 });
    expect(reloadDisplayedRows).not.toHaveBeenCalled();
    receive({ data: { type: 'saveResult', id: retry.id, result: { insertedRows: [] } } });
    expect(reloadDisplayedRows).toHaveBeenCalledOnce();
    expect(rows).toEqual([{ id: 2 }]);
    expect(originalRows[0]).toBeNull();
  });

  it('deletes only loaded rows using their original composite keys', () => {
    const columns = [{ name: 'id', dataType: 'integer' }, { name: 'part', dataType: 'text' }];
    const html = buildResultHtml(makeResult(columns, []), { connectionId: 'pg', tableName: 'items' });
    const script = html.slice(html.indexOf('  // --- Add / Delete Rows ---'), html.indexOf('  // --- JSON:'));
    const postMessage = vi.fn();
    const selectedCells = new Set(['0:0', '0:1']);
    const pkColumns = ['id', 'part'];
    const button = { classList: { toggle: vi.fn() }, addEventListener: vi.fn() };
    const send = vm.runInNewContext(script + '\nsendDeleteRows', {
      columns, selectedCells, pkColumns, IS_READONLY: false, IS_TABLE_MODE: true,
      vscode: { postMessage }, document: { getElementById: () => button },
      originalRows: [{ id: 0, part: 'a' }, { id: 1 }, { id: 8, part: 'b' }],
      pageRows: [{ id: 2, part: 'b' }, { id: 1 }, { id: 3, part: 'b' }],
      pendingNewRows: new Map([['2', {}]]),
    });
    send();
    expect(postMessage.mock.calls[0][0].rows).toEqual([{ id: 0, part: 'a' }]);
    selectedCells.add('1:0');
    send();
    selectedCells.delete('1:0');
    selectedCells.add('2:0');
    send();
    selectedCells.delete('2:0');
    pkColumns[1] = 'constructor';
    send();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('cannot delete or undo against a replacement row at the same position', () => {
    const columns = [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'text' }];
    const html = buildResultHtml(makeResult(columns, []), { connectionId: 'pg', tableName: 'items' });
    const script = [
      resultTypes(html),
      html.slice(html.indexOf('  function renderPage()'), html.indexOf('  function attachCellHandlers()')),
      html.slice(html.indexOf('  function performUndo()'), html.indexOf('  function performPaste(')),
      html.slice(html.indexOf('  function sendDeleteRows()'), html.indexOf('  document.getElementById(\'deleteRowBtn\').addEventListener')),
      html.slice(html.indexOf('  window.addEventListener(\'message\''), html.indexOf('  // --- Search ---')),
    ].join('\n');
    const buttons = { deleteRowBtn: { disabled: false }, footerDeleteRowBtn: { disabled: false } };
    const postMessage = vi.fn();
    const rows = [{ id: 101, name: 'second page' }];
    const state = {
      window: { addEventListener: vi.fn() }, vscode: { postMessage },
      document: { getElementById: (id: keyof typeof buttons) => buttons[id] ?? {} },
      searchTerm: '', pendingSave: undefined, selectedCells: new Set(['0:0']), selectionRevision: 0, anchorCell: { row: 0, col: 0 },
      undoStack: [{ type: 'edit', rowIdx: 0, colName: 'name', oldVal: 'first page' }],
      pendingEdits: new Map(), pendingNewRows: new Map(), pkColumns: ['id'],
      IS_TABLE_MODE: true, IS_MYSQL: false, IS_ESTIMATED_COUNT: false, IS_READONLY: false,
      columnInfo: [], isComplexValue: () => false, formatCell: String,
      _lastInsertedRows: [], pageSize: 100, currentPage: 0, widths: new Map(),
      dataTypeClass: vi.fn(), closeContextMenu: vi.fn(), renderHeader: vi.fn(),
      attachCellHandlers: vi.fn(), updateSaveButtons: vi.fn(), hideLoading: vi.fn(),
    };
    const actions = vm.runInNewContext(script + '\n({ sendDeleteRows, performUndo })', state);
    const receive = state.window.addEventListener.mock.calls[0][1];
    receive({ data: { type: 'updateData', rows, columns, currentPage: 1, rowCount: 101 } });
    actions.sendDeleteRows();
    actions.performUndo();
    expect(postMessage).not.toHaveBeenCalled();
    expect(rows[0].name).toBe('second page');
    expect(state.anchorCell).toBeNull();
    expect(buttons.deleteRowBtn.disabled).toBe(true);
    expect(buttons.footerDeleteRowBtn.disabled).toBe(true);
  });

  it('pages and sorts the displayed query without running or overwriting a draft', async () => {
    const query = 'SELECT id FROM items LIMIT 250';
    const html = buildResultHtml(makeResult([{ name: 'id', dataType: 'integer' }], []), {
      connectionId: 'pg', tableName: 'items', databaseType: 'postgresql', queryMode: true, query,
    });
    const script = [
      html.slice(html.indexOf('  async function handleSortClick'), html.indexOf('  // --- Editing ---')),
      html.slice(html.indexOf('  // --- Pagination'), html.indexOf('  document.getElementById(\'prevPage\').addEventListener')),
      html.slice(html.indexOf('  var queryInput ='), html.indexOf('  var queryRunBtn =')),
      '({ goPage, handleSortClick })',
    ].join('\n');
    const postMessage = vi.fn();
    const queryInput = { value: query };
    const { goPage, handleSortClick } = vm.runInNewContext(script, {
      columns: [{ name: 'id' }], sortColumns: [], pageSize: 100,
      currentPage: 0, totalPages: 3, IS_TABLE_MODE: true, IS_QUERY_MODE: true,
      IS_MYSQL: false, IS_MSSQL: false, confirmNavigation: () => true,
      document: { getElementById: () => queryInput },
      vscode: { postMessage }, showLoading: vi.fn(), updateQueryHighlight: vi.fn(),
    });
    const draft = 'SELECT id FROM items WHERE id > 700';
    queryInput.value = draft;
    await goPage(1);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'changePage', customQuery: query, orderBy: [], pageSize: 100, page: 1,
    });
    await handleSortClick(0, false);
    expect(queryInput.value).toBe(draft);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'runCustomQuery', query: 'SELECT id FROM items ORDER BY id ASC LIMIT 250', pageSize: 100,
    });
  });

  it('exports editor rows in memory even when a primary key enables table editing', async () => {
    const { commands } = await import('vscode');
    const manager = new ResultPanelManager({
      extensionPath: '/extension', workspaceState: { get: vi.fn() },
    } as unknown as import('vscode').ExtensionContext);
    const result = makeResult([{ name: 'id', dataType: 'integer' }], [{ id: 351 }]);
    manager.show(result, 'Editor', {
      queryMode: true, query: 'SELECT id FROM items WHERE id = 351',
      tableName: 'items', connectionId: 'pg', pkColumns: ['id'],
    });
    const [panel] = manager.getPanelsForTesting();
    const receive = vi.mocked(panel.webview.onDidReceiveMessage).mock.calls[0][0];
    const data = { format: 'json', columns: result.columns, rows: result.rows };
    await receive({ type: 'exportAllData', ...data });
    expect(commands.executeCommand).toHaveBeenCalledWith('viewstor.exportResults', data);
  });

  it('restores widths only in the original database and ignores malformed sizes', async () => {
    const store = new Map<string, unknown>();
    const context = {
      extensionPath: '/extension',
      workspaceState: { get: (key: string) => store.get(key), update: async (key: string, v: unknown) => store.set(key, v) },
    } as unknown as import('vscode').ExtensionContext;
    const show = (databaseName: string) => {
      const manager = new ResultPanelManager(context);
      manager.show(makeResult([{ name: 'id', dataType: 'integer' }], []), 'Items', {
        connectionId: 'pg', databaseName, tableName: 'items',
      });
      return manager.getPanelsForTesting()[0].webview;
    };
    const webview = show('first');
    const receive = vi.mocked(webview.onDidReceiveMessage).mock.calls[0][0];
    await receive({ type: 'columnWidths', widths: [['id', 173]] });
    await receive({ type: 'columnWidths', widths: [['id', -5]] });
    expect(show('first').html).toContain('[["id",173]]');
    expect(show('second').html).not.toContain('[["id",173]]');
  });

  it('loads the shared elements and preserves the selected page size and export choices', () => {
    const html = buildResultHtml(makeResult([{ name: 'id', dataType: 'integer' }], []), {
      connectionId: 'pg', tableName: 't', pageSize: 500,
    }, {
      tokensUri: '/tokens.css', codiconUri: '/codicon.css', resultPanelUri: '/result-panel.css',
      shellUri: '/shell.js', elementsUri: '/elements.js', cspSource: 'https://example.test',
    });
    expect(html).toContain('id="vscode-codicon-stylesheet"');
    // Validation and search backgrounds must take precedence over grid selection.
    const selection = html.indexOf('td.cell-selected');
    expect(selection).toBeGreaterThan(-1);
    expect(html.indexOf('href="/result-panel.css"')).toBeGreaterThan(selection);
    expect(html).toContain('type="module" src="/elements.js"');
    expect(html).toContain('<vscode-textfield id="searchInput"');
    expect(html).toContain('<vscode-button id="queryRun"');
    expect(html).toContain('<dialog id="unsaved"');
    expect(html).not.toMatch(/\b(?:confirm|alert)\(/);
    expect(html).toContain('<vscode-option value="500" selected>');
    const formats = html.split('id="exportFormat"')[1].split('</vscode-single-select>')[0];
    expect([...formats.matchAll(/<vscode-option value="([^"]+)"/g)].map(m => m[1]))
      .toEqual(['csv', 'tsv', 'csv-semicolon', 'json', 'markdown']);
  });
});
