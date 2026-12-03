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

// Fetch extension members, schemas, and relations in one round trip. Visibility
// and privileges depend on the current database session.
export const POSTGRES_COMPLETION_OBJECTS = `
  WITH vector_extension AS (
    SELECT e.oid AS extension_oid, e.extnamespace AS schema_oid, t.oid AS type_oid
    FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_type t ON t.typnamespace = e.extnamespace AND t.typname = 'vector'
    WHERE e.extname = 'vector'
      AND pg_catalog.has_schema_privilege(e.extnamespace, 'USAGE')
  )
  SELECT s.schema_name::text AS label, 'schema' AS kind, NULL::text AS schema, 0 AS sort_group
  FROM information_schema.schemata s
  WHERE s.schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  UNION ALL
  SELECT t.table_name::text,
         CASE WHEN t.table_type = 'VIEW' THEN 'view' ELSE 'table' END,
         t.table_schema::text, 1
  FROM information_schema.tables t
  WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema')
  UNION ALL
  SELECT o.oprname::text, 'pgvector', NULL, 2
  FROM vector_extension v
  JOIN pg_catalog.pg_operator o
    ON o.oprnamespace = v.schema_oid AND o.oprleft = v.type_oid AND o.oprright = v.type_oid
  WHERE o.oprname = ANY (ARRAY['<->', '<#>', '<=>', '<+>']::name[])
    AND pg_catalog.pg_operator_is_visible(o.oid)
    AND (
      SELECT d.refobjid
      FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_operator'::regclass AND d.objid = o.oid
        AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e'
      LIMIT 1
    ) = v.extension_oid
    AND pg_catalog.has_function_privilege(o.oprcode, 'EXECUTE')
  UNION ALL
  SELECT p.proname::text, 'pgvector', NULL, 2
  FROM vector_extension v
  JOIN pg_catalog.pg_proc p ON p.pronamespace = v.schema_oid AND p.proargtypes[0] = v.type_oid
  WHERE p.proname = ANY (ARRAY[
    'l2_distance', 'l1_distance', 'cosine_distance', 'inner_product',
    'vector_dims', 'vector_norm', 'l2_normalize'
  ]::name[])
    AND pg_catalog.pg_function_is_visible(p.oid)
    AND (
      SELECT d.refobjid
      FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid
        AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e'
      LIMIT 1
    ) = v.extension_oid
    AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
  ORDER BY sort_group, schema, label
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
