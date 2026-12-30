import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildErDiagramData } from '../er/erDataTransform';
import * as echarts from 'echarts';
import { expect, it } from 'vitest';

it('keeps ER cards on their graph anchors when panning and zooming', () => {
  const chart = echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 900, height: 600 });
  const listeners = new Map<string, (event: unknown) => void>();
  const target = {
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    clientWidth: 900, clientHeight: 600,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    classList: { add() {}, remove() {} },
  };
  let frame: (time: number) => void;
  const context = {
    performance: { now: () => 0 },
    requestAnimationFrame: (callback: typeof frame) => { frame = callback; return 1; },
    ...target,
    document: { addEventListener() {}, getElementById: () => target },
    acquireVsCodeApi: () => ({ postMessage() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    echarts: { ...echarts, init: () => chart },
  };
  try {
    const scripts = ['er-diagram-layout.js', 'er-diagram-panel.js'].map(file =>
      readFileSync(join(__dirname, '../webview/scripts', file), 'utf8'));
    runInNewContext(['window = globalThis', ...scripts].join(';\n'), context);
    const data = buildErDiagramData([
      { name: 'books', type: 'table' }, { name: 'book.authors', type: 'table' },
    ], [{
      name: 'author', sourceTable: 'books', targetTable: 'book.authors',
      sourceColumns: ['author_id'], targetColumns: ['id'],
    }]);
    listeners.get('message')!({ data: { type: 'setData', data } });

    type Node = { id: string; x: number; y: number };
    const [graph] = chart.getOption().series as { data: Node[]; links: unknown[] }[];
    expect(graph.links).toMatchObject([{ source: 'books', target: '"book.authors"' }]);
    const books = graph.data.find(node => node.id === 'books')!;
    const assertAnchored = () => {
      const elements = chart.getZr().storage.getDisplayList(true);
      const card = elements.find(el => el.type === 'rect' && Reflect.get(el, '__viewstorCardId') === 'books');
      expect(card).toBeDefined();
      const center = card!.transformCoordToGlobal(0, 0);
      const expected = chart.convertToPixel({ seriesIndex: 0 }, [books.x, books.y]);
      expect(center[0]).toBeCloseTo(expected[0]);
      expect(center[1]).toBeCloseTo(expected[1]);
      return center;
    };
    const before = assertAnchored();
    const mouse = { button: 1, preventDefault() {}, stopImmediatePropagation() {} };
    listeners.get('mousedown')!({ ...mouse, clientX: 10, clientY: 20 });
    listeners.get('mousemove')!({ ...mouse, clientX: 50, clientY: 35 });
    const after = assertAnchored();
    expect(after[0] - before[0]).toBeCloseTo(40);
    expect(after[1] - before[1]).toBeCloseTo(15);
    listeners.get('mouseup')!(mouse);
    listeners.get('wheel')!({ ...mouse, deltaY: -100, clientX: 0, clientY: 0 });
    frame!(16);
    expect(assertAnchored()[0]).toBeGreaterThan(after[0]);
  } finally {
    chart.dispose();
  }
});
