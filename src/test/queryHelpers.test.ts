import { describe, it, expect } from 'vitest';
import { splitCustomQueryLimit, isReadOnlyQuery, buildInsertDefaultSql, buildInsertRowSql } from '../utils/queryHelpers';

describe('splitCustomQueryLimit', () => {
  it('returns query unchanged when no LIMIT present', () => {
    const result = splitCustomQueryLimit('SELECT * FROM users');
    expect(result.baseQuery).toBe('SELECT * FROM users');
    expect(result.userLimit).toBeUndefined();
    expect(result.userOffset).toBeUndefined();
  });

  it('strips trailing LIMIT and reports user limit', () => {
    const result = splitCustomQueryLimit('SELECT * FROM users LIMIT 50');
    expect(result.baseQuery).toBe('SELECT * FROM users');
    expect(result.userLimit).toBe(50);
    expect(result.userOffset).toBeUndefined();
  });

  it('strips trailing LIMIT + OFFSET and reports both', () => {
    const result = splitCustomQueryLimit('SELECT * FROM users LIMIT 50 OFFSET 100');
    expect(result.baseQuery).toBe('SELECT * FROM users');
    expect(result.userLimit).toBe(50);
    expect(result.userOffset).toBe(100);
  });

  it('keeps the offset and count in MySQL order', () => {
    expect(splitCustomQueryLimit('SELECT * FROM users LIMIT 20, 100')).toEqual({
      baseQuery: 'SELECT * FROM users', userOffset: 20, userLimit: 100,
    });
  });

  it('is case-insensitive', () => {
    const result = splitCustomQueryLimit('select * from users limit 10');
    expect(result.baseQuery).toBe('select * from users');
    expect(result.userLimit).toBe(10);
  });

  it('keeps LIMIT inside a subquery intact', () => {
    const result = splitCustomQueryLimit('SELECT * FROM (SELECT * FROM t LIMIT 5) _s');
    expect(result.baseQuery).toBe('SELECT * FROM (SELECT * FROM t LIMIT 5) _s');
    expect(result.userLimit).toBeUndefined();
  });

  it('strips only the last LIMIT when subquery has its own', () => {
    const result = splitCustomQueryLimit('SELECT * FROM (SELECT * FROM t LIMIT 5) _s LIMIT 100');
    expect(result.baseQuery).toBe('SELECT * FROM (SELECT * FROM t LIMIT 5) _s');
    expect(result.userLimit).toBe(100);
  });

  it('preserves ORDER BY before LIMIT', () => {
    const result = splitCustomQueryLimit('SELECT * FROM users ORDER BY id DESC LIMIT 20');
    expect(result.baseQuery).toBe('SELECT * FROM users ORDER BY id DESC');
    expect(result.userLimit).toBe(20);
  });

  it('reports userOffset=0 explicitly when present', () => {
    const result = splitCustomQueryLimit('SELECT * FROM users LIMIT 10 OFFSET 0');
    expect(result.userLimit).toBe(10);
    expect(result.userOffset).toBe(0);
  });
});

describe('isReadOnlyQuery — happy path', () => {
  it.each([
    'SELECT 1',
    'SELECT * FROM users',
    'WITH cte AS (SELECT 1) SELECT * FROM cte',
    'EXPLAIN SELECT * FROM users',
    'EXPLAIN (FORMAT JSON) SELECT * FROM t',
    'SHOW TABLES',
    'SHOW search_path',
    'VALUES (1, 2), (3, 4)',
    'TABLE users',
    'DESCRIBE users',
    'DESC users',
    '  SELECT 1  ',
  ])('accepts %s', (sql) => {
    expect(isReadOnlyQuery(sql)).toBe(true);
  });

  it('accepts read-only chain of statements', () => {
    expect(isReadOnlyQuery('SELECT 1; SELECT 2')).toBe(true);
  });

  it('ignores trailing semicolon', () => {
    expect(isReadOnlyQuery('SELECT 1;')).toBe(true);
  });
});

describe('isReadOnlyQuery — bypass rejection (review item #1)', () => {
  it('rejects WITH ... INSERT', () => {
    expect(isReadOnlyQuery('WITH x AS (SELECT 1) INSERT INTO t VALUES (1)')).toBe(false);
  });

  it('rejects WITH ... UPDATE in CTE body', () => {
    expect(isReadOnlyQuery('WITH upd AS (UPDATE t SET x = 1 RETURNING *) SELECT * FROM upd')).toBe(false);
  });

  it('rejects WITH ... DELETE in CTE body', () => {
    expect(isReadOnlyQuery('WITH del AS (DELETE FROM t RETURNING *) SELECT count(*) FROM del')).toBe(false);
  });

  it('rejects EXPLAIN ANALYZE UPDATE (PG executes it)', () => {
    expect(isReadOnlyQuery('EXPLAIN ANALYZE UPDATE t SET x = 1')).toBe(false);
  });

  it('rejects EXPLAIN (ANALYZE) UPDATE in option list', () => {
    expect(isReadOnlyQuery('EXPLAIN (ANALYZE, FORMAT JSON) UPDATE t SET x = 1')).toBe(false);
  });

  it('rejects EXPLAIN UPDATE even without ANALYZE (caller-side defense)', () => {
    expect(isReadOnlyQuery('EXPLAIN UPDATE t SET x = 1')).toBe(false);
  });

  it('rejects multi-statement chain ending in DROP', () => {
    expect(isReadOnlyQuery('SELECT 1; DROP TABLE t')).toBe(false);
  });

  it('rejects multi-statement chain ending in TRUNCATE', () => {
    expect(isReadOnlyQuery('SELECT count(*) FROM t; TRUNCATE TABLE t')).toBe(false);
  });

  it('rejects bare DML', () => {
    expect(isReadOnlyQuery('INSERT INTO t VALUES (1)')).toBe(false);
    expect(isReadOnlyQuery('UPDATE t SET x = 1')).toBe(false);
    expect(isReadOnlyQuery('DELETE FROM t')).toBe(false);
    expect(isReadOnlyQuery('DROP TABLE t')).toBe(false);
    expect(isReadOnlyQuery('TRUNCATE t')).toBe(false);
    expect(isReadOnlyQuery('CREATE TABLE t (x int)')).toBe(false);
    expect(isReadOnlyQuery('GRANT ALL ON t TO public')).toBe(false);
    expect(isReadOnlyQuery('VACUUM t')).toBe(false);
  });

  it.each([
    'SELECT nextval(\'custom_seq\')',
    'SELECT setval(\'custom_seq\', 42)',
    'SELECT 1 INTO writable_table',
    'WITH row AS (SELECT 1) SELECT * INTO writable_table FROM row',
    'SELECT pg_terminate_backend(pid) FROM pg_stat_activity',
    'SELECT pg_cancel_backend(pid) FROM pg_stat_activity',
    'SELECT set_config(\'work_mem\', \'1GB\', false)',
    'SELECT "nextval"(\'custom_seq\')',
    'SELECT "NeXtVaL"(\'custom_seq\')',
    'SELECT pg_catalog."nextval"(\'custom_seq\')',
    'SELECT "pg_catalog"."nextval"(\'custom_seq\')',
    'SELECT "nextval" /* comment */ (\'custom_seq\')',
    'SELECT "nextval" -- comment\n (\'custom_seq\')',
    'SELECT "set_config"(\'default_transaction_read_only\', \'off\', false)',
    'SELECT pg_catalog."pg_terminate_backend"(123)',
    'SELECT U&"\\0073et_config"(\'default_transaction_read_only\', \'off\', false)',
    'SELECT pg_catalog.u&"\\006Eextval" /* comment */ (\'custom_seq\')',
    'SELECT U&"\\+006Eextval"(\'custom_seq\')',
    'SELECT U&"nextval" UESCAPE \'!\' (\'custom_seq\')',
    'SELECT * FROM dblink(\'dbname=test\', \'DELETE FROM items WHERE id = 2 RETURNING id\') AS deleted(id int)',
    'SELECT dblink_send_query(\'remote\', \'DELETE FROM items\')',
    'SELECT "dblink"(\'dbname=test\', \'SELECT 1\')',
    'SELECT pg_catalog.dblink_disconnect(\'remote\')',
    'SELECT pg_notify(\'channel\', \'payload\')',
    'SELECT "pg_notify" /* comment */ (\'channel\', \'payload\')',
  ])('rejects side-effecting SELECT form: %s', (sql) => {
    expect(isReadOnlyQuery(sql)).toBe(false);
  });

  it('rejects a quoted set_config → nextval statement chain', () => {
    expect(isReadOnlyQuery(
      'SELECT "set_config"(\'default_transaction_read_only\', \'off\', false); SELECT "nextval"(\'custom_seq\')',
    )).toBe(false);
  });

  it.each([
    'SELECT E\'\\\'\'; SELECT set_config(\'default_transaction_read_only\', \'off\', false); -- \'',
    'SELECT E\'\\\'\'; UPDATE items SET value = 99 WHERE id = 1; -- \'',
    'SELECT e\'\\\\\'; SELECT nextval(\'custom_seq\'); -- \'',
    String.raw`SELECT E'one\'two\'three'; SELECT set_config('default_transaction_read_only', 'off', false); -- '`,
  ])('rejects statement chains hidden after PostgreSQL escape strings: %s', (sql) => {
    expect(isReadOnlyQuery(sql)).toBe(false);
  });

  it.each([
    'SELECT \'\\\'\'; SELECT set_config(\'default_transaction_read_only\', \'off\', false); -- \'',
    'SELECT \'\\\'\'; UPDATE items SET value = 77 WHERE id = 1; -- \'',
  ])('rejects ambiguous ordinary strings under legacy PostgreSQL parsing: %s', (sql) => {
    expect(isReadOnlyQuery(sql)).toBe(false);
  });

  it.each([
    'SELECT 1 AS x$$; SET default_transaction_read_only = off; -- $$',
    'SELECT 1 AS x$$; DELETE FROM items WHERE id = 1; -- $$',
    'SELECT 1 AS é$$; UPDATE items SET value = 88 WHERE id = 2; -- $$',
    'SELECT 1 AS я$$; DELETE FROM items WHERE id = 1; -- $$',
    'SELECT 1 AS é$tag1$; DELETE FROM items WHERE id = 1; -- $tag1$',
    'SELECT 1 AS x$tag$; DELETE FROM items WHERE id = 1; -- $tag$',
  ])('rejects statement chains hidden after dollar-containing identifiers: %s', (sql) => {
    expect(isReadOnlyQuery(sql)).toBe(false);
  });

  it('rejects empty input', () => {
    expect(isReadOnlyQuery('')).toBe(false);
    expect(isReadOnlyQuery('   ')).toBe(false);
    expect(isReadOnlyQuery(';')).toBe(false);
  });
});

describe('isReadOnlyQuery — false-positive avoidance (literals/identifiers)', () => {
  it('does not flag write verbs hidden inside string literals', () => {
    expect(isReadOnlyQuery('SELECT * FROM logs WHERE message = \'INSERT INTO failed\'')).toBe(true);
    expect(isReadOnlyQuery('SELECT \'DROP TABLE x\' AS sample')).toBe(true);
  });

  it.each([
    String.raw`SELECT E'\''`,
    String.raw`SELECT e'\''`,
    String.raw`SELECT E'one\'two\'three'`,
    String.raw`SELECT E'\'' /* nextval( */`,
  ])('keeps benign PostgreSQL escape strings read-only: %s', (sql) => {
    expect(isReadOnlyQuery(sql)).toBe(true);
  });

  it('keeps ordinary backslashes without quote ambiguity read-only', () => {
    expect(isReadOnlyQuery(String.raw`SELECT 'C:\temp\file' AS path`)).toBe(true);
  });

  it('does not flag write verbs in double-quoted identifiers', () => {
    expect(isReadOnlyQuery('SELECT * FROM "delete_log"')).toBe(true);
    expect(isReadOnlyQuery('SELECT "INSERT_TIME" FROM events')).toBe(true);
  });

  it('does not flag write verbs in backtick identifiers (MySQL)', () => {
    expect(isReadOnlyQuery('SELECT `delete_count` FROM `audit`')).toBe(true);
  });

  it('does not flag write verbs inside comments', () => {
    expect(isReadOnlyQuery('SELECT 1 -- INSERT INTO t')).toBe(true);
    expect(isReadOnlyQuery('SELECT 1 /* DROP TABLE t */')).toBe(true);
  });

  it('does not flag substrings of identifiers (INSERT_LOG, DELETED_AT)', () => {
    expect(isReadOnlyQuery('SELECT INSERT_LOG, DELETED_AT FROM t')).toBe(true);
  });

  it('handles dollar-quoted PG strings', () => {
    expect(isReadOnlyQuery('SELECT $body$DROP TABLE evil$body$')).toBe(true);
    expect(isReadOnlyQuery('SELECT $body$"nextval"(\'custom_seq\')$body$')).toBe(true);
    expect(isReadOnlyQuery('SELECT $tag1$DROP TABLE items$tag1$ AS value')).toBe(true);
    expect(isReadOnlyQuery('SELECT 1 AS x$$')).toBe(true);
  });

  it('does not expose side-effect function text inside literals or comments', () => {
    expect(isReadOnlyQuery('SELECT \'nextval(\' AS label')).toBe(true);
    expect(isReadOnlyQuery('SELECT 1 /* "set_config"( */')).toBe(true);
    expect(isReadOnlyQuery('SELECT 1 -- "nextval"(\n')).toBe(true);
    expect(isReadOnlyQuery('SELECT \'dblink(\'\'remote\'\', \'\'DELETE FROM items\'\')\' AS example')).toBe(true);
    expect(isReadOnlyQuery('SELECT 1 /* dblink(\'remote\', \'DELETE FROM items\') */')).toBe(true);
  });

  it('keeps quoted function names masked outside function-call position', () => {
    expect(isReadOnlyQuery('SELECT "nextval" FROM sequences')).toBe(true);
    expect(isReadOnlyQuery('SELECT "nextval(" FROM sequences')).toBe(true);
    expect(isReadOnlyQuery('SELECT "delete_log" FROM audit')).toBe(true);
    expect(isReadOnlyQuery('SELECT "dblink" FROM connections')).toBe(true);
    expect(isReadOnlyQuery('SELECT U&"\\006Eextval" FROM sequences')).toBe(true);
  });

  it('does not reject Unicode function syntax inside literals or comments', () => {
    expect(isReadOnlyQuery('SELECT \'U&"\\0073et_config"(\' AS label')).toBe(true);
    expect(isReadOnlyQuery('SELECT 1 /* U&"nextval"( */')).toBe(true);
    expect(isReadOnlyQuery('SELECT $body$U&"nextval"($body$')).toBe(true);
  });
});

describe('buildInsertDefaultSql', () => {
  it('uses RETURNING * for non-MSSQL', () => {
    const sql = buildInsertDefaultSql('users', 'public', ['name', 'email']);
    expect(sql).toContain('RETURNING *');
    expect(sql).not.toContain('OUTPUT');
  });

  it('uses DEFAULT VALUES for MSSQL, leaving generated columns to the engine', () => {
    expect(buildInsertDefaultSql('items', 'dbo', ['id', 'label'], 'mssql'))
      .toBe('INSERT INTO dbo.items DEFAULT VALUES');
  });
});

describe('buildInsertRowSql', () => {
  it('uses RETURNING * for non-MSSQL', () => {
    const sql = buildInsertRowSql('users', 'public', { name: 'Alice' }, { name: 'text' });
    expect(sql).toContain('RETURNING *');
    expect(sql).not.toContain('OUTPUT');
  });

  it('preserves Unicode without requesting an OUTPUT recordset on MSSQL', () => {
    expect(buildInsertRowSql('items', 'dbo', { id: '__DEFAULT__', label: '汉\'字' }, {}, 'mssql'))
      .toBe('INSERT INTO dbo.items (label) VALUES (N\'汉\'\'字\')');
  });
});
