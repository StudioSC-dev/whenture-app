import type { Sql } from "postgres";

export type ColumnInfo = {
  table: string;
  column: string;
  dataType: string;
  notNull: boolean;
  default: string | null;
};

export type IndexInfo = { table: string; name: string; firstColumn: string | null };

export type Catalog = {
  tables: string[];
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  /** Tables whose primary key is the single column `id`. */
  idPrimaryKeys: string[];
  /** Foreign keys as table.column -> referenced table. */
  foreignKeys: { table: string; column: string; refTable: string }[];
};

/** Reads the structure of one Postgres schema from the system catalog (not from the TypeScript schema). */
export async function readCatalog(sql: Sql, schema: string): Promise<Catalog> {
  const tables = await sql<{ name: string }[]>`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p') AND NOT c.relispartition
     ORDER BY 1`;
  const columns = await sql<ColumnInfo[]>`
    SELECT c.relname AS "table", a.attname AS "column", format_type(a.atttypid, a.atttypmod) AS "dataType",
           a.attnotnull AS "notNull", pg_get_expr(d.adbin, d.adrelid) AS "default"
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY 1, a.attnum`;
  const indexes = await sql<IndexInfo[]>`
    SELECT t.relname AS "table", ic.relname AS name, a.attname AS "firstColumn"
      FROM pg_index i
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
     WHERE n.nspname = ${schema}
     ORDER BY 1, 2`;
  const pks = await sql<{ name: string }[]>`
    SELECT c.relname AS name
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.conkey[1]
     WHERE n.nspname = ${schema} AND k.contype = 'p' AND cardinality(k.conkey) = 1 AND a.attname = 'id'
     ORDER BY 1`;
  const fks = await sql<{ table: string; column: string; refTable: string }[]>`
    SELECT c.relname AS "table", a.attname AS "column", rc.relname AS "refTable"
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_class rc ON rc.oid = k.confrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (k.conkey)
     WHERE n.nspname = ${schema} AND k.contype = 'f'
     ORDER BY 1, 2`;
  return {
    tables: tables.map((t) => t.name),
    columns: [...columns],
    indexes: [...indexes],
    idPrimaryKeys: pks.map((p) => p.name),
    foreignKeys: [...fks],
  };
}

export type SchemaDescription = {
  columns: string[];
  indexes: string[];
  constraints: string[];
  enums: string[];
  partitions: string[];
  /** Row-level security flags per table. */
  rowSecurity: string[];
  /** Row-level security policies with their commands, roles and expressions. */
  policies: string[];
  /** Functions and procedures with their full definitions, keyed by signature. */
  routines: string[];
};

/** Every structural fact about a schema as sorted strings, for before and after comparisons. */
export async function describeSchema(sql: Sql, schema: string): Promise<SchemaDescription> {
  const columns = await sql<{ line: string }[]>`
    SELECT c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' '
           || a.attnotnull::text || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS line
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY 1`;
  const indexes = await sql<{ line: string }[]>`
    SELECT tablename || ' ' || indexname || ' ' || indexdef AS line FROM pg_indexes
     WHERE schemaname = ${schema} ORDER BY 1`;
  const constraints = await sql<{ line: string }[]>`
    SELECT c.relname || ' ' || k.conname || ' ' || pg_get_constraintdef(k.oid) AS line
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${schema} ORDER BY 1`;
  // Enum types with their labels in order, so a new or reordered label shows up.
  const enums = await sql<{ line: string }[]>`
    SELECT t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS line
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = ${schema}
     GROUP BY t.typname ORDER BY 1`;
  // Partitioned tables with their key, and every partition with its bounds.
  const partitions = await sql<{ line: string }[]>`
    SELECT c.relname || ' ' || pg_get_partkeydef(c.oid) AS line
      FROM pg_partitioned_table p
      JOIN pg_class c ON c.oid = p.partrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${schema}
    UNION ALL
    SELECT parent.relname || ' ' || c.relname || ' ' || pg_get_expr(c.relpartbound, c.oid) AS line
      FROM pg_class c
      JOIN pg_inherits i ON i.inhrelid = c.oid
      JOIN pg_class parent ON parent.oid = i.inhparent
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${schema} AND c.relispartition
    ORDER BY 1`;
  const routines = await sql<{ line: string }[]>`
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') '
           || pg_get_functiondef(p.oid) AS line
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = ${schema} AND p.prokind IN ('f', 'p')
     ORDER BY 1`;
  const rowSecurity = await sql<{ line: string }[]>`
    SELECT c.relname || ' rls=' || c.relrowsecurity::text || ' force=' || c.relforcerowsecurity::text AS line
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p')
     ORDER BY 1`;
  const policies = await sql<{ line: string }[]>`
    SELECT tablename || ' ' || policyname || ' ' || permissive || ' ' || cmd || ' ' || roles::text || ' using '
           || coalesce(qual, '') || ' check ' || coalesce(with_check, '') AS line
      FROM pg_policies WHERE schemaname = ${schema} ORDER BY 1`;
  return {
    columns: columns.map((r) => r.line),
    indexes: indexes.map((r) => r.line),
    constraints: constraints.map((r) => r.line),
    enums: enums.map((r) => r.line),
    partitions: partitions.map((r) => r.line),
    routines: routines.map((r) => r.line),
    rowSecurity: rowSecurity.map((r) => r.line),
    policies: policies.map((r) => r.line),
  };
}

/** Every row of every table in a schema as JSON, keyed by table name, rows in a stable order. */
export async function dumpRows(
  sql: Sql,
  schema: string,
  tables: string[],
): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const rows = await sql.unsafe(
      `SELECT to_jsonb(t) AS row FROM "${schema}"."${table}" t ORDER BY to_jsonb(t)::text`,
    );
    out[table] = rows.map((r) => r.row);
  }
  return out;
}
