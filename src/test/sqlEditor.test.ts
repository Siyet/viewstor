import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { PostgreSQL, sql } from '@codemirror/lang-sql';
import { schemaWarnings } from '../webview/sql-editor';

const schema = new Map([['items', new Set(['id', 'stamp'])]]);

function warnings(doc: string) {
  const state = EditorState.create({ doc, extensions: [sql({ dialect: PostgreSQL })] });
  return schemaWarnings(state, schema).map(d => doc.slice(d.from, d.to));
}

describe('CodeMirror schema diagnostics', () => {
  it('checks qualified names and aliases in their own statement', () => {
    expect(warnings('SELECT i.bad, i.id FROM public.items AS i JOIN "public"."missing" x ON i.id=x.id'))
      .toEqual(['"missing"', 'bad']);
    expect(warnings('SELECT i.id FROM items i UNION ALL SELECT i.other FROM other_table i'))
      .toEqual(['other_table']);
    expect(warnings('SELECT i.id FROM items i; SELECT i.other FROM unrelated')).toEqual(['unrelated']);
  });

  it('distinguishes CTE names from missing tables in the CTE body', () => {
    expect(warnings('WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x<3) SELECT * FROM c'))
      .toEqual([]);
    expect(warnings('WITH picked AS (SELECT * FROM missing) SELECT * FROM picked')).toEqual(['missing']);
  });

  it('ignores text, comments, functions and non-query FROM clauses', () => {
    expect(warnings('SELECT \'from phantom\', extract(year from stamp), substring(name from pos) FROM items -- JOIN fake'))
      .toEqual([]);
    expect(warnings('SELECT * FROM generate_series(1, 2) /* FROM phantom */')).toEqual([]);
  });
});
