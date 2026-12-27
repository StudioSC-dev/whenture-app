import { readFileSync } from "node:fs";
import {
  DEFAULT_HYDRATION_STATE,
  type HydratedSyncConfig,
  parseSyncConfig,
  type SqliteRow,
  StaticSchema,
  validateSyncConfig,
} from "@powersync/service-sync-rules";
import {
  astVisitor,
  type Expr,
  type ExprRef,
  parse,
  parseFirst,
  type SelectFromStatement,
  type Statement,
  toSql,
} from "pgsql-ast-parser";
import type { Sql, TransactionSql } from "postgres";
import { parse as parseYaml } from "yaml";
import { DOCUMENT_METADATA_COLUMNS, type InventoryEntry, SYNC_BUCKETS } from "../sync/inventory.ts";

/*
 * Fixtures and checks for the sync rule scenarios (test/sync-rules.test.ts and friends). Every
 * check returns the problems it finds as strings, so a scenario can assert an empty list on the
 * checked-in rules and a non-empty one on a broken copy.
 */

export const rulesFile = new URL("../sync/sync-rules.yaml", import.meta.url);
export const readRulesText = (): string => readFileSync(rulesFile, "utf8");

/** Collapses runs of whitespace, so a query reads the same however YAML folded it. */
export const normalise = (text: string): string => text.trim().replace(/\s+/g, " ");

export type BucketDefinition = { parameters: string; data: string[] };
export type SyncRules = { bucket_definitions: Record<string, BucketDefinition> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses sync rules YAML into bucket definitions. Throws on any other shape. */
export function parseRules(text: string): SyncRules {
  const raw: unknown = parseYaml(text);
  if (!isRecord(raw) || Object.keys(raw).join() !== "bucket_definitions") {
    throw new Error("the sync rules must hold bucket_definitions and nothing else");
  }
  const definitions = raw.bucket_definitions;
  if (!isRecord(definitions)) throw new Error("bucket_definitions must be a map");
  const out: Record<string, BucketDefinition> = {};
  for (const [name, bucket] of Object.entries(definitions)) {
    if (
      !isRecord(bucket) ||
      typeof bucket.parameters !== "string" ||
      !Array.isArray(bucket.data) ||
      !bucket.data.every((query): query is string => typeof query === "string") ||
      Object.keys(bucket).sort().join() !== "data,parameters"
    ) {
      throw new Error(`bucket ${name} must have a parameters string and a data list only`);
    }
    out[name] = { parameters: bucket.parameters, data: [...bucket.data] };
  }
  return { bucket_definitions: out };
}

/* ------------------------------------------------------------------ */
/* Query analysis (pgsql-ast-parser, the parser PowerSync uses)        */
/* ------------------------------------------------------------------ */

export type Output = { name: string; expr: Expr; alias: string | undefined };

export type AnalysedQuery = {
  bucket: string;
  kind: "parameters" | "data";
  sql: string;
  /** The single FROM table, or null for a query with no FROM. */
  from: { schema: string | undefined; name: string; alias: string | undefined } | null;
  /** Problems with the query's shape: joins, several sources, a subquery source. */
  shape: string[];
  outputs: Output[];
  where: Expr | null;
};

const isSelect = (statement: Statement): statement is SelectFromStatement =>
  statement.type === "select";

export function analyse(bucket: string, kind: AnalysedQuery["kind"], sql: string): AnalysedQuery {
  const statement = parseFirst(sql);
  if (!isSelect(statement)) throw new Error(`${bucket}: not a SELECT: ${normalise(sql)}`);
  const shape: string[] = [];
  const sources = statement.from ?? [];
  if (sources.length > 1) shape.push("more than one FROM source");
  let from: AnalysedQuery["from"] = null;
  const first = sources[0];
  if (first !== undefined) {
    if (first.type !== "table") {
      shape.push(`FROM source is a ${first.type}, not a table`);
    } else {
      if (first.join) shape.push("join");
      from = { schema: first.name.schema, name: first.name.name, alias: first.name.alias };
    }
  }
  for (const key of ["groupBy", "having", "limit", "orderBy", "distinct"] as const) {
    if (statement[key] !== undefined && statement[key] !== null) shape.push(`uses ${key}`);
  }
  const outputs = (statement.columns ?? []).map((column) => ({
    name: column.alias?.name ?? (column.expr.type === "ref" ? column.expr.name : "?column?"),
    expr: column.expr,
    alias: column.alias?.name,
  }));
  return { bucket, kind, sql, from, shape, outputs, where: statement.where ?? null };
}

/** Every query in the rules, analysed, in file order. */
export function allQueries(rules: SyncRules): AnalysedQuery[] {
  return Object.entries(rules.bucket_definitions).flatMap(([bucket, definition]) => [
    analyse(bucket, "parameters", definition.parameters),
    ...definition.data.map((sql) => analyse(bucket, "data", sql)),
  ]);
}

export const dataQueries = (rules: SyncRules): AnalysedQuery[] =>
  allQueries(rules).filter((query) => query.kind === "data");

/** A canonical text for an expression, so two predicates compare by structure, not layout. */
export const canonical = (expr: Expr): string => toSql.expr(expr);
export const canonicalPredicate = (text: string): string => canonical(parse(text, "expr"));

/** Every column reference in an expression or statement. */
export function refsIn(node: Expr | Statement): ExprRef[] {
  const found: ExprRef[] = [];
  const visitor = astVisitor(() => ({
    ref: (ref) => {
      found.push(ref);
    },
  }));
  if ("type" in node && node.type === "select") visitor.statement(node);
  else visitor.expr(node as Expr);
  return found;
}

/** The output selected directly from the same-named column of `table`, with no computation. */
export function isDirectColumn(output: Output, table: string): boolean {
  const { expr } = output;
  return (
    expr.type === "ref" &&
    expr.name === output.name &&
    (expr.table === undefined || expr.table.name === table)
  );
}

/** A wildcard table source: PowerSync treats `%` in a table name as a pattern. */
export const isWildcardTable = (name: string): boolean => name.includes("%");

/* ------------------------------------------------------------------ */
/* Catalog                                                             */
/* ------------------------------------------------------------------ */

export type CatalogColumn = {
  table: string;
  column: string;
  /** format_type, for example `timestamp with time zone` or `text[]`. */
  formatType: string;
  /** pg_type.typname: `int4`, `uuid`, `_text`, or the enum's name. */
  typname: string;
  isEnum: boolean;
  isArray: boolean;
  /** For an array, the element's typname. */
  elementTypname: string | null;
};

export type SyncCatalog = {
  tables: string[];
  columns: Record<string, CatalogColumn[]>;
  primaryKeys: Record<string, string[]>;
};

/** Columns (in catalog order) and primary keys of one schema, from the migrated database. */
export async function readSyncCatalog(sql: Sql, schema = "app"): Promise<SyncCatalog> {
  const tables = await sql<{ name: string }[]>`
    SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p') AND NOT c.relispartition
     ORDER BY 1`;
  const columns = await sql<CatalogColumn[]>`
    SELECT c.relname::text AS "table", a.attname::text AS "column",
           format_type(a.atttypid, a.atttypmod) AS "formatType", t.typname::text AS typname,
           (t.typtype = 'e') AS "isEnum", (t.typcategory = 'A') AS "isArray",
           CASE WHEN t.typcategory = 'A' THEN e.typname::text END AS "elementTypname"
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_type e ON e.oid = t.typelem
     WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`;
  const keys = await sql<{ table: string; columns: string[] }[]>`
    SELECT c.relname::text AS "table", array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
     WHERE n.nspname = ${schema} AND con.contype = 'p'
     GROUP BY c.relname`;
  const byTable: Record<string, CatalogColumn[]> = {};
  for (const column of columns) {
    const list = byTable[column.table] ?? [];
    list.push(column);
    byTable[column.table] = list;
  }
  return {
    tables: tables.map((t) => t.name),
    columns: byTable,
    primaryKeys: Object.fromEntries(keys.map((k) => [k.table, k.columns])),
  };
}

export const columnNames = (catalog: SyncCatalog, table: string): string[] =>
  (catalog.columns[table] ?? []).map((c) => c.column);

/* ------------------------------------------------------------------ */
/* The pinned validator and evaluator (@powersync/service-sync-rules)  */
/* ------------------------------------------------------------------ */

/** The source schema the validator checks columns against: the migrated `app` catalog. */
export function validatorSchema(catalog: SyncCatalog): StaticSchema {
  return new StaticSchema([
    {
      tag: "default",
      schemas: [
        {
          name: "app",
          tables: catalog.tables.map((table) => ({
            name: table,
            columns: (catalog.columns[table] ?? []).map((c) => ({
              name: c.column,
              pg_type: c.isArray ? `${c.elementTypname ?? ""}[]` : c.typname,
              internal_type: c.formatType,
            })),
          })),
        },
      ],
    },
  ]);
}

/** Legacy `bucket_definitions` always draw this warning in the pinned release; it is expected. */
const DEPRECATION = /^Sync Rules \(`bucket_definitions`\) are deprecated/;

/** Every validator error or warning other than the expected deprecation notice. */
export function validatorFindings(text: string, catalog: SyncCatalog): string[] {
  return validateSyncConfig(text, { defaultSchema: "public", schema: validatorSchema(catalog) })
    .filter((error) => !DEPRECATION.test(error.message))
    .map((error) => `${error.type}: ${error.message}`);
}

/** The rules, parsed and hydrated by the pinned package, ready to evaluate rows offline. */
export function hydrate(text: string): HydratedSyncConfig {
  const { config, errors } = parseSyncConfig(text, {
    defaultSchema: "public",
    throwOnError: false,
  });
  const fatal = errors.filter((error) => error.type === "fatal");
  if (fatal.length > 0) throw new Error(fatal.map((error) => error.message).join("; "));
  return config.hydrate({ hydrationState: DEFAULT_HYDRATION_STATE, sqlite: null });
}

export type Emitted = { bucket: string; table: string; id: string; data: Record<string, unknown> };

/** Evaluates every data query of the rules on one source row. */
export function evaluate(config: HydratedSyncConfig, table: string, row: SqliteRow): Emitted[] {
  const { results, errors } = config.evaluateRowWithErrors({
    sourceTable: { connectionTag: "default", schema: "app", name: table },
    record: row,
  });
  if (errors.length > 0) throw new Error(errors.map((error) => error.error).join("; "));
  return results.map((result) => ({
    bucket: result.bucket,
    table: result.table,
    id: result.id,
    data: result.data,
  }));
}

/** The bucket id a one-parameter bucket gets for `value`, as the pinned package names it. */
export const bucketId = (bucket: string, value: string): string =>
  `${bucket}${JSON.stringify([value])}`;

const INTEGER_TYPES = new Set(["int2", "int4", "int8", "bool"]);

/**
 * A row as PowerSync's Postgres module hands it to the sync rules: text for uuid, text, enums,
 * dates and times, JSON text for json, jsonb and arrays, bigint for integers and booleans, and
 * numbers for floats. Read the row with `to_jsonb(t)` first.
 */
export function toSqliteRow(row: Record<string, unknown>, columns: CatalogColumn[]): SqliteRow {
  const out: SqliteRow = {};
  for (const column of columns) {
    const value = row[column.column];
    if (value === null || value === undefined) out[column.column] = null;
    else if (typeof value === "boolean") out[column.column] = value ? 1n : 0n;
    else if (typeof value === "number")
      out[column.column] = INTEGER_TYPES.has(column.typname) ? BigInt(value) : value;
    else if (typeof value === "string") out[column.column] = value;
    else out[column.column] = JSON.stringify(value);
  }
  return out;
}

/** Reads the rows of `table` that match `where` (SQL with $1.. parameters) as SqliteRows. */
export async function readSqliteRows(
  sql: Sql | TransactionSql,
  catalog: SyncCatalog,
  table: string,
  where: string,
  parameters: string[],
): Promise<SqliteRow[]> {
  const rows = await sql.unsafe<{ row: Record<string, unknown> }[]>(
    `SELECT to_jsonb(t) AS row FROM app."${table}" t WHERE ${where}`,
    parameters,
  );
  return rows.map((r) => toSqliteRow(r.row, catalog.columns[table] ?? []));
}

/* ------------------------------------------------------------------ */
/* What AC2 and AC6 expect                                             */
/* ------------------------------------------------------------------ */

export const TRIP_BUCKET_TABLES = Object.freeze([
  "trip",
  "trip_member",
  "trip_city",
  "trip_day",
  "stop",
  "leg",
  "stop_attendance",
  "suggestion",
  "comment",
  "activity",
  "booking",
  "booking_traveler",
  "flight_segment",
  "cost_item",
  "cost_share",
  "budget",
  "trip_summary",
  "checklist_item",
] as const);

export const ME_BUCKET_TABLES = Object.freeze([
  "user_settings",
  "preference",
  "visit_count",
  "notification",
] as const);

/** Synced tables whose key is not a uuid `id`: their queries build a text `id` from the key. */
export const SYNTHETIC_ID_TABLES = Object.freeze([
  "trip_member",
  "stop_attendance",
  "booking_traveler",
  "cost_share",
  "trip_day",
  "visit_count",
  "user_settings",
  "budget",
  "trip_summary",
] as const);

/** Tables AC4 names as not synced. */
export const NOT_SYNCED_TABLES = Object.freeze([
  "app_user",
  "user_identity",
  "idempotency_key",
  "place",
  "place_provider_ref",
  "fx_rate",
  "inbound_message",
  "invite",
  "visit",
  "estimate_snapshot",
  "price_watch",
] as const);

export const MY_TRIPS_PARAMETERS =
  "SELECT trip_id FROM app.trip_member WHERE user_id = request.user_id()";
export const ME_PARAMETERS = "SELECT request.user_id() AS user_id";

/** The my_admin_trips parameter query, built from the policy's role list. */
export function adminParameters(roles: readonly string[]): string {
  return `${MY_TRIPS_PARAMETERS} AND (${roles.map((role) => `role = '${role}'`).join(" OR ")})`;
}

export const DOCUMENT_PREDICATES: Record<string, string> = {
  my_trips:
    "trip_id = bucket.trip_id AND owner_user_id IS NULL AND sensitivity = 'normal' AND deleted_at IS NULL",
  my_admin_trips: "trip_id = bucket.trip_id AND sensitivity = 'sensitive' AND deleted_at IS NULL",
  me: "owner_user_id = bucket.user_id AND deleted_at IS NULL",
};

/** The bucket names, parameter queries and tables AC2 expects. */
export function expectedBuckets(
  roles: readonly string[],
): Record<string, { parameters: string; tables: string[] }> {
  return {
    my_trips: { parameters: MY_TRIPS_PARAMETERS, tables: [...TRIP_BUCKET_TABLES, "document"] },
    my_admin_trips: { parameters: adminParameters(roles), tables: ["document"] },
    me: { parameters: ME_PARAMETERS, tables: [...ME_BUCKET_TABLES, "document"] },
  };
}

/** The complete predicate a data query of `table` in `bucket` must have. */
export function expectedPredicate(bucket: string, table: string): string | undefined {
  if (table === "document") return DOCUMENT_PREDICATES[bucket];
  if (bucket === "my_trips")
    return table === "trip" ? "id = bucket.trip_id" : "trip_id = bucket.trip_id";
  if (bucket === "me") return "user_id = bucket.user_id";
  return undefined;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

const duplicates = (values: readonly string[]): string[] =>
  values.filter((value, index) => values.indexOf(value) !== index);

/* ------------------------------------------------------------------ */
/* Checks                                                              */
/* ------------------------------------------------------------------ */

/** AC1 and AC2: bucket names, parameter queries, tables, predicates, no `*`, no wildcard sources. */
export function checkBuckets(rules: SyncRules, roles: readonly string[]): string[] {
  const problems: string[] = [];
  const expected = expectedBuckets(roles);
  const names = Object.keys(rules.bucket_definitions);
  if (!sameSet(names, Object.keys(expected))) {
    problems.push(`buckets are ${names.join(", ")}, expected ${Object.keys(expected).join(", ")}`);
  }
  if (!sameSet(names, SYNC_BUCKETS)) {
    problems.push("the bucket names differ from SYNC_BUCKETS in the inventory");
  }
  for (const [name, bucket] of Object.entries(rules.bucket_definitions)) {
    const want = expected[name];
    if (want !== undefined && normalise(bucket.parameters) !== want.parameters) {
      problems.push(`${name}: parameter query is "${normalise(bucket.parameters)}"`);
    }
    for (const sql of [bucket.parameters, ...bucket.data]) {
      if (sql.includes("*")) problems.push(`${name}: uses * in "${normalise(sql)}"`);
    }
  }
  for (const query of allQueries(rules)) {
    for (const shape of query.shape)
      problems.push(`${query.bucket}: ${shape} in "${normalise(query.sql)}"`);
    if (query.from !== null && isWildcardTable(query.from.name)) {
      problems.push(`${query.bucket}: wildcard table source ${query.from.name}`);
    }
    if (query.from !== null && query.from.schema !== "app") {
      problems.push(`${query.bucket}: table ${query.from.name} is not schema-qualified as app`);
    }
    if (query.from?.alias !== undefined)
      problems.push(`${query.bucket}: table alias ${query.from.alias}`);
    if (query.kind === "data" && query.from === null)
      problems.push(`${query.bucket}: data query without FROM`);
  }
  for (const [name, want] of Object.entries(expected)) {
    const queries = dataQueries(rules).filter((query) => query.bucket === name);
    const tables = queries.map((query) => query.from?.name ?? "?");
    if (!sameSet(tables, want.tables)) {
      problems.push(`${name}: delivers ${[...tables].sort().join(", ")}`);
    }
    for (const query of queries) {
      const table = query.from?.name ?? "?";
      const predicate = expectedPredicate(name, table);
      if (predicate === undefined) continue;
      if (query.where === null) {
        problems.push(`${name}.${table}: no WHERE`);
      } else if (canonical(query.where) !== canonicalPredicate(predicate)) {
        problems.push(`${name}.${table}: predicate is ${canonical(query.where)}`);
      }
    }
  }
  return problems;
}

/**
 * AC1, AC3 and AC6: the inventory holds exactly the catalog's columns, every data query returns
 * exactly its table's inventory columns (plus a synthetic `id` for the AC6 tables), each selected
 * directly from the same-named column; the only computed projection is the synthetic `id`.
 */
export function checkProjections(
  rules: SyncRules,
  catalog: SyncCatalog,
  inventory: Readonly<Record<string, InventoryEntry>>,
  /** The inventory's document allowlist (a parameter so a test can widen it). */
  metadataColumns: readonly string[] = DOCUMENT_METADATA_COLUMNS,
): string[] {
  const problems: string[] = [];
  for (const [table, entry] of Object.entries(inventory)) {
    if (!entry.synced) continue;
    const physical = columnNames(catalog, table);
    if (table === "document") {
      if (entry.columns.join() !== metadataColumns.join()) {
        problems.push("inventory: document columns are not the metadata allowlist");
      }
      const missing = metadataColumns.filter((c) => !physical.includes(c));
      if (missing.length > 0)
        problems.push(`document: metadata columns missing: ${missing.join()}`);
    } else if (entry.columns.join() !== physical.join()) {
      problems.push(
        `inventory: ${table} columns ${entry.columns.join()} != catalog ${physical.join()}`,
      );
    }
  }
  for (const query of dataQueries(rules)) {
    const table = query.from?.name;
    if (table === undefined) continue;
    const entry = inventory[table];
    if (entry === undefined || !entry.synced) continue;
    const names = query.outputs.map((output) => output.name);
    const where = `${query.bucket}.${table}`;
    for (const name of duplicates(names)) problems.push(`${where}: returns ${name} twice`);
    const synthetic = (SYNTHETIC_ID_TABLES as readonly string[]).includes(table);
    const expected = synthetic ? ["id", ...entry.columns] : [...entry.columns];
    if (!sameSet(names, expected)) {
      const extra = names.filter((n) => !expected.includes(n));
      const missing = expected.filter((n) => !names.includes(n));
      problems.push(`${where}: extra [${extra.join()}] missing [${missing.join()}]`);
    }
    for (const output of query.outputs) {
      if (synthetic && output.name === "id") {
        if (output.expr.type === "ref" && output.expr.name === "id") {
          problems.push(`${where}: id must be built from the key, the table has no id column`);
        }
        continue;
      }
      if (!isDirectColumn(output, table)) {
        problems.push(
          `${where}: ${output.name} is not selected directly from ${table}.${output.name}`,
        );
      }
    }
  }
  return problems;
}

/** AC4: the inventory against the catalog, the classification and the rules. */
export function checkInventory(
  rules: SyncRules,
  catalogTables: readonly string[],
  inventory: Readonly<Record<string, InventoryEntry>>,
  classes: Readonly<Record<string, { class: string }>>,
): string[] {
  const problems: string[] = [];
  for (const table of catalogTables) {
    if (!(table in inventory)) problems.push(`${table} is in the catalog but not the inventory`);
  }
  for (const table of Object.keys(inventory)) {
    if (!catalogTables.includes(table))
      problems.push(`${table} is in the inventory but not the catalog`);
  }
  for (const table of NOT_SYNCED_TABLES) {
    if (inventory[table]?.synced !== false) problems.push(`${table} must be marked not synced`);
  }
  for (const [table, rule] of Object.entries(classes)) {
    if (rule.class === "server_only" && inventory[table]?.synced !== false) {
      problems.push(`${table} is server_only but not marked not synced`);
    }
  }
  const queries = allQueries(rules);
  const deliveredBy = (table: string) =>
    [
      ...new Set(
        queries.filter((q) => q.kind === "data" && q.from?.name === table).map((q) => q.bucket),
      ),
    ].sort();
  for (const [table, entry] of Object.entries(inventory)) {
    if (entry.synced) {
      if (entry.buckets.length === 0) problems.push(`${table} is synced with no buckets`);
      const actual = deliveredBy(table);
      if (actual.join() !== [...entry.buckets].sort().join()) {
        problems.push(
          `${table}: inventory buckets ${[...entry.buckets].sort().join()} != rules ${actual.join()}`,
        );
      }
    } else {
      if (entry.reason.trim() === "") problems.push(`${table} is not synced without a reason`);
      const mention = new RegExp(`(?<![\\w."])"?app"?\\s*\\.\\s*"?${table}"?(?![\\w"])`, "i");
      for (const query of queries) {
        if (query.from?.name === table || mention.test(query.sql)) {
          problems.push(
            `${table} is not synced but appears in ${query.bucket}: "${normalise(query.sql)}"`,
          );
        }
      }
    }
  }
  return problems;
}

/** AC5: every column a query names (selected, in WHERE, in an id expression) exists in its table. */
export function checkColumnsExist(rules: SyncRules, catalog: SyncCatalog): string[] {
  const problems: string[] = [];
  for (const query of allQueries(rules)) {
    if (query.from === null) continue;
    const table = query.from.name;
    if (!catalog.tables.includes(table)) {
      problems.push(`${query.bucket}: table app.${table} is not in the catalog`);
      continue;
    }
    const columns = columnNames(catalog, table);
    const statement = parseFirst(query.sql);
    for (const ref of refsIn(statement)) {
      const qualifier = ref.table?.name;
      if (qualifier === "bucket") continue;
      if (qualifier !== undefined && qualifier !== table) {
        problems.push(`${query.bucket}: ${qualifier}.${ref.name} is not a column of ${table}`);
      } else if (!columns.includes(ref.name)) {
        problems.push(`${query.bucket}: column ${table}.${ref.name} does not exist`);
      }
    }
  }
  return problems;
}

/** AC6: each synthetic `id` is built from exactly the primary-key columns; other ids are uuid keys. */
export function checkIdExpressions(
  rules: SyncRules,
  catalog: SyncCatalog,
  synced: readonly string[],
): string[] {
  const problems: string[] = [];
  const nonIdKeyed = synced.filter((table) => (catalog.primaryKeys[table] ?? []).join() !== "id");
  if (!sameSet(nonIdKeyed, SYNTHETIC_ID_TABLES)) {
    problems.push(`tables keyed by something other than id: ${[...nonIdKeyed].sort().join()}`);
  }
  for (const table of synced) {
    if (nonIdKeyed.includes(table)) continue;
    const id = (catalog.columns[table] ?? []).find((c) => c.column === "id");
    if (id?.formatType !== "uuid") problems.push(`${table}: key id is not a uuid`);
  }
  for (const query of dataQueries(rules)) {
    const table = query.from?.name;
    if (table === undefined || !(SYNTHETIC_ID_TABLES as readonly string[]).includes(table))
      continue;
    const ids = query.outputs.filter((output) => output.name === "id");
    if (ids.length !== 1) {
      problems.push(`${query.bucket}.${table}: ${ids.length} id columns`);
      continue;
    }
    const expr = ids[0]?.expr;
    if (expr === undefined) continue;
    const referenced = [
      ...new Set(refsIn(expr).map((ref) => `${ref.table?.name ?? ""}.${ref.name}`)),
    ];
    const key = (catalog.primaryKeys[table] ?? []).map((column) => `.${column}`);
    if (!sameSet(referenced, key)) {
      problems.push(
        `${query.bucket}.${table}: id uses ${referenced.join()} but the key is ${key.join()}`,
      );
    }
  }
  return problems;
}

/** AC7: the admin parameter query is exactly the one built from the policy's roles. */
export function checkAdminRoles(rules: SyncRules, roles: readonly string[]): string[] {
  const parameters = rules.bucket_definitions.my_admin_trips?.parameters;
  if (parameters === undefined) return ["no my_admin_trips bucket"];
  return normalise(parameters) === adminParameters(roles)
    ? []
    : [`my_admin_trips parameters are "${normalise(parameters)}"`];
}

/** A deep copy of the rules, so a scenario can break one without touching the others. */
export const copyRules = (rules: SyncRules): SyncRules => structuredClone(rules);
