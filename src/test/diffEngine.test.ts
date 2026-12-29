import { describe, it, expect } from 'vitest';
import { stringifyCell, computeRowDiff, computeSchemaDiff, computeObjectsDiff, computeStatsDiff, formatStatValue, toggleFilter, exportDiffAsCsv, exportDiffAsJson, buildDefaultDiffQuery, isReadOnlyStatement,
  computeNWayRowDiff, computeNWaySchemaDiff, computeNWayStatsDiff, nwayToLegacyRowDiff,
} from '../diff/diffEngine';
import { DiffSource, DiffOptions, NWayDiffOptions } from '../diff/diffTypes';
import { ColumnInfo, TableStatistic, COMMON_STAT_KEYS } from '../types/schema';

// --- stringifyCell ---

describe('stringifyCell', () => {
  it('null returns NULL', () => {
    expect(stringifyCell(null)).toBe('NULL');
  });

  it('undefined returns NULL', () => {
    expect(stringifyCell(undefined)).toBe('NULL');
  });

  it('number returns string', () => {
    expect(stringifyCell(42)).toBe('42');
    expect(stringifyCell(3.14)).toBe('3.14');
    expect(stringifyCell(0)).toBe('0');
  });

  it('boolean returns string', () => {
    expect(stringifyCell(true)).toBe('true');
    expect(stringifyCell(false)).toBe('false');
  });

  it('string returns itself', () => {
    expect(stringifyCell('hello')).toBe('hello');
    expect(stringifyCell('')).toBe('');
  });

  it('object returns JSON', () => {
    expect(stringifyCell({ key: 'value' })).toBe('{"key":"value"}');
  });

  it('array returns JSON', () => {
    expect(stringifyCell([1, 2, 3])).toBe('[1,2,3]');
  });
});

// --- computeRowDiff ---

function makeSource(rows: Record<string, unknown>[], columns?: string[]): DiffSource {
  const colNames = columns || (rows.length > 0 ? Object.keys(rows[0]) : []);
  return {
    label: 'test',
    columns: colNames.map(name => ({ name, dataType: 'text' })),
    rows,
  };
}

function defaultOptions(keyColumns: string[], rowLimit = 10000): DiffOptions {
  return { keyColumns, rowLimit };
}

describe('computeRowDiff', () => {
  it('identical tables produce zero diffs (unchanged rows included in matched)', () => {
    const rows = [
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
    ];
    const result = computeRowDiff(makeSource(rows), makeSource(rows), defaultOptions(['id']));
    expect(result.matched).toHaveLength(2); // unchanged rows are in matched with changedColumns=[]
    expect(result.matched.every(m => m.changedColumns.length === 0)).toBe(true);
    expect(result.leftOnly).toHaveLength(0);
    expect(result.rightOnly).toHaveLength(0);
    expect(result.summary.unchanged).toBe(2);
    expect(result.summary.changed).toBe(0);
    expect(result.summary.added).toBe(0);
    expect(result.summary.removed).toBe(0);
  });

  it('detects added rows (only in right)', () => {
    const left = makeSource([{ id: 1, name: 'Alice' }]);
    const right = makeSource([{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.rightOnly).toHaveLength(1);
    expect(result.rightOnly[0]).toEqual({ id: 2, name: 'Bob' });
    expect(result.summary.added).toBe(1);
  });

  it('detects removed rows (only in left)', () => {
    const left = makeSource([{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }]);
    const right = makeSource([{ id: 1, name: 'Alice' }]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.leftOnly).toHaveLength(1);
    expect(result.leftOnly[0]).toEqual({ id: 2, name: 'Bob' });
    expect(result.summary.removed).toBe(1);
  });

  it('detects changed cells', () => {
    const left = makeSource([{ id: 1, name: 'Alice', email: 'old@test.com' }]);
    const right = makeSource([{ id: 1, name: 'Alice', email: 'new@test.com' }]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].changedColumns).toEqual(['email']);
    expect(result.matched[0].left.email).toBe('old@test.com');
    expect(result.matched[0].right.email).toBe('new@test.com');
    expect(result.summary.changed).toBe(1);
    expect(result.summary.unchanged).toBe(0);
  });

  it('handles composite key (multi-column PK)', () => {
    const left = makeSource([
      { org: 'A', user: 1, role: 'admin' },
      { org: 'A', user: 2, role: 'member' },
    ]);
    const right = makeSource([
      { org: 'A', user: 1, role: 'owner' },
      { org: 'A', user: 2, role: 'member' },
    ]);
    const result = computeRowDiff(left, right, defaultOptions(['org', 'user']));
    expect(result.matched).toHaveLength(2); // 1 changed + 1 unchanged
    const changed = result.matched.filter(m => m.changedColumns.length > 0);
    expect(changed).toHaveLength(1);
    expect(changed[0].changedColumns).toEqual(['role']);
    expect(result.summary.unchanged).toBe(1);
  });

  it('NULL in left vs non-NULL in right is a change', () => {
    const left = makeSource([{ id: 1, email: null }]);
    const right = makeSource([{ id: 1, email: 'test@x.com' }]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].changedColumns).toEqual(['email']);
  });

  it('NULL in both sides is not a change', () => {
    const left = makeSource([{ id: 1, email: null }]);
    const right = makeSource([{ id: 1, email: null }]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].changedColumns).toHaveLength(0);
    expect(result.summary.unchanged).toBe(1);
  });

  it('type coercion: integer 1 vs string "1" treated as equal', () => {
    const left = makeSource([{ id: 1, count: 42 }]);
    const right = makeSource([{ id: 1, count: '42' }]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.summary.unchanged).toBe(1);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].changedColumns).toHaveLength(0);
  });

  it('treats equivalent numeric representations from different drivers as equal', () => {
    const left: DiffSource = {
      label: 'PostgreSQL',
      columns: [
        { name: 'id', dataType: 'bigint' },
        { name: 'total_amount', dataType: 'numeric' },
      ],
      rows: [{ id: '14', total_amount: '716.90' }],
    };
    const right: DiffSource = {
      label: 'ClickHouse',
      columns: [
        { name: 'id', dataType: 'UInt64' },
        { name: 'total_amount', dataType: 'Decimal(38, 2)' },
      ],
      rows: [{ id: 14, total_amount: 716.9 }],
    };

    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.summary.unchanged).toBe(1);
    expect(result.matched[0].changedColumns).toEqual([]);
  });

  it('compares very large numeric strings exactly without Number precision loss', () => {
    const left: DiffSource = {
      label: 'PostgreSQL',
      columns: [{ name: 'id', dataType: 'numeric' }],
      rows: [{ id: '9007199254740992' }],
    };
    const right: DiffSource = {
      label: 'ClickHouse',
      columns: [{ name: 'id', dataType: 'Decimal(38, 0)' }],
      rows: [{ id: '9007199254740993' }],
    };

    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.summary.removed).toBe(1);
    expect(result.summary.added).toBe(1);
  });

  it('keeps text values with leading zeroes distinct from numeric-looking values', () => {
    const left: DiffSource = {
      label: 'left',
      columns: [{ name: 'id', dataType: 'text' }],
      rows: [{ id: '001' }],
    };
    const right: DiffSource = {
      label: 'right',
      columns: [{ name: 'id', dataType: 'varchar' }],
      rows: [{ id: 1 }],
    };

    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.summary.removed).toBe(1);
    expect(result.summary.added).toBe(1);
  });

  it('empty tables produce zero diffs', () => {
    const result = computeRowDiff(makeSource([]), makeSource([]), defaultOptions(['id']));
    expect(result.summary.total).toBe(0);
    expect(result.matched).toHaveLength(0);
    expect(result.leftOnly).toHaveLength(0);
    expect(result.rightOnly).toHaveLength(0);
  });

  it('left empty, right has rows = all added', () => {
    const right = makeSource([{ id: 1, name: 'Alice' }]);
    const result = computeRowDiff(makeSource([], ['id', 'name']), right, defaultOptions(['id']));
    expect(result.rightOnly).toHaveLength(1);
    expect(result.summary.added).toBe(1);
  });

  it('row limit truncation sets truncated flag', () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({ id: index, name: `user-${index}` }));
    const result = computeRowDiff(makeSource(rows), makeSource(rows), { keyColumns: ['id'], rowLimit: 10 });
    expect(result.truncated).toBe(true);
    expect(result.summary.unchanged).toBe(10);
  });

  it('no truncation when within limit', () => {
    const rows = [{ id: 1, name: 'Alice' }];
    const result = computeRowDiff(makeSource(rows), makeSource(rows), defaultOptions(['id']));
    expect(result.truncated).toBe(false);
  });

  it('columns present in one side but not the other', () => {
    const left = makeSource([{ id: 1, name: 'Alice' }], ['id', 'name']);
    const right = makeSource([{ id: 1, email: 'a@test.com' }], ['id', 'email']);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.allColumns).toContain('name');
    expect(result.allColumns).toContain('email');
    // name: Alice vs undefined (NULL), email: undefined (NULL) vs a@test.com
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].changedColumns).toContain('name');
    expect(result.matched[0].changedColumns).toContain('email');
  });

  it('compares only selected shared columns when table and view schemas differ', () => {
    const customers = makeSource([
      { id: 1, name: 'Alice', email: 'alice@example.com' },
      { id: 2, name: 'Bob', email: 'bob@example.com' },
    ], ['id', 'name', 'email']);
    const summary = makeSource([
      { id: 1, name: 'Alice', order_count: 3 },
      { id: 2, name: 'Bob', order_count: 5 },
    ], ['id', 'name', 'order_count']);

    const result = computeRowDiff(customers, summary, {
      keyColumns: ['id'],
      compareColumns: ['id', 'name'],
      rowLimit: 10000,
    });

    expect(result.allColumns).toEqual(['id', 'name']);
    expect(result.summary).toMatchObject({ unchanged: 2, changed: 0, added: 0, removed: 0 });
    expect(result.matched.every(row => row.changedColumns.length === 0)).toBe(true);
  });

  it('compares explicitly mapped columns with different names', () => {
    const left = makeSource([{ id: 1, lifetime_value: '716.90' }], ['id', 'lifetime_value']);
    left.columns[1].dataType = 'numeric';
    const right = makeSource([{ id: 1, total_value: 716.9 }], ['id', 'total_value']);
    right.columns[1].dataType = 'Decimal(12, 2)';

    const result = computeRowDiff(left, right, {
      keyColumns: ['id'],
      columnMappings: [
        { label: 'id', left: 'id', right: 'id' },
        { label: 'lifetime_value ↔ total_value', left: 'lifetime_value', right: 'total_value' },
      ],
      rowLimit: 10000,
    });

    expect(result.allColumns).toEqual(['id', 'lifetime_value ↔ total_value']);
    expect(result.summary.unchanged).toBe(1);
    expect(result.matched[0].left['lifetime_value ↔ total_value']).toBe('716.90');
    expect(result.matched[0].right['lifetime_value ↔ total_value']).toBe(716.9);
  });

  it('treats PostgreSQL booleans and SQLite integer flags as equal', () => {
    const postgres: DiffSource = {
      label: 'PostgreSQL',
      columns: [
        { name: 'id', dataType: 'bigint' },
        { name: 'active', dataType: 'boolean' },
      ],
      rows: [{ id: 1, active: true }, { id: 2, active: false }],
    };
    const sqlite: DiffSource = {
      label: 'SQLite',
      columns: [
        { name: 'id', dataType: 'INTEGER' },
        { name: 'active', dataType: 'INTEGER' },
      ],
      rows: [{ id: 1, active: 1 }, { id: 2, active: 0 }],
    };

    const result = computeRowDiff(postgres, sqlite, defaultOptions(['id']));

    expect(result.summary).toMatchObject({ unchanged: 2, changed: 0 });
    expect(result.matched.every(row => row.changedColumns.length === 0)).toBe(true);
  });

  it('does not coerce arbitrary integer and text values to booleans', () => {
    const left: DiffSource = {
      label: 'left',
      columns: [{ name: 'id', dataType: 'integer' }, { name: 'value', dataType: 'integer' }],
      rows: [{ id: 1, value: 1 }],
    };
    const right: DiffSource = {
      label: 'right',
      columns: [{ name: 'id', dataType: 'integer' }, { name: 'value', dataType: 'text' }],
      rows: [{ id: 1, value: true }],
    };

    expect(computeRowDiff(left, right, defaultOptions(['id'])).summary.changed).toBe(1);
  });

  it('treats PostgreSQL timestamps and equivalent SQLite UTC text as equal', () => {
    const postgres: DiffSource = {
      label: 'PostgreSQL',
      columns: [{ name: 'id', dataType: 'bigint' }, { name: 'created_at', dataType: 'timestamptz' }],
      rows: [{ id: 1, created_at: new Date('2026-01-01T01:00:00.000Z') }],
    };
    const sqlite: DiffSource = {
      label: 'SQLite',
      columns: [{ name: 'id', dataType: 'INTEGER' }, { name: 'created_at', dataType: 'TEXT' }],
      rows: [{ id: 1, created_at: '2026-01-01 01:00:00' }],
    };

    expect(computeRowDiff(postgres, sqlite, defaultOptions(['id'])).summary.unchanged).toBe(1);
  });

  it('keeps genuinely different temporal values distinct', () => {
    const left: DiffSource = {
      label: 'left',
      columns: [{ name: 'id', dataType: 'integer' }, { name: 'created_at', dataType: 'timestamp' }],
      rows: [{ id: 1, created_at: '2026-01-01 01:00:00' }],
    };
    const right: DiffSource = {
      label: 'right',
      columns: [{ name: 'id', dataType: 'integer' }, { name: 'created_at', dataType: 'text' }],
      rows: [{ id: 1, created_at: '2026-01-01 02:00:00' }],
    };

    expect(computeRowDiff(left, right, defaultOptions(['id'])).summary.changed).toBe(1);
  });

  it('duplicate keys: last occurrence wins', () => {
    const left = makeSource([{ id: 1, name: 'First' }, { id: 1, name: 'Second' }]);
    const right = makeSource([{ id: 1, name: 'Second' }]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    // Left iterates both rows with key=1, but right has only one
    // First left row matches, second left row also matches (same key)
    // Both get compared against the same right row
    expect(result.summary.unchanged + result.summary.changed + result.summary.removed).toBeGreaterThan(0);
  });

  it('allColumns includes columns from both sides', () => {
    const left = makeSource([{ id: 1, colA: 'a' }], ['id', 'colA']);
    const right = makeSource([{ id: 1, colB: 'b' }], ['id', 'colB']);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.allColumns).toEqual(expect.arrayContaining(['id', 'colA', 'colB']));
  });

  it('mixed scenario: add + remove + change + unchanged', () => {
    const left = makeSource([
      { id: 1, name: 'Alice', score: 90 },
      { id: 2, name: 'Bob', score: 80 },
      { id: 3, name: 'Carol', score: 70 },
    ]);
    const right = makeSource([
      { id: 1, name: 'Alice', score: 90 },    // unchanged
      { id: 2, name: 'Bob', score: 85 },       // changed
      { id: 4, name: 'Dave', score: 60 },      // added
    ]);
    const result = computeRowDiff(left, right, defaultOptions(['id']));
    expect(result.summary.unchanged).toBe(1);
    expect(result.summary.changed).toBe(1);
    expect(result.summary.removed).toBe(1);
    expect(result.summary.added).toBe(1);
    // matched[0] = Alice (unchanged), matched[1] = Bob (changed)
    const changed = result.matched.filter(m => m.changedColumns.length > 0);
    expect(changed).toHaveLength(1);
    expect(changed[0].changedColumns).toEqual(['score']);
    expect(result.leftOnly[0].id).toBe(3);
    expect(result.rightOnly[0].id).toBe(4);
  });
});

// --- computeSchemaDiff ---

function makeColumnInfo(name: string, dataType: string, nullable = true, isPrimaryKey = false): ColumnInfo {
  return { name, dataType, nullable, isPrimaryKey };
}

describe('computeSchemaDiff', () => {
  it('identical schemas produce no diffs', () => {
    const columns = [
      makeColumnInfo('id', 'integer', false, true),
      makeColumnInfo('name', 'text', true, false),
    ];
    const result = computeSchemaDiff(columns, columns);
    expect(result.leftOnlyColumns).toHaveLength(0);
    expect(result.rightOnlyColumns).toHaveLength(0);
    expect(result.commonColumns).toHaveLength(2);
    expect(result.commonColumns.every(c => !c.typeDiffers && !c.nullableDiffers && !c.pkDiffers)).toBe(true);
  });

  it('detects column only in left', () => {
    const left = [makeColumnInfo('id', 'integer'), makeColumnInfo('email', 'text')];
    const right = [makeColumnInfo('id', 'integer')];
    const result = computeSchemaDiff(left, right);
    expect(result.leftOnlyColumns).toHaveLength(1);
    expect(result.leftOnlyColumns[0].name).toBe('email');
    expect(result.rightOnlyColumns).toHaveLength(0);
  });

  it('detects column only in right', () => {
    const left = [makeColumnInfo('id', 'integer')];
    const right = [makeColumnInfo('id', 'integer'), makeColumnInfo('phone', 'varchar')];
    const result = computeSchemaDiff(left, right);
    expect(result.rightOnlyColumns).toHaveLength(1);
    expect(result.rightOnlyColumns[0].name).toBe('phone');
  });

  it('detects type difference', () => {
    const left = [makeColumnInfo('name', 'varchar(50)')];
    const right = [makeColumnInfo('name', 'text')];
    const result = computeSchemaDiff(left, right);
    expect(result.commonColumns).toHaveLength(1);
    expect(result.commonColumns[0].typeDiffers).toBe(true);
    expect(result.commonColumns[0].leftType).toBe('varchar(50)');
    expect(result.commonColumns[0].rightType).toBe('text');
  });

  it('detects nullable difference', () => {
    const left = [makeColumnInfo('email', 'text', true)];
    const right = [makeColumnInfo('email', 'text', false)];
    const result = computeSchemaDiff(left, right);
    expect(result.commonColumns[0].nullableDiffers).toBe(true);
  });

  it('detects PK difference', () => {
    const left = [makeColumnInfo('id', 'integer', false, true)];
    const right = [makeColumnInfo('id', 'integer', false, false)];
    const result = computeSchemaDiff(left, right);
    expect(result.commonColumns[0].pkDiffers).toBe(true);
  });

  it('handles empty schemas', () => {
    const result = computeSchemaDiff([], []);
    expect(result.leftOnlyColumns).toHaveLength(0);
    expect(result.rightOnlyColumns).toHaveLength(0);
    expect(result.commonColumns).toHaveLength(0);
  });
});

// --- computeObjectsDiff ---

describe('computeObjectsDiff', () => {
  it('identical indexes produce same status', () => {
    const objects = {
      indexes: [{ name: 'idx_name', columns: ['name'], unique: false, type: 'btree' }],
      constraints: [], triggers: [], sequences: [],
    };
    const result = computeObjectsDiff(objects, objects);
    expect(result.indexes).toHaveLength(1);
    expect(result.indexes[0].status).toBe('same');
  });

  it('detects added index', () => {
    const left = { indexes: [], constraints: [], triggers: [], sequences: [] };
    const right = {
      indexes: [{ name: 'idx_new', columns: ['email'], unique: true, type: 'btree' }],
      constraints: [], triggers: [], sequences: [],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.indexes).toHaveLength(1);
    expect(result.indexes[0].status).toBe('added');
    expect(result.indexes[0].name).toBe('idx_new');
  });

  it('detects removed index', () => {
    const left = {
      indexes: [{ name: 'idx_old', columns: ['name'], unique: false }],
      constraints: [], triggers: [], sequences: [],
    };
    const right = { indexes: [], constraints: [], triggers: [], sequences: [] };
    const result = computeObjectsDiff(left, right);
    expect(result.indexes).toHaveLength(1);
    expect(result.indexes[0].status).toBe('removed');
  });

  it('detects index column change', () => {
    const left = {
      indexes: [{ name: 'idx_x', columns: ['a', 'b'], unique: false }],
      constraints: [], triggers: [], sequences: [],
    };
    const right = {
      indexes: [{ name: 'idx_x', columns: ['a', 'c'], unique: false }],
      constraints: [], triggers: [], sequences: [],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.indexes[0].status).toBe('differs');
    expect(result.indexes[0].differences).toBeDefined();
  });

  it('detects constraint type change', () => {
    const left = {
      indexes: [], triggers: [], sequences: [],
      constraints: [{ name: 'pk_id', type: 'PRIMARY KEY' as const, columns: ['id'] }],
    };
    const right = {
      indexes: [], triggers: [], sequences: [],
      constraints: [{ name: 'pk_id', type: 'UNIQUE' as const, columns: ['id'] }],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.constraints[0].status).toBe('differs');
  });

  it('detects added trigger', () => {
    const left = { indexes: [], constraints: [], triggers: [], sequences: [] };
    const right = {
      indexes: [], constraints: [], sequences: [],
      triggers: [{ name: 'trg_audit', timing: 'AFTER', events: 'INSERT', definition: 'audit_fn' }],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.triggers).toHaveLength(1);
    expect(result.triggers[0].status).toBe('added');
  });

  it('detects sequence increment change', () => {
    const left = {
      indexes: [], constraints: [], triggers: [],
      sequences: [{ name: 'seq_id', startValue: 1, increment: 1 }],
    };
    const right = {
      indexes: [], constraints: [], triggers: [],
      sequences: [{ name: 'seq_id', startValue: 1, increment: 10 }],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.sequences[0].status).toBe('differs');
  });

  it('handles undefined inputs gracefully', () => {
    const result = computeObjectsDiff(undefined, undefined);
    expect(result.indexes).toHaveLength(0);
    expect(result.constraints).toHaveLength(0);
    expect(result.triggers).toHaveLength(0);
    expect(result.sequences).toHaveLength(0);
  });

  it('index with predicate (partial index): left has predicate, right does not', () => {
    const left = {
      indexes: [{ name: 'idx_active', columns: ['email'], unique: false, type: 'btree', predicate: 'active = true' }],
      constraints: [], triggers: [], sequences: [],
    };
    const right = {
      indexes: [{ name: 'idx_active', columns: ['email'], unique: false, type: 'btree' }],
      constraints: [], triggers: [], sequences: [],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.indexes).toHaveLength(1);
    expect(result.indexes[0].status).toBe('differs');
    expect(result.indexes[0].differences).toBeDefined();
    expect(result.indexes[0].differences!.some(d => d.includes('predicate'))).toBe(true);
    // Left detail should include WHERE clause
    expect(result.indexes[0].leftDetail).toContain('WHERE active = true');
  });

  it('constraint FK with different ON DELETE actions', () => {
    const left = {
      indexes: [], triggers: [], sequences: [],
      constraints: [{
        name: 'fk_order_user',
        type: 'FOREIGN KEY' as const,
        columns: ['user_id'],
        referencedTable: 'public.users',
        onDelete: 'CASCADE',
      }],
    };
    const right = {
      indexes: [], triggers: [], sequences: [],
      constraints: [{
        name: 'fk_order_user',
        type: 'FOREIGN KEY' as const,
        columns: ['user_id'],
        referencedTable: 'public.users',
        onDelete: 'SET NULL',
      }],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.constraints).toHaveLength(1);
    expect(result.constraints[0].status).toBe('differs');
    expect(result.constraints[0].differences).toBeDefined();
    expect(result.constraints[0].differences!.some(d => d.includes('onDelete'))).toBe(true);
    expect(result.constraints[0].differences!.some(d => d.includes('CASCADE') && d.includes('SET NULL'))).toBe(true);
  });

  it('trigger timing change: BEFORE -> AFTER', () => {
    const left = {
      indexes: [], constraints: [], sequences: [],
      triggers: [{ name: 'trg_audit', timing: 'BEFORE', events: 'INSERT', definition: 'audit_fn()' }],
    };
    const right = {
      indexes: [], constraints: [], sequences: [],
      triggers: [{ name: 'trg_audit', timing: 'AFTER', events: 'INSERT', definition: 'audit_fn()' }],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.triggers).toHaveLength(1);
    expect(result.triggers[0].status).toBe('differs');
    expect(result.triggers[0].differences).toBeDefined();
    expect(result.triggers[0].differences!.some(d => d.includes('timing'))).toBe(true);
    expect(result.triggers[0].differences!.some(d => d.includes('BEFORE') && d.includes('AFTER'))).toBe(true);
  });

  it('mixed: indexes + constraints + triggers all at once', () => {
    const left = {
      indexes: [
        { name: 'idx_a', columns: ['a'], unique: false },
        { name: 'idx_b', columns: ['b'], unique: true },
      ],
      constraints: [
        { name: 'pk_id', type: 'PRIMARY KEY' as const, columns: ['id'] },
      ],
      triggers: [
        { name: 'trg_log', timing: 'AFTER', events: 'UPDATE', definition: 'log_fn()' },
      ],
      sequences: [],
    };
    const right = {
      indexes: [
        { name: 'idx_a', columns: ['a', 'c'], unique: false }, // changed
        { name: 'idx_c', columns: ['c'], unique: false },      // added
      ],
      constraints: [
        { name: 'pk_id', type: 'PRIMARY KEY' as const, columns: ['id'] }, // same
        { name: 'uq_email', type: 'UNIQUE' as const, columns: ['email'] }, // added
      ],
      triggers: [], // trg_log removed
      sequences: [],
    };
    const result = computeObjectsDiff(left, right);

    // Indexes: idx_a differs, idx_b removed, idx_c added
    expect(result.indexes).toHaveLength(3);
    const idxA = result.indexes.find(i => i.name === 'idx_a');
    const idxB = result.indexes.find(i => i.name === 'idx_b');
    const idxC = result.indexes.find(i => i.name === 'idx_c');
    expect(idxA!.status).toBe('differs');
    expect(idxB!.status).toBe('removed');
    expect(idxC!.status).toBe('added');

    // Constraints: pk_id same, uq_email added
    expect(result.constraints).toHaveLength(2);
    const pkId = result.constraints.find(c => c.name === 'pk_id');
    const uqEmail = result.constraints.find(c => c.name === 'uq_email');
    expect(pkId!.status).toBe('same');
    expect(uqEmail!.status).toBe('added');

    // Triggers: trg_log removed
    expect(result.triggers).toHaveLength(1);
    expect(result.triggers[0].status).toBe('removed');
    expect(result.triggers[0].name).toBe('trg_log');

    // Sequences: empty on both sides
    expect(result.sequences).toHaveLength(0);
  });

  it('large number of indexes: 20 indexes, 2 differ, 3 added, 1 removed', () => {
    // 17 shared indexes (15 same + 2 differ) + 1 left-only + 3 right-only = 20 left, 20 right
    const sharedIndexes = Array.from({ length: 15 }, (_, index) => ({
      name: `idx_shared_${index}`,
      columns: [`col_${index}`],
      unique: false,
      type: 'btree',
    }));

    const leftOnly = { name: 'idx_removed', columns: ['old_col'], unique: false, type: 'btree' };
    const differLeft1 = { name: 'idx_diff_1', columns: ['a'], unique: false, type: 'btree' };
    const differLeft2 = { name: 'idx_diff_2', columns: ['b'], unique: true, type: 'btree' };
    const differRight1 = { name: 'idx_diff_1', columns: ['a', 'x'], unique: false, type: 'btree' };
    const differRight2 = { name: 'idx_diff_2', columns: ['b'], unique: false, type: 'btree' }; // unique changed

    const rightAdded = Array.from({ length: 3 }, (_, index) => ({
      name: `idx_new_${index}`,
      columns: [`new_col_${index}`],
      unique: false,
      type: 'btree',
    }));

    const left = {
      indexes: [...sharedIndexes, leftOnly, differLeft1, differLeft2],
      constraints: [], triggers: [], sequences: [],
    };
    const right = {
      indexes: [...sharedIndexes, differRight1, differRight2, ...rightAdded],
      constraints: [], triggers: [], sequences: [],
    };

    const result = computeObjectsDiff(left, right);

    const same = result.indexes.filter(i => i.status === 'same');
    const differs = result.indexes.filter(i => i.status === 'differs');
    const added = result.indexes.filter(i => i.status === 'added');
    const removed = result.indexes.filter(i => i.status === 'removed');

    expect(same).toHaveLength(15);
    expect(differs).toHaveLength(2);
    expect(added).toHaveLength(3);
    expect(removed).toHaveLength(1);
    expect(result.indexes).toHaveLength(21); // 15 + 2 + 3 + 1
  });

  it('index with empty string name does not crash', () => {
    const left = {
      indexes: [{ name: '', columns: ['a'], unique: false }],
      constraints: [], triggers: [], sequences: [],
    };
    const right = {
      indexes: [{ name: '', columns: ['a'], unique: false }],
      constraints: [], triggers: [], sequences: [],
    };
    const result = computeObjectsDiff(left, right);
    expect(result.indexes).toHaveLength(1);
    expect(result.indexes[0].name).toBe('');
    expect(result.indexes[0].status).toBe('same');
  });
});

// --- exportDiffAsCsv ---

describe('exportDiffAsCsv', () => {
  it('exports added/removed/changed rows with status column', () => {
    const left = makeSource([
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
    ]);
    const right = makeSource([
      { id: 1, name: 'Alicia' },
      { id: 3, name: 'Carol' },
    ]);
    const diff = computeRowDiff(left, right, defaultOptions(['id']));
    const csv = exportDiffAsCsv(diff, ['id']);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('_diff_status,id,name');
    expect(lines.some(line => line.startsWith('removed'))).toBe(true);
    expect(lines.some(line => line.startsWith('changed'))).toBe(true);
    expect(lines.some(line => line.startsWith('added'))).toBe(true);
  });

  it('escapes values with commas and quotes', () => {
    const left = makeSource([{ id: 1, note: 'hello, "world"' }]);
    const right = makeSource([{ id: 2, note: 'simple' }]);
    const diff = computeRowDiff(left, right, defaultOptions(['id']));
    const csv = exportDiffAsCsv(diff, ['id']);
    expect(csv).toContain('"hello, ""world"""');
  });
});

// --- exportDiffAsJson ---

describe('exportDiffAsJson', () => {
  it('produces valid JSON with summary and diff sections', () => {
    const left = makeSource([{ id: 1, name: 'Alice' }]);
    const right = makeSource([{ id: 1, name: 'Alicia' }, { id: 2, name: 'Bob' }]);
    const diff = computeRowDiff(left, right, defaultOptions(['id']));
    const json = exportDiffAsJson(diff);
    const parsed = JSON.parse(json);
    expect(parsed.summary.changed).toBe(1);
    expect(parsed.summary.added).toBe(1);
    expect(parsed.changed).toHaveLength(1);
    expect(parsed.added).toHaveLength(1);
    expect(parsed.removed).toHaveLength(0);
  });
});

// --- computeStatsDiff ---

describe('computeStatsDiff', () => {
  const leftStats: TableStatistic[] = [
    { key: 'row_count', label: 'Row count', value: 1000, unit: 'count' },
    { key: 'table_size', label: 'Table size', value: 1024, unit: 'bytes' },
    { key: 'dead_tuples', label: 'Dead tuples', value: 10, unit: 'count', badWhen: 'higher' },
    { key: 'last_vacuum', label: 'Last vacuum', value: '2026-01-01T00:00:00Z', unit: 'date' },
  ];

  it('marks matching values as same', () => {
    const result = computeStatsDiff(leftStats, leftStats);
    for (const item of result.items) {
      expect(item.status).toBe('same');
    }
  });

  it('computes numeric delta and percent', () => {
    const rightStats: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 1500, unit: 'count' },
      { key: 'table_size', label: 'Table size', value: 2048, unit: 'bytes' },
    ];
    const result = computeStatsDiff(leftStats.slice(0, 2), rightStats);
    const rowCountItem = result.items.find(item => item.key === 'row_count')!;
    expect(rowCountItem.delta).toBe(500);
    expect(rowCountItem.deltaPercent).toBe(50);
    expect(rowCountItem.status).toBe('differs');
  });

  it('handles left being 0 (no percent delta)', () => {
    const left: TableStatistic[] = [{ key: 'idx_scan', label: 'Index scans', value: 0, unit: 'count' }];
    const right: TableStatistic[] = [{ key: 'idx_scan', label: 'Index scans', value: 100, unit: 'count' }];
    const result = computeStatsDiff(left, right);
    expect(result.items[0].delta).toBe(100);
    expect(result.items[0].deltaPercent).toBeUndefined();
  });

  it('marks left-only and right-only items', () => {
    const left: TableStatistic[] = [{ key: 'pg_only', label: 'PG only', value: 1, unit: 'count' }];
    const right: TableStatistic[] = [{ key: 'ch_only', label: 'CH only', value: 1, unit: 'count' }];
    const result = computeStatsDiff(left, right);
    const pgOnly = result.items.find(item => item.key === 'pg_only')!;
    const chOnly = result.items.find(item => item.key === 'ch_only')!;
    expect(pgOnly.status).toBe('leftOnly');
    expect(pgOnly.rightValue).toBeNull();
    expect(chOnly.status).toBe('rightOnly');
    expect(chOnly.leftValue).toBeNull();
  });

  it('both values null → missing', () => {
    const left: TableStatistic[] = [{ key: 'x', label: 'X', value: null, unit: 'count' }];
    const right: TableStatistic[] = [{ key: 'x', label: 'X', value: null, unit: 'count' }];
    const result = computeStatsDiff(left, right);
    expect(result.items[0].status).toBe('missing');
  });

  it('preserves badWhen for coloring', () => {
    const result = computeStatsDiff(leftStats, leftStats.map(stat =>
      stat.key === 'dead_tuples' ? { ...stat, value: 200 } : stat
    ));
    const dead = result.items.find(item => item.key === 'dead_tuples')!;
    expect(dead.badWhen).toBe('higher');
    expect(dead.delta).toBe(190);
  });

  it('preserves order of left items and appends right-only at end', () => {
    const left: TableStatistic[] = [
      { key: 'a', label: 'A', value: 1, unit: 'count' },
      { key: 'b', label: 'B', value: 2, unit: 'count' },
    ];
    const right: TableStatistic[] = [
      { key: 'b', label: 'B', value: 2, unit: 'count' },
      { key: 'c', label: 'C', value: 3, unit: 'count' },
    ];
    const result = computeStatsDiff(left, right);
    expect(result.items.map(item => item.key)).toEqual(['a', 'b', 'c']);
  });

  it('handles undefined inputs', () => {
    expect(computeStatsDiff(undefined, undefined).items).toEqual([]);
    expect(computeStatsDiff(leftStats, undefined).items).toHaveLength(leftStats.length);
    expect(computeStatsDiff(undefined, leftStats).items).toHaveLength(leftStats.length);
  });

  it('string values compared as strings (no delta)', () => {
    const left: TableStatistic[] = [{ key: 'engine', label: 'Engine', value: 'MergeTree', unit: 'text' }];
    const right: TableStatistic[] = [{ key: 'engine', label: 'Engine', value: 'ReplacingMergeTree', unit: 'text' }];
    const result = computeStatsDiff(left, right);
    expect(result.items[0].status).toBe('differs');
    expect(result.items[0].delta).toBeUndefined();
  });

  // ---- Cross-type comparison (#74): intersect metric keys, count hidden per-side ----

  describe('cross-type mode', () => {
    const comparableMetrics = new Map([
      ['row_count', { label: 'Row count', unit: 'count' as const }],
      ['total_size', { label: 'Total size', unit: 'bytes' as const }],
    ]);
    const pgStats: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 1000, unit: 'count' },
      { key: 'total_size', label: 'Total size', value: 1024, unit: 'bytes' },
      { key: 'dead_tuples', label: 'Dead tuples', value: 10, unit: 'count', badWhen: 'higher' },
      { key: 'last_vacuum', label: 'Last vacuum', value: '2026-01-01T00:00:00Z', unit: 'date' },
      { key: 'autovacuum_count', label: 'Autovacuums', value: 5, unit: 'count' },
    ];
    const chStats: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 1500, unit: 'count' },
      { key: 'total_size', label: 'Total size', value: 2048, unit: 'bytes' },
      { key: 'parts_count', label: 'Parts', value: 12, unit: 'count' },
      { key: 'compressed_size', label: 'Compressed size', value: 512, unit: 'bytes' },
    ];

    it('defines the normalized driver presence contract independently of comparability', () => {
      expect(COMMON_STAT_KEYS).toEqual(['row_count', 'total_size', 'last_modified']);
      const result = computeStatsDiff(pgStats, chStats, { crossType: true });
      expect(result.items.map(item => item.key)).toEqual(['row_count']);
      expect(result.items.some(item => item.key === 'total_size')).toBe(false);
    });

    it('restricts items to the intersection of keys', () => {
      const result = computeStatsDiff(pgStats, chStats, { crossType: true, comparableMetrics });
      expect(result.items.map(i => i.key)).toEqual(['row_count', 'total_size']);
    });

    it('reports hidden per-side counts in summary', () => {
      const result = computeStatsDiff(pgStats, chStats, { crossType: true, comparableMetrics });
      expect(result.summary.crossType).toBe(true);
      expect(result.summary.leftHiddenCount).toBe(3); // dead_tuples, last_vacuum, autovacuum_count
      expect(result.summary.rightHiddenCount).toBe(2); // parts_count, compressed_size
    });

    it('still computes delta/deltaPercent for common numeric metrics', () => {
      const result = computeStatsDiff(pgStats, chStats, { crossType: true, comparableMetrics });
      const rowCount = result.items.find(i => i.key === 'row_count')!;
      expect(rowCount.delta).toBe(500);
      expect(rowCount.deltaPercent).toBe(50);
      expect(rowCount.status).toBe('differs');
    });

    it('never emits leftOnly/rightOnly statuses in cross-type mode', () => {
      const result = computeStatsDiff(pgStats, chStats, { crossType: true, comparableMetrics });
      for (const item of result.items) {
        expect(item.status).not.toBe('leftOnly');
        expect(item.status).not.toBe('rightOnly');
      }
    });

    it('same-type mode (default) keeps existing union behaviour', () => {
      const result = computeStatsDiff(pgStats, chStats);
      expect(result.summary.crossType).toBe(false);
      expect(result.summary.leftHiddenCount).toBe(0);
      expect(result.summary.rightHiddenCount).toBe(0);
      // Union order: pg keys first, then ch-only keys.
      expect(result.items.map(i => i.key)).toEqual([
        'row_count', 'total_size', 'dead_tuples', 'last_vacuum', 'autovacuum_count',
        'parts_count', 'compressed_size',
      ]);
      expect(result.items.find(i => i.key === 'dead_tuples')!.status).toBe('leftOnly');
      expect(result.items.find(i => i.key === 'parts_count')!.status).toBe('rightOnly');
    });

    it('explicit crossType:false behaves like default (union)', () => {
      const a = computeStatsDiff(pgStats, chStats);
      const b = computeStatsDiff(pgStats, chStats, { crossType: false });
      expect(b.items.map(i => i.key)).toEqual(a.items.map(i => i.key));
      expect(b.summary.crossType).toBe(false);
    });

    it('empty intersection → items empty, both counts populated', () => {
      const left: TableStatistic[] = [{ key: 'pg_only', label: 'PG only', value: 1, unit: 'count' }];
      const right: TableStatistic[] = [{ key: 'ch_only', label: 'CH only', value: 1, unit: 'count' }];
      const result = computeStatsDiff(left, right, {
        crossType: true,
        comparableMetrics: new Map(),
      });
      expect(result.items).toEqual([]);
      expect(result.summary.leftHiddenCount).toBe(1);
      expect(result.summary.rightHiddenCount).toBe(1);
    });

    it('full intersection → zero hidden counts', () => {
      const result = computeStatsDiff(pgStats.slice(0, 2), chStats.slice(0, 2), { crossType: true, comparableMetrics });
      expect(result.items).toHaveLength(2);
      expect(result.summary.leftHiddenCount).toBe(0);
      expect(result.summary.rightHiddenCount).toBe(0);
    });

    it('handles undefined inputs in cross-type mode', () => {
      const onlyRight = computeStatsDiff(undefined, chStats, { crossType: true, comparableMetrics });
      expect(onlyRight.items).toEqual([]);
      expect(onlyRight.summary.leftHiddenCount).toBe(0);
      expect(onlyRight.summary.rightHiddenCount).toBe(chStats.length);

      const onlyLeft = computeStatsDiff(pgStats, undefined, { crossType: true, comparableMetrics });
      expect(onlyLeft.items).toEqual([]);
      expect(onlyLeft.summary.leftHiddenCount).toBe(pgStats.length);
      expect(onlyLeft.summary.rightHiddenCount).toBe(0);
    });

    it('uses an explicit semantic allowlist instead of trusting raw key collisions', () => {
      const result = computeStatsDiff(pgStats, chStats, {
        crossType: true,
        comparableMetrics: new Map([['row_count', { label: 'Comparable row count', unit: 'count' }]]),
      });
      expect(result.items.map(item => item.key)).toEqual(['row_count']);
      expect(result.summary.leftHiddenCount).toBe(4);
      expect(result.summary.rightHiddenCount).toBe(3);
      expect(result.items[0].label).toBe('Comparable row count');
    });

    it('rejects a shared key whose units differ', () => {
      const left: TableStatistic[] = [{ key: 'shared', label: 'Shared', value: 10, unit: 'bytes' }];
      const right: TableStatistic[] = [{ key: 'shared', label: 'Shared', value: 10, unit: 'count' }];
      const result = computeStatsDiff(left, right, {
        crossType: true,
        comparableMetrics: new Map([['shared', { label: 'Shared', unit: 'bytes' }]]),
      });
      expect(result.items).toEqual([]);
      expect(result.summary.leftHiddenCount).toBe(1);
      expect(result.summary.rightHiddenCount).toBe(1);
    });
  });

  it('deduplicates metric keys deterministically', () => {
    const left: TableStatistic[] = [
      { key: 'a', label: 'First A', value: 1, unit: 'count' },
      { key: 'a', label: 'Second A', value: 2, unit: 'count' },
    ];
    const right: TableStatistic[] = [
      { key: 'a', label: 'A', value: 3, unit: 'count' },
      { key: 'b', label: 'First B', value: 4, unit: 'count' },
      { key: 'b', label: 'Second B', value: 5, unit: 'count' },
    ];
    const result = computeStatsDiff(left, right);
    expect(result.items.map(item => item.key)).toEqual(['a', 'b']);
    expect(result.items[0].label).toBe('First A');
    expect(result.items[0].leftValue).toBe(1);
    expect(result.items[1].rightValue).toBe(4);
  });

  it('keeps directional coloring only when both sides agree', () => {
    const left: TableStatistic[] = [{ key: 'x', label: 'X', value: 1, unit: 'count', badWhen: 'higher' }];
    const right: TableStatistic[] = [{ key: 'x', label: 'X', value: 2, unit: 'count', badWhen: 'lower' }];
    expect(computeStatsDiff(left, right).items[0].badWhen).toBeUndefined();
  });
});

// --- formatStatValue ---

describe('formatStatValue', () => {
  it('null → em dash', () => {
    expect(formatStatValue(null)).toBe('—');
    expect(formatStatValue(null, 'bytes')).toBe('—');
  });

  it('formats bytes with binary units', () => {
    expect(formatStatValue(512, 'bytes')).toBe('512 B');
    expect(formatStatValue(1024, 'bytes')).toBe('1.00 KB');
    expect(formatStatValue(1_048_576, 'bytes')).toBe('1.00 MB');
    expect(formatStatValue(1_073_741_824, 'bytes')).toBe('1.00 GB');
  });

  it('formats count with thousands separator', () => {
    expect(formatStatValue(1234567, 'count')).toBe('1,234,567');
  });

  it('formats percent with two decimals', () => {
    expect(formatStatValue(12.345, 'percent')).toBe('12.35%');
  });

  it('formats date as ISO without ms', () => {
    const formatted = formatStatValue('2026-01-01T12:34:56.789Z', 'date');
    expect(formatted).toBe('2026-01-01 12:34:56Z');
  });

  it('text values returned as-is', () => {
    expect(formatStatValue('MergeTree', 'text')).toBe('MergeTree');
  });
});

// --- toggleFilter ---

describe('toggleFilter', () => {
  const rowFilters = () => ({ unchanged: true, changed: true, added: true, removed: true });
  const twoFilters = () => ({ differs: true, same: true });

  describe('plain click (solo)', () => {
    it('activates only the clicked key, deactivates others', () => {
      const result = toggleFilter(rowFilters(), 'changed', false);
      expect(result).toEqual({ unchanged: false, changed: true, added: false, removed: false });
    });

    it('clicking an already-solo key keeps it solo', () => {
      const soloState = { unchanged: false, changed: true, added: false, removed: false };
      const result = toggleFilter(soloState, 'changed', false);
      expect(result).toEqual(soloState);
    });

    it('works on two-filter groups (schema/stats tabs)', () => {
      const result = toggleFilter(twoFilters(), 'differs', false);
      expect(result).toEqual({ differs: true, same: false });
    });
  });

  describe('shift+click (additive toggle)', () => {
    it('toggles the clicked key, preserves others', () => {
      const result = toggleFilter(rowFilters(), 'changed', true);
      expect(result).toEqual({ unchanged: true, changed: false, added: true, removed: true });
    });

    it('re-activating a previously-off key preserves other state', () => {
      const state = { unchanged: false, changed: true, added: false, removed: false };
      const result = toggleFilter(state, 'added', true);
      expect(result).toEqual({ unchanged: false, changed: true, added: true, removed: false });
    });

    it('blocks turning off the last active filter', () => {
      const state = { unchanged: false, changed: true, added: false, removed: false };
      const result = toggleFilter(state, 'changed', true);
      expect(result).toEqual(state); // unchanged — click was blocked
    });

    it('on two-filter group, blocks emptying', () => {
      const state = { differs: true, same: false };
      const result = toggleFilter(state, 'differs', true);
      expect(result).toEqual(state);
    });
  });

  it('unknown key is ignored', () => {
    const state = rowFilters();
    expect(toggleFilter(state, 'nonexistent', false)).toBe(state);
    expect(toggleFilter(state, 'nonexistent', true)).toBe(state);
  });

  it('returns a new object (does not mutate input) on successful toggle', () => {
    const state = rowFilters();
    const result = toggleFilter(state, 'changed', false);
    expect(result).not.toBe(state);
    expect(state).toEqual(rowFilters()); // original untouched
  });
});

// --- buildDefaultDiffQuery ---

describe('buildDefaultDiffQuery', () => {
  it('builds a simple SELECT for an unqualified table', () => {
    expect(buildDefaultDiffQuery('users', undefined, 100)).toBe('SELECT * FROM users LIMIT 100');
  });

  it('qualifies with the schema when provided', () => {
    expect(buildDefaultDiffQuery('users', 'public', 10000)).toBe('SELECT * FROM public.users LIMIT 10000');
  });

  it('quotes identifiers that need quoting', () => {
    expect(buildDefaultDiffQuery('User', undefined, 50)).toBe('SELECT * FROM "User" LIMIT 50');
    expect(buildDefaultDiffQuery('order', undefined, 50)).toBe('SELECT * FROM "order" LIMIT 50'); // reserved word
  });

  it('honors the caller-supplied row limit', () => {
    expect(buildDefaultDiffQuery('t', undefined, 1)).toBe('SELECT * FROM t LIMIT 1');
    expect(buildDefaultDiffQuery('t', undefined, 99999)).toBe('SELECT * FROM t LIMIT 99999');
  });

  it('uses TOP(N) for MSSQL', () => {
    expect(buildDefaultDiffQuery('users', 'dbo', 100, 'mssql')).toBe('SELECT TOP(100) * FROM dbo.users');
    expect(buildDefaultDiffQuery('order', undefined, 50, 'mssql')).toBe('SELECT TOP(50) * FROM "order"');
  });
});

// --- isReadOnlyStatement ---

describe('isReadOnlyStatement', () => {
  it('accepts SELECT / EXPLAIN / SHOW / WITH (any case, leading whitespace)', () => {
    expect(isReadOnlyStatement('SELECT 1')).toBe(true);
    expect(isReadOnlyStatement('select * from t')).toBe(true);
    expect(isReadOnlyStatement('   EXPLAIN SELECT 1')).toBe(true);
    expect(isReadOnlyStatement('SHOW TABLES')).toBe(true);
    expect(isReadOnlyStatement('WITH cte AS (SELECT 1) SELECT * FROM cte')).toBe(true);
  });

  it('rejects DML / DDL statements', () => {
    expect(isReadOnlyStatement('DELETE FROM users')).toBe(false);
    expect(isReadOnlyStatement('UPDATE users SET name = \'x\'')).toBe(false);
    expect(isReadOnlyStatement('INSERT INTO users VALUES (1)')).toBe(false);
    expect(isReadOnlyStatement('DROP TABLE users')).toBe(false);
    expect(isReadOnlyStatement('TRUNCATE users')).toBe(false);
    expect(isReadOnlyStatement('ALTER TABLE users ADD COLUMN c int')).toBe(false);
  });

  it('rejects empty / whitespace-only input', () => {
    expect(isReadOnlyStatement('')).toBe(false);
    expect(isReadOnlyStatement('   \n\t')).toBe(false);
  });
});

function nwayOptions(keyColumns: string[], rowLimit = 10000, referenceIndex = 0): NWayDiffOptions {
  return { keyColumns, rowLimit, referenceIndex };
}

describe('computeNWayRowDiff', () => {
  it('throws when fewer than 2 sources', () => {
    expect(() => computeNWayRowDiff([makeSource([])], nwayOptions(['id']))).toThrow();
  });

  it('2 sources produce identical results to computeRowDiff via adapter', () => {
    const left = makeSource([
      { id: 1, name: 'Alice', score: 90 },
      { id: 2, name: 'Bob', score: 80 },
      { id: 3, name: 'Carol', score: 70 },
    ]);
    const right = makeSource([
      { id: 1, name: 'Alice', score: 90 },
      { id: 2, name: 'Bob', score: 85 },
      { id: 4, name: 'Dave', score: 60 },
    ]);
    const opts = defaultOptions(['id']);
    const legacy = computeRowDiff(left, right, opts);
    const nway = computeNWayRowDiff([left, right], opts);
    const converted = nwayToLegacyRowDiff(nway);

    expect(converted).toStrictEqual(legacy);
  });

  it('preserves duplicates and source order when converting either reference back to two tables', () => {
    const left = makeSource([{ id: 1, v: 'old' }, { id: 1, v: 'new' }]);
    const right = makeSource([{ id: 1, v: 'new' }, { id: 2, v: 'x' }, { id: 2, v: 'y' }]);
    const options = nwayOptions(['id'], 100, 1);
    const result = computeNWayRowDiff([left, right], options);
    expect(result.summary).toEqual({ added: 0, removed: 2, total: 4, changed: 1, unchanged: 1 });
    expect(nwayToLegacyRowDiff(result)).toStrictEqual(computeRowDiff(left, right, options));
  });

  it('projects differently named columns for two tables only', () => {
    const left = makeSource([{ id: 1, a: 'same' }]);
    const right = makeSource([{ id: 1, b: 'same' }]);
    const options = { ...nwayOptions(['id']), columnMappings: [
      { label: 'id', left: 'id', right: 'id' }, { label: 'value', left: 'a', right: 'b' },
    ] };
    const diff = computeNWayRowDiff([left, right], options);
    expect(nwayToLegacyRowDiff(diff)).toStrictEqual(computeRowDiff(left, right, options));
    expect(() => computeNWayRowDiff([left, right, left], options)).toThrow(/mapping/i);
  });

  it('counts a missing peer even if the key is the only column', () => {
    const data = makeSource([{ id: 4 }]);
    const empty = makeSource([], ['id']);
    const result = computeNWayRowDiff([empty, data, data], nwayOptions(['id'], 10, 2));
    expect(result.matched[0].values).toEqual([null, { id: 4 }, { id: 4 }]);
    expect(result.summary).toEqual({ total: 1, added: 0, removed: 0, changed: 1, unchanged: 0 });
  });

  it('counts a new key once and keeps its rows from both peers', () => {
    const a = makeSource([{ id: 2, name: 'a' }]);
    const b = makeSource([{ id: 2, name: 'b' }]);
    const result = computeNWayRowDiff([a, makeSource([], ['id']), b], nwayOptions(['id'], 10, 1));
    expect(result.sourceOnly).toEqual([a.rows, [], b.rows]);
    expect(result.summary).toEqual({ total: 1, added: 1, removed: 0, changed: 0, unchanged: 0 });
  });

  it('matches signed integer keys with exact decimal representations at both source counts', () => {
    const ints = makeSource([-0, -12000, 1000000000000000, Number.MAX_SAFE_INTEGER].map(id => ({ id })));
    const decimals = makeSource(['-1.20e4', '9007199254740991.0', '0.00', '1e15'].map(id => ({ id })));
    ints.columns[0].dataType = 'bigint';
    decimals.columns[0].dataType = 'numeric';
    const opts = nwayOptions(['id']);
    expect(computeRowDiff(ints, decimals, opts).summary.unchanged).toBe(4);
    const result = computeNWayRowDiff([ints, decimals, ints], opts);
    expect(result.summary.unchanged).toBe(4);
    expect(result.matched.map(row => row.values[1]?.id)).toEqual(['0.00', '-1.20e4', '1e15', '9007199254740991.0']);
  });

  it('does not round a decimal key onto a safe integer', () => {
    const a = makeSource([{ id: 1 }, { id: '1.00000000000000001' }, { id: '1e-400' }, { id: 0 }]);
    const b = makeSource([{ id: '0.00' }, { id: '1e0' }]);
    for (const source of [a, b]) source.columns[0].dataType = 'decimal';
    const result = computeNWayRowDiff([a, b, b], nwayOptions(['id']));
    expect(result.sourceOnly[0]).toEqual([a.rows[1], a.rows[2]]);
    expect(result.matched.map(row => row.values[1]?.id)).toEqual(['1e0', '0.00']);
  });

  it('compares only own fields, including column names shared with Object.prototype', () => {
    const reference = makeSource([{ id: 1, name: null, constructor: null }]);
    const peer = makeSource([Object.assign(Object.create({ name: 'inherited' }), { id: 1 })]);
    const plain = makeSource([{ id: 1 }]);
    expect(computeNWayRowDiff([reference, peer, plain], nwayOptions(['id'])).summary.unchanged).toBe(1);
    const selected = { ...nwayOptions(['id']), compareColumns: ['name'] };
    expect(computeNWayRowDiff([reference, peer, plain], selected).summary.unchanged).toBe(1);
  });

  it('compares typed decimal keys and flag values without coercing text', () => {
    const a = makeSource([{ id: '2.00', flag: true, code: '012' }]);
    const b = makeSource([{ id: 2, flag: 1, code: '12' }]);
    a.columns[0].dataType = 'numeric';
    b.columns[0].dataType = 'UInt32';
    a.columns[1].dataType = 'boolean';
    b.columns[1].dataType = 'integer';
    const options = nwayOptions(['id']);
    const result = computeNWayRowDiff([a, b, b], options);
    expect(result.matched[0].changedColumns).toEqual(['code']);
    const selected = computeNWayRowDiff([a, b, b], { ...options, compareColumns: ['flag'] });
    expect(selected.allColumns).toEqual(['id', 'flag']);
    expect(selected.summary.unchanged).toBe(1);
  });

  it('keeps SQL null, the text NULL and embedded key separators distinct', () => {
    const left = makeSource([{ a: 'x\0y', b: 'z' }, { a: null, b: 'z' }]);
    const peer = makeSource([{ a: 'x', b: 'y\0z' }, { a: 'NULL', b: 'z' }]);
    const result = computeNWayRowDiff([left, peer, peer], nwayOptions(['a', 'b']));
    expect(result.summary).toEqual({ total: 4, added: 2, removed: 2, changed: 0, unchanged: 0 });
  });

  it('normalizes each peer independently and excludes unselected values', () => {
    const ref = makeSource([{ id: '2.00', ignore: 1 }]);
    const numeric = makeSource([{ id: 2, ignore: 2 }]);
    ref.columns[0].dataType = 'numeric';
    numeric.columns[0].dataType = 'integer';
    const text = makeSource([{ id: '2.00' }]);
    const opts = { ...nwayOptions(['id']), compareColumns: [] };
    const result = computeNWayRowDiff([numeric, ref, text], { ...opts, referenceIndex: 1 });
    expect(result.summary.unchanged).toBe(1);
    expect(result.matched[0].values).toEqual([{ id: 2 }, { id: '2.00' }, { id: '2.00' }]);
    expect(computeNWayRowDiff([ref, numeric, makeSource([{ id: '2' }])], opts).summary.added).toBe(1);
  });

  it('keeps the count of new numeric keys stable when adding a text table', () => {
    const ref = makeSource([], ['id']);
    const a = makeSource([{ id: '1.00' }]);
    const b = makeSource([{ id: 1 }]);
    for (const source of [ref, a, b]) source.columns[0].dataType = 'numeric';
    const result = computeNWayRowDiff([ref, a, b, makeSource([], ['id'])], nwayOptions(['id']));
    expect(result.summary.added).toBe(1);
    expect(result.sourceOnly).toEqual([[], a.rows, b.rows, []]);
    for (const id of ['X', '1', '1.00']) {
      const mixed = computeNWayRowDiff([ref, a, b, makeSource([{ id }])], nwayOptions(['id']));
      expect(mixed.summary).toMatchObject({ total: 2, added: 2 });
    }
  });

  it('rejects ambiguous N-way matches and invalid source selections', () => {
    const a = makeSource([{ id: 1 }]);
    const bad = makeSource([{ id: 1 }, { id: 1 }]);
    const options = nwayOptions(['id']);
    expect(() => computeNWayRowDiff([a, a, makeSource([], ['name'])], options)).toThrow(/missing key/i);
    expect(() => computeNWayRowDiff([a, a, a], { ...options, rowLimit: -1 })).toThrow(/rowLimit/);
    expect(() => computeNWayRowDiff([a, bad, a], options)).toThrow(/duplicate key/i);
    expect(() => computeNWayRowDiff([a, a, makeSource([{ x: 1 }])], options)).toThrow(/missing key/i);
    expect(() => computeNWayRowDiff([a, a, a], { ...options, referenceIndex: 0.5 })).toThrow(/referenceIndex/);
    expect(() => computeNWayRowDiff(Array(6).fill(a), options)).toThrow(/2 to 5/);
  });

  it('nwayToLegacyRowDiff throws for more than 2 sources', () => {
    const s0 = makeSource([{ id: 1, name: 'A' }]);
    const s1 = makeSource([{ id: 1, name: 'B' }]);
    const s2 = makeSource([{ id: 1, name: 'C' }]);
    const nway = computeNWayRowDiff([s0, s1, s2], nwayOptions(['id']));
    expect(() => nwayToLegacyRowDiff(nway)).toThrow('exactly 2 sources');
  });

  it('3 sources: detects unchanged, changed, added, removed', () => {
    const s0 = makeSource([
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
      { id: 3, name: 'Carol' },
    ]);
    const s1 = makeSource([
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Robert' },
      { id: 5, name: 'Eve' },
    ]);
    const s2 = makeSource([
      { id: 1, name: 'Alice' },
      { id: 3, name: 'Caroline' },
      { id: 6, name: 'Frank' },
    ]);
    const result = computeNWayRowDiff([s0, s1, s2], nwayOptions(['id']));

    expect(result.sourceCount).toBe(3);
    // id=1: unchanged across reference (s0) — s1 matches, s2 matches
    const row1 = result.matched.find(m => m.values[0]?.id === 1);
    expect(row1).toBeDefined();
    expect(row1!.changedColumns).toHaveLength(0);

    // id=2: changed (s1 has 'Robert', s2 doesn't have it → null in values[2])
    const row2 = result.matched.find(m => m.values[0]?.id === 2);
    expect(row2).toBeDefined();
    expect(row2!.changedColumns).toContain('name');
    expect(row2!.values[0]).toBeTruthy();
    expect(row2!.values[1]).toBeTruthy();
    expect(row2!.values[2]).toBeNull();

    // id=3: in s0 and s2 but not s1 → matched (at least one non-ref present)
    const row3 = result.matched.find(m => m.values[0]?.id === 3);
    expect(row3).toBeDefined();
    expect(row3!.values[1]).toBeNull();
    expect(row3!.changedColumns).toContain('name');

    expect(result.summary).toEqual({ total: 5, added: 2, removed: 0, changed: 2, unchanged: 1 });
  });

  it('row only in reference and no other source → removed', () => {
    const s0 = makeSource([{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }]);
    const s1 = makeSource([{ id: 1, name: 'Alice' }]);
    const s2 = makeSource([{ id: 1, name: 'Alice' }]);
    const result = computeNWayRowDiff([s0, s1, s2], nwayOptions(['id']));
    expect(result.summary.removed).toBe(1);
    expect(result.sourceOnly[0]).toHaveLength(1);
    expect(result.sourceOnly[0][0]).toEqual({ id: 2, name: 'Bob' });
  });

  it('rows only in non-reference sources → added', () => {
    const s0 = makeSource([{ id: 1, name: 'Alice' }]);
    const s1 = makeSource([{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }]);
    const s2 = makeSource([{ id: 1, name: 'Alice' }, { id: 3, name: 'Carol' }]);
    const result = computeNWayRowDiff([s0, s1, s2], nwayOptions(['id']));
    expect(result.summary.added).toBe(2);
    expect(result.sourceOnly[1]).toHaveLength(1);
    expect(result.sourceOnly[2]).toHaveLength(1);
  });

  it('custom referenceIndex works', () => {
    const s0 = makeSource([{ id: 1, name: 'A' }]);
    const s1 = makeSource([{ id: 1, name: 'B' }, { id: 2, name: 'C' }]);
    const result = computeNWayRowDiff([s0, s1], nwayOptions(['id'], 10000, 1));
    // Reference is s1, so id=1 matched (name differs), id=2 only in reference
    expect(result.summary.removed).toBe(1);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].changedColumns).toContain('name');
  });

  it('invalid referenceIndex throws', () => {
    expect(() => computeNWayRowDiff(
      [makeSource([]), makeSource([])],
      nwayOptions(['id'], 10000, 5),
    )).toThrow();
  });

  it('truncation flag set when any source exceeds rowLimit', () => {
    const big = makeSource(Array.from({ length: 20 }, (_, i) => ({ id: i, v: i })));
    const small = makeSource([{ id: 0, v: 0 }]);
    const result = computeNWayRowDiff([big, small], nwayOptions(['id'], 10));
    expect(result.truncated).toBe(true);
  });

  it('allColumns union of all sources', () => {
    const s0 = makeSource([{ id: 1, a: 1 }], ['id', 'a']);
    const s1 = makeSource([{ id: 1, b: 2 }], ['id', 'b']);
    const s2 = makeSource([{ id: 1, c: 3 }], ['id', 'c']);
    const result = computeNWayRowDiff([s0, s1, s2], nwayOptions(['id']));
    expect(result.allColumns).toEqual(expect.arrayContaining(['id', 'a', 'b', 'c']));
  });

  it('5 sources (max pane count per issue spec)', () => {
    const sources = Array.from({ length: 5 }, (_, i) =>
      makeSource([{ id: 1, name: `src${i}` }]),
    );
    const result = computeNWayRowDiff(sources, nwayOptions(['id']));
    expect(result.sourceCount).toBe(5);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].changedColumns).toContain('name');
    expect(result.matched[0].values).toHaveLength(5);
  });
});

describe('computeNWaySchemaDiff', () => {
  it('throws when fewer than 2 sources', () => {
    expect(() => computeNWaySchemaDiff([[]])).toThrow();
  });

  it('identical schemas: no differences', () => {
    const cols = [makeColumnInfo('id', 'integer', false, true), makeColumnInfo('name', 'text')];
    const result = computeNWaySchemaDiff([cols, cols, cols]);
    expect(result.sourceCount).toBe(3);
    expect(result.columns).toHaveLength(2);
    expect(result.columns.every(c => !c.hasDifferences)).toBe(true);
    expect(result.columns.every(c => c.present.every(p => p))).toBe(true);
  });

  it('column present in only some sources', () => {
    const s0 = [makeColumnInfo('id', 'integer'), makeColumnInfo('email', 'text')];
    const s1 = [makeColumnInfo('id', 'integer')];
    const s2 = [makeColumnInfo('id', 'integer'), makeColumnInfo('phone', 'varchar')];
    const result = computeNWaySchemaDiff([s0, s1, s2]);
    const emailCol = result.columns.find(c => c.name === 'email')!;
    expect(emailCol.present).toEqual([true, false, false]);
    expect(emailCol.hasDifferences).toBe(true);
    const phoneCol = result.columns.find(c => c.name === 'phone')!;
    expect(phoneCol.present).toEqual([false, false, true]);
    expect(phoneCol.hasDifferences).toBe(true);
  });

  it('type difference across sources', () => {
    const s0 = [makeColumnInfo('name', 'varchar(50)')];
    const s1 = [makeColumnInfo('name', 'text')];
    const s2 = [makeColumnInfo('name', 'varchar(50)')];
    const result = computeNWaySchemaDiff([s0, s1, s2]);
    expect(result.columns[0].hasDifferences).toBe(true);
    expect(result.columns[0].types).toEqual(['varchar(50)', 'text', 'varchar(50)']);
  });

  it('2-source result is consistent with legacy computeSchemaDiff', () => {
    const left = [makeColumnInfo('id', 'integer', false, true), makeColumnInfo('name', 'text')];
    const right = [makeColumnInfo('id', 'bigint', false, true), makeColumnInfo('email', 'text')];
    const legacy = computeSchemaDiff(left, right);
    const nway = computeNWaySchemaDiff([left, right]);

    expect(legacy.leftOnlyColumns.length).toBe(
      nway.columns.filter(c => c.present[0] && !c.present[1]).length,
    );
    expect(legacy.rightOnlyColumns.length).toBe(
      nway.columns.filter(c => !c.present[0] && c.present[1]).length,
    );
    expect(legacy.commonColumns.length).toBe(
      nway.columns.filter(c => c.present[0] && c.present[1]).length,
    );
  });
});

describe('computeNWayStatsDiff', () => {
  it('throws when fewer than 2 sources', () => {
    expect(() => computeNWayStatsDiff([[]])).toThrow();
  });

  it('identical stats: no differences', () => {
    const stats: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 1000, unit: 'count' },
    ];
    const result = computeNWayStatsDiff([stats, stats, stats]);
    expect(result.sourceCount).toBe(3);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].hasDifferences).toBe(false);
    expect(result.items[0].values).toEqual([1000, 1000, 1000]);
  });

  it('key present in only some sources', () => {
    const s0: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 100, unit: 'count' },
      { key: 'pg_only', label: 'PG only', value: 42, unit: 'count' },
    ];
    const s1: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 200, unit: 'count' },
      { key: 'ch_only', label: 'CH only', value: 99, unit: 'count' },
    ];
    const result = computeNWayStatsDiff([s0, s1]);
    expect(result.items).toHaveLength(3);

    const rowCount = result.items.find(i => i.key === 'row_count')!;
    expect(rowCount.values).toEqual([100, 200]);
    expect(rowCount.hasDifferences).toBe(true);

    const pgOnly = result.items.find(i => i.key === 'pg_only')!;
    expect(pgOnly.present).toEqual([true, false]);
    expect(pgOnly.values).toEqual([42, null]);
    expect(pgOnly.hasDifferences).toBe(true);
  });

  it('cross-type stats: intersection of keys has differences only for common keys', () => {
    const pgStats: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 1000, unit: 'count' },
      { key: 'total_size', label: 'Total size', value: 8192, unit: 'bytes' },
      { key: 'dead_tuples', label: 'Dead tuples', value: 5, unit: 'count' },
    ];
    const chStats: TableStatistic[] = [
      { key: 'row_count', label: 'Row count', value: 1000, unit: 'count' },
      { key: 'total_size', label: 'Total size', value: 4096, unit: 'bytes' },
      { key: 'compression_ratio', label: 'Compression', value: 0.5, unit: 'percent' },
    ];
    const result = computeNWayStatsDiff([pgStats, chStats, pgStats], { crossType: true });
    expect(result.items.map(item => item.key)).toEqual(['row_count']);
    expect(result.items[0].hasDifferences).toBe(false);
    expect(result.hiddenCounts).toEqual([2, 2, 2]);
    expect(computeNWayStatsDiff([pgStats, chStats, undefined], { crossType: true }).items).toEqual([]);
  });

  it('keeps the first sample, drops conflicting hints and hides mismatched units', () => {
    const first: TableStatistic = { key: 'row_count', label: 'Rows', value: 1, unit: 'count', badWhen: 'higher' };
    const result = computeNWayStatsDiff([[first, { ...first, value: 2 }], [{ ...first, badWhen: 'lower' }]]);
    expect(result.items[0].values).toEqual([1, 1]);
    expect(computeNWayStatsDiff([[first], [{ ...first, value: '1' }]]).items[0].hasDifferences).toBe(false);
    expect(result.items[0].badWhen).toBeUndefined();
    const bad: TableStatistic = { ...first, unit: 'bytes' };
    expect(computeNWayStatsDiff([[first], [bad]], { crossType: true }).items).toEqual([]);
    expect(computeNWayStatsDiff([[first], [bad]]).items).toEqual([]);
  });

  it('preserves order: reference keys first, then others', () => {
    const s0: TableStatistic[] = [
      { key: 'b', label: 'B', value: 1, unit: 'count' },
      { key: 'a', label: 'A', value: 2, unit: 'count' },
    ];
    const s1: TableStatistic[] = [
      { key: 'c', label: 'C', value: 3, unit: 'count' },
      { key: 'a', label: 'A', value: 2, unit: 'count' },
    ];
    const result = computeNWayStatsDiff([s0, s1]);
    expect(result.items.map(i => i.key)).toEqual(['b', 'a', 'c']);
  });

  it('3 sources with mixed presence', () => {
    const s0: TableStatistic[] = [
      { key: 'row_count', label: 'Rows', value: 100, unit: 'count' },
    ];
    const s1: TableStatistic[] = [
      { key: 'row_count', label: 'Rows', value: 200, unit: 'count' },
      { key: 'extra', label: 'Extra', value: 1, unit: 'count' },
    ];
    const s2: TableStatistic[] = [
      { key: 'row_count', label: 'Rows', value: 100, unit: 'count' },
    ];
    const result = computeNWayStatsDiff([s0, s1, s2]);
    const rowCount = result.items.find(i => i.key === 'row_count')!;
    expect(rowCount.values).toEqual([100, 200, 100]);
    expect(rowCount.hasDifferences).toBe(true);
    const extra = result.items.find(i => i.key === 'extra')!;
    expect(extra.present).toEqual([false, true, false]);
  });

  it('handles all undefined inputs', () => {
    const result = computeNWayStatsDiff([undefined, undefined]);
    expect(result.items).toHaveLength(0);
  });
});
