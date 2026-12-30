import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const script = (name: string) =>
  fs.readFileSync(path.join(__dirname, '..', 'webview', 'scripts', name), 'utf8');

describe('shared copy menu', () => {
  const { ViewstorDataGrid: grid } = vm.runInNewContext(script('data-grid.js') + '\nwindow', { window: {} });

  it('copies each menu item in the advertised format', () => {
    const copy = vi.fn();
    const items = grid.buildCopyMenuItems((format: string) =>
      copy(grid.copyAsText(['name', 'id'], [['A,B', '42']], format)));
    for (const item of items) item.onClick();
    expect(copy.mock.calls.flat()).toEqual([
      'A,B\t42', '\'A,B\', 42', '"A,B", 42', 'name,id\n"A,B",42', 'name\tid\nA,B\t42',
      '| name | id  |\n|------|-----|\n| A,B  | 42  |', JSON.stringify([{ name: 'A,B', id: '42' }], null, 2),
    ]);
  });

  it('keeps pipes and line breaks inside Markdown headers and cells', () => {
    const headers = ['a|b', 'x\ny'];
    const rows = [['c|de', '1\r\n2'], ['\\|', '3\r4']];
    expect(grid.copyAsText(headers, rows, 'md')).toBe([
      '| a\\|b  | x<br>y |',
      '|-------|--------|',
      '| c\\|de | 1<br>2 |',
      '| \\\\\\|  | 3<br>4 |',
    ].join('\n'));
    expect(grid.copyAsText(headers, rows, 'tsv-header')).toBe('a|b\tx\ny\nc|de\t1\r\n2\n\\|\t3\r4');
  });

  it('quotes CSV headers, line breaks and double quotes', () => {
    expect(grid.copyAsText(['a,b'], [['a"b'], ['a\nb'], ['a\rb']], 'csv'))
      .toBe('"a,b"\n"a""b"\n"a\nb"\n"a\rb"');
  });

  it('preserves an unnamed Result column alongside a literal col0', () => {
    const text = grid.copyAsText(['', 'col0', '__proto__'], [['x', 'y', 'z']], 'json');
    expect(JSON.parse(text)).toEqual([{ '': 'x', col0: 'y', ['__proto__']: 'z' }]);
  });

  it('uses Result column types for numeric-looking text and booleans', () => {
    const text = grid.copyAsText(['code', 'flag', 'name', 'note'], [['012', 'true', 'a\'b', '']],
      'onerow-sq', (_: string, i: number) => i === 1);
    expect(text).toBe('\'012\', true, \'a\'\'b\', NULL');
  });
});

describe('Diff grid', () => {
  it('renders the initial comparison and clears stale selections on refresh', () => {
    const bodies = new Map(['leftTableBody', 'rightTableBody', 'schemaTableBody', 'objectsDiffContainer']
      .map(id => [id, { innerHTML: '' }] as const));
    const rowDiff = {
      allColumns: ['id'], matched: [], leftOnly: [], rightOnly: [{ id: 42 }],
      summary: { added: 1, removed: 0, changed: 0, unchanged: 0 },
    };
    const document = Object.assign(new EventTarget(), {
      getElementById: (id: string) => bodies.get(id),
      querySelector: () => null, querySelectorAll: () => [],
    });
    const window = Object.assign(new EventTarget(), {
      diffData: {
        rowDiff,
        schemaDiff: { commonColumns: [], leftOnlyColumns: [{ name: 'sku', dataType: 'text' }], rightOnlyColumns: [] },
        objectsDiff: { indexes: [{ name: 'by_sku', status: 'removed', left: { columns: ['sku'] } }] },
      },
    });
    const writeText = vi.fn();
    const context = vm.createContext({ document, window, navigator: { clipboard: { writeText } }, acquireVsCodeApi: () => ({}) });
    for (const file of ['sql-highlight.js', 'data-grid.js', 'grid-selection.js', 'diff-panel.js']) {
      vm.runInContext(script(file), context, { filename: file });
    }
    expect(bodies.get('leftTableBody')?.innerHTML).toContain('diff-cell-empty');
    expect(bodies.get('rightTableBody')?.innerHTML).toContain('42');
    expect(bodies.get('schemaTableBody')?.innerHTML).toContain('sku');
    expect(bodies.get('objectsDiffContainer')?.innerHTML).toContain('by_sku');

    const cell = {
      parentElement: { sectionRowIndex: 0 }, cellIndex: 0, textContent: '',
      classList: { add: vi.fn(), remove: vi.fn() },
      closest: () => table,
    };
    const table = { tBodies: [{ rows: [{ cells: [cell] }] }], querySelectorAll: () => [cell] };
    const click = () => {
      document.dispatchEvent(Object.assign(new Event('mousedown'), { button: 0 }));
      document.dispatchEvent(new Event('mouseup'));
    };
    Object.assign(document, { closest: (selector: string) => selector.includes('tbody td') ? cell : null });
    const copy = () => document.dispatchEvent(Object.assign(new Event('keydown'), { ctrlKey: true, code: 'KeyC' }));
    click();
    copy();
    expect(writeText).toHaveBeenCalledWith('');
    document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    copy();
    expect(writeText).toHaveBeenCalledTimes(1);
    click();
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'updateDiff', rowDiff: { ...rowDiff, rightOnly: [{ id: 73 }] } },
    }));
    expect(bodies.get('rightTableBody')?.innerHTML).toContain('73');
    copy();
    expect(writeText).toHaveBeenCalledTimes(1);
  });
});
