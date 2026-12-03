import { CompletionItem } from '../types/driver';

// The caller supplies an information_schema.columns row as c.
export const PGVECTOR_COLUMN_DIMENSION = `
  CASE WHEN c.data_type = 'USER-DEFINED' AND c.udt_name = 'vector' THEN (
    SELECT a.atttypmod
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_depend d
      ON d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = a.atttypid
      AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e'
    JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid AND e.extname = 'vector'
    WHERE a.attrelid = (quote_ident(c.table_schema) || '.' || quote_ident(c.table_name))::regclass
      AND a.attnum = c.ordinal_position
  ) END
`;

// Fetch extension members with the schema names in one round trip. Visibility
// and privileges depend on the current database session.
export const PGVECTOR_SCHEMA_COMPLETIONS = `
  WITH vector_members AS (
    SELECT t.oid AS type_oid, d.classid, d.objid
    FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_type t ON t.typnamespace = e.extnamespace AND t.typname = 'vector'
    JOIN pg_catalog.pg_depend d ON d.refobjid = e.oid
      AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e'
    WHERE e.extname = 'vector'
  )
  SELECT s.schema_name::text AS label, false AS is_pgvector
  FROM information_schema.schemata s
  WHERE s.schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  UNION ALL
  SELECT o.oprname::text, true
  FROM vector_members m
  JOIN pg_catalog.pg_operator o ON m.classid = 'pg_catalog.pg_operator'::regclass AND o.oid = m.objid
  WHERE o.oprleft = m.type_oid AND o.oprright = m.type_oid
    AND pg_catalog.pg_operator_is_visible(o.oid)
    AND pg_catalog.has_function_privilege(o.oprcode, 'EXECUTE')
  UNION ALL
  SELECT p.proname::text, true
  FROM vector_members m
  JOIN pg_catalog.pg_proc p ON m.classid = 'pg_catalog.pg_proc'::regclass AND p.oid = m.objid
  WHERE p.proargtypes[0] = m.type_oid AND pg_catalog.pg_function_is_visible(p.oid)
    AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
  ORDER BY label
`;

export function formatVectorType(udtName: string | null | undefined, typmod: number | null | undefined): string | null {
  if (udtName !== 'vector') return null;
  if (typmod != null && Number.isInteger(typmod) && typmod >= 1) {
    return `vector(${typmod})`;
  }
  return 'vector';
}

export function pgVectorCompletionItems(available: ReadonlySet<string>): CompletionItem[] {
  return vectorCompletions.filter(item => available.has(item.label));
}

const vectorCompletions: CompletionItem[] = [
  // Distance operators (pgvector)
  { label: '<->', kind: 'keyword', detail: 'pgvector: Euclidean (L2) distance' },
  { label: '<#>', kind: 'keyword', detail: 'pgvector: negative inner product' },
  { label: '<=>', kind: 'keyword', detail: 'pgvector: cosine distance' },
  { label: '<+>', kind: 'keyword', detail: 'pgvector: L1 (taxicab) distance' },
  // Distance / math functions
  { label: 'l2_distance', kind: 'function', detail: 'pgvector(a, b) → float8 · L2 distance' },
  { label: 'l1_distance', kind: 'function', detail: 'pgvector(a, b) → float8 · L1 distance' },
  { label: 'cosine_distance', kind: 'function', detail: 'pgvector(a, b) → float8 · cosine distance' },
  { label: 'inner_product', kind: 'function', detail: 'pgvector(a, b) → float8 · inner product' },
  { label: 'vector_dims', kind: 'function', detail: 'pgvector(v) → int · dimension count' },
  { label: 'vector_norm', kind: 'function', detail: 'pgvector(v) → float8 · Euclidean norm' },
  { label: 'l2_normalize', kind: 'function', detail: 'pgvector(v) → vector · unit-length copy' },
];
