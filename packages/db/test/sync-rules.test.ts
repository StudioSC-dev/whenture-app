import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { classifyDocument, SENSITIVE_DOCUMENT_ROLES } from "@whenture/core";
import type { TransactionSql } from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { appSchemaClasses } from "../src/schema-classes.ts";
import {
  DOCUMENT_METADATA_COLUMNS,
  type InventoryEntry,
  SYNC_BUCKETS,
  syncedTables,
  syncInventory,
} from "../sync/inventory.ts";
import { connect } from "./helpers.ts";
import { inRollback, seedApp } from "./schema-fixtures.ts";
import {
  bucketId,
  checkAdminRoles,
  checkBuckets,
  checkColumnsExist,
  checkIdExpressions,
  checkInventory,
  checkProjections,
  copyRules,
  dataQueries,
  type Emitted,
  evaluate,
  hydrate,
  isDirectColumn,
  MY_TRIPS_PARAMETERS,
  NOT_SYNCED_TABLES,
  normalise,
  parseRules,
  readRulesText,
  readSqliteRows,
  readSyncCatalog,
  SYNTHETIC_ID_TABLES,
  type SyncCatalog,
  type SyncRules,
  validatorFindings,
} from "./sync-rules-support.ts";

const owner = connect("ownerUrl");
const repoRoot = join(import.meta.dirname, "..", "..", "..");
const readRepoFile = (path: string) => readFileSync(join(repoRoot, path), "utf8");

const rulesText = readRulesText();
const rules = parseRules(rulesText);
const roles: readonly string[] = SENSITIVE_DOCUMENT_ROLES;
const inventory: Readonly<Record<string, InventoryEntry>> = syncInventory;

let catalog: SyncCatalog;
beforeAll(async () => {
  catalog = await readSyncCatalog(owner);
});

/** Replaces the first data query of `bucket` that reads `table`. */
function replaceQuery(r: SyncRules, bucket: string, table: string, edit: (sql: string) => string) {
  const copy = copyRules(r);
  const data = copy.bucket_definitions[bucket]?.data ?? [];
  const at = data.findIndex((sql) => new RegExp(`FROM app\\.${table}\\b`).test(sql));
  if (at < 0) throw new Error(`no ${table} query in ${bucket}`);
  const before = data[at] ?? "";
  const after = edit(normalise(before));
  expect(after, "the edit changes the query").not.toBe(normalise(before));
  data[at] = after;
  return copy;
}

/* ------------------------------------------------------------------ */
/* AC1, AC2                                                            */
/* ------------------------------------------------------------------ */

/** Decodes the body of a JavaScript string or template literal (no substitutions). */
function unescapeLiteral(body: string): string {
  const simple: Record<string, string> = {
    n: "\n",
    r: "\r",
    t: "\t",
    b: "\b",
    f: "\f",
    v: "\v",
    "0": "\0",
  };
  return body.replace(
    /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g,
    (_, code: string) => {
      if (code.startsWith("u{"))
        return String.fromCodePoint(Number.parseInt(code.slice(2, -1), 16));
      if (/^[ux][0-9a-fA-F]+$/.test(code)) {
        return String.fromCharCode(Number.parseInt(code.slice(1), 16));
      }
      if (code === "\n" || code === "\r\n" || code === "\r") return "";
      return simple[code] ?? code;
    },
  );
}

/** A balanced `{...}` starting at `start`, skipping braces inside quoted strings. */
function balancedObject(text: string, start: number): string | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

const JS_STRING = /"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'|`((?:[^`\\]|\\[\s\S])*)`/g;

/**
 * A JavaScript object literal as YAML flow text: each string literal decoded and written as a
 * JSON string, and trailing commas dropped, so unquoted keys and any quoting parse as YAML.
 */
function objectLiteralAsFlow(object: string): string {
  return object
    .replace(JS_STRING, (_, double?: string, single?: string, template?: string) =>
      JSON.stringify(unescapeLiteral(double ?? single ?? template ?? "")),
    )
    .replace(/,(\s*[}\]])/g, "$1");
}

/** Removes `indent` (the fence's own indentation) from the start of each line of `body`. */
function dedent(body: string, indent: string): string {
  return body
    .split("\n")
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()))
    .join("\n");
}

/**
 * Texts in a file that could hold the rules: the whole file, each fenced block (also indented,
 * as in a list item), each decoded string or template literal, and each JSON or JavaScript object
 * around a `bucket_definitions` key, quoted or not.
 */
function ruleCandidates(text: string): string[] {
  if (!text.includes("bucket_definitions")) return [];
  const out = [text];
  for (const match of text.matchAll(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\2[ \t]*$/gm)) {
    out.push(dedent(match[3] ?? "", match[1] ?? ""));
  }
  for (const pattern of [
    /"((?:[^"\\\n]|\\[\s\S])*)"/g,
    /'((?:[^'\\\n]|\\[\s\S])*)'/g,
    /`((?:[^`\\]|\\[\s\S])*)`/g,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const decoded = unescapeLiteral(match[1] ?? "");
      if (decoded.includes("bucket_definitions")) out.push(decoded);
    }
  }
  for (const match of text.matchAll(/(?<![\w$])(["'`]?)bucket_definitions\1\s*:/g)) {
    const open = text.lastIndexOf("{", match.index);
    const object = open < 0 ? null : balancedObject(text, open);
    if (object !== null) out.push(object, objectLiteralAsFlow(object));
  }
  return out;
}

/** True when `candidate` parses to bucket definitions equal to the checked-in rules. */
function isRulesCopy(candidate: string, checkedIn: SyncRules): boolean {
  let parsed: unknown;
  try {
    parsed = parseYaml(candidate);
  } catch {
    return false;
  }
  const buckets = (parsed as { bucket_definitions?: unknown } | null)?.bucket_definitions;
  if (typeof buckets !== "object" || buckets === null) return false;
  const shape = (definitions: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(definitions).map(([name, value]) => {
        const definition = (value ?? {}) as { parameters?: unknown; data?: unknown };
        const data = Array.isArray(definition.data) ? definition.data : [];
        return [
          name,
          {
            parameters:
              typeof definition.parameters === "string" ? normalise(definition.parameters) : null,
            data: data.map((q) => (typeof q === "string" ? normalise(q) : null)).sort(),
          },
        ];
      }),
    );
  return isDeepStrictEqual(
    shape(buckets as Record<string, unknown>),
    shape(checkedIn.bucket_definitions),
  );
}

/** Tracked files holding a second copy of the complete sync rules, standalone or embedded. */
function ruleCopies(files: { path: string; text: string }[], rulesPath: string): string[] {
  return files
    .filter(({ path }) => path !== rulesPath)
    .filter(({ text }) => ruleCandidates(text).some((candidate) => isRulesCopy(candidate, rules)))
    .map(({ path }) => path);
}

function trackedTextFiles(): { path: string; text: string }[] {
  const paths = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .filter((p) => p.length > 0);
  const out: { path: string; text: string }[] = [];
  for (const path of paths) {
    let buffer: Buffer;
    try {
      buffer = readFileSync(join(repoRoot, path));
    } catch {
      continue; // deleted in the working tree
    }
    if (buffer.length > 4_000_000 || buffer.includes(0)) continue;
    out.push({ path, text: buffer.toString("utf8") });
  }
  return out;
}

/** The body of a `## heading` section of a markdown document. */
function markdownSection(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  if (start < 0) return "";
  const rest = markdown.slice(start + heading.length + 5);
  const next = rest.search(/^## /m);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("sync rules list explicit columns and the agreed buckets", () => {
  it("has exactly the agreed buckets, parameter queries, tables and predicates, with no *", () => {
    expect(Object.keys(rules.bucket_definitions)).toEqual([...SYNC_BUCKETS]);
    expect(checkBuckets(rules, roles)).toEqual([]);
  });

  it("returns exactly the inventory's columns, each straight from its own physical column", () => {
    expect(checkProjections(rules, catalog, inventory)).toEqual([]);
  });

  it("every non-document query returns the catalog columns and an id", () => {
    for (const query of dataQueries(rules)) {
      const table = query.from?.name ?? "";
      if (table === "document") continue;
      const names = query.outputs.map((o) => o.name);
      const physical = (catalog.columns[table] ?? []).map((c) => c.column);
      const expected = physical.includes("id") ? physical : ["id", ...physical];
      expect([...names].sort(), `${query.bucket}.${table}`).toEqual([...expected].sort());
      expect(
        names.filter((n) => n === "id"),
        `${query.bucket}.${table}`,
      ).toHaveLength(1);
    }
  });

  it("is the only copy of the rules in the repository", () => {
    expect(ruleCopies(trackedTextFiles(), "packages/db/sync/sync-rules.yaml")).toEqual([]);
  });

  it("the copy check finds an embedded copy and a standalone one", () => {
    const embedded = `# Notes\n\n\`\`\`yaml\n${rulesText}\`\`\`\n`;
    const files = [
      { path: "docs/notes.md", text: embedded },
      { path: "infra/powersync/sync-rules.yaml", text: stringifyYaml(rules) },
      { path: "apps/api/src/rules.ts", text: `export const rules = ${JSON.stringify(rules)};` },
      { path: "docs/other.md", text: "PowerSync uses packages/db/sync/sync-rules.yaml" },
    ];
    expect(ruleCopies(files, "packages/db/sync/sync-rules.yaml")).toEqual([
      "docs/notes.md",
      "infra/powersync/sync-rules.yaml",
      "apps/api/src/rules.ts",
    ]);
  });

  it("the copy check finds the complete rules embedded as an escaped TypeScript string", () => {
    const singleQuoted = rulesText
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\n/g, "\\n");
    const files = [
      {
        path: "apps/api/src/double.ts",
        text: `export const RULES = ${JSON.stringify(rulesText)};\n`,
      },
      { path: "apps/api/src/single.ts", text: `export const RULES = '${singleQuoted}';\n` },
    ];
    expect(ruleCopies(files, "packages/db/sync/sync-rules.yaml")).toEqual([
      "apps/api/src/double.ts",
      "apps/api/src/single.ts",
    ]);
  });

  it("the copy check finds the rules in an indented Markdown fence and in an object literal with unquoted keys", () => {
    const indented = rulesText
      .split("\n")
      .map((line) => (line.length > 0 ? `    ${line}` : line))
      .join("\n");
    const literal = (value: unknown, indent: string): string => {
      if (typeof value === "string") {
        return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`;
      }
      const inner = `${indent}  `;
      if (Array.isArray(value)) {
        return `[\n${value.map((v) => `${inner}${literal(v, inner)},\n`).join("")}${indent}]`;
      }
      const entries = Object.entries(value as Record<string, unknown>);
      return `{\n${entries.map(([k, v]) => `${inner}${k}: ${literal(v, inner)},\n`).join("")}${indent}}`;
    };
    const files = [
      {
        path: "docs/setup.md",
        text: `# Setup\n\n1. Load the rules:\n\n    \`\`\`yaml\n${indented}    \`\`\`\n\n2. Start the service.\n`,
      },
      {
        path: "apps/api/src/literal.ts",
        text: `// Rules for the service.\nexport const rules = ${literal(rules, "")} as const;\n`,
      },
    ];
    expect(files[1]?.text).toContain("  bucket_definitions: {");
    expect(ruleCopies(files, "packages/db/sync/sync-rules.yaml")).toEqual([
      "docs/setup.md",
      "apps/api/src/literal.ts",
    ]);
  });

  it("the copy check passes a partial example and a near copy that differs in one parameter query", () => {
    const partial = [
      "# Sync notes",
      "",
      "```yaml",
      "bucket_definitions:",
      "  me:",
      "    parameters: SELECT request.user_id() AS user_id",
      "    data:",
      "      - SELECT id, user_id FROM app.preference WHERE user_id = bucket.user_id",
      "```",
      "",
    ].join("\n");
    const near = copyRules(rules);
    const me = near.bucket_definitions.me;
    if (me === undefined) throw new Error("no me bucket");
    me.parameters = "SELECT 'someone' AS user_id";
    const files = [
      { path: "docs/sync-notes.md", text: partial },
      { path: "docs/near.md", text: `\`\`\`yaml\n${stringifyYaml(near)}\`\`\`\n` },
    ];
    expect(ruleCopies(files, "packages/db/sync/sync-rules.yaml")).toEqual([]);
  });

  it("the data model's sync section points at the file and summarises it, with no rules block", () => {
    const section = markdownSection(
      readRepoFile("docs/whenture-data-model.md"),
      "Phone sync rules (PowerSync)",
    );
    expect(section).toContain("`packages/db/sync/sync-rules.yaml`");
    expect(normalise(section)).toContain(
      "PowerSync syncs trip data by membership, personal data by ownership, and document metadata according to the document access rules",
    );
    expect(section).not.toMatch(/```/);
    expect(section).not.toContain("bucket_definitions");
    expect(section).not.toMatch(/SELECT /i);
  });

  it("rejects a * projection", () => {
    const broken = replaceQuery(rules, "my_trips", "trip", (sql) =>
      sql.replace(/^SELECT .* FROM/, "SELECT * FROM"),
    );
    expect(checkBuckets(broken, roles).join("\n")).toMatch(/uses \*/);
  });

  it("rejects a table.* projection", () => {
    const broken = replaceQuery(rules, "me", "preference", (sql) =>
      sql.replace("SELECT id,", "SELECT preference.*, id,"),
    );
    expect(checkBuckets(broken, roles).join("\n")).toMatch(/uses \*/);
  });

  it("rejects a missing, an extra or a computed column", () => {
    const missing = replaceQuery(rules, "my_trips", "stop", (sql) => sql.replace(" note,", ""));
    expect(checkProjections(missing, catalog, inventory).join("\n")).toMatch(/missing \[note\]/);
    const extra = replaceQuery(rules, "my_trips", "comment", (sql) =>
      sql.replace("body,", "body, body AS body_copy,"),
    );
    expect(checkProjections(extra, catalog, inventory).join("\n")).toMatch(/extra \[body_copy\]/);
    const computed = replaceQuery(rules, "my_trips", "trip", (sql) =>
      sql.replace(" title,", " upper(title) AS title,"),
    );
    expect(checkProjections(computed, catalog, inventory).join("\n")).toMatch(
      /title is not selected directly/,
    );
  });

  it("rejects an inventory that misses a new physical column", () => {
    const stale = { ...inventory, trip: { synced: true, buckets: ["my_trips"], columns: ["id"] } };
    expect(
      checkProjections(rules, catalog, stale as Record<string, InventoryEntry>).join("\n"),
    ).toMatch(/inventory: trip columns/);
  });

  it("rejects an extra restriction and a widened predicate", () => {
    const restricted = replaceQuery(
      rules,
      "my_trips",
      "trip",
      (sql) => `${sql} AND deleted_at IS NULL`,
    );
    expect(checkBuckets(restricted, roles).join("\n")).toMatch(/my_trips\.trip: predicate/);
    const widened = replaceQuery(rules, "my_trips", "document", (sql) =>
      sql.replace(" AND sensitivity = 'normal'", ""),
    );
    expect(checkBuckets(widened, roles).join("\n")).toMatch(/my_trips\.document: predicate/);
    const ored = replaceQuery(
      rules,
      "me",
      "notification",
      (sql) => `${sql} OR trip_id IS NOT NULL`,
    );
    expect(checkBuckets(ored, roles).join("\n")).toMatch(/me\.notification: predicate/);
  });

  it("rejects a table moved to another bucket and an extra bucket", () => {
    const moved = replaceQuery(rules, "me", "preference", (sql) =>
      sql.replace("user_id = bucket.user_id", "user_id = bucket.trip_id"),
    );
    expect(checkBuckets(moved, roles)).not.toEqual([]);
    const extra = copyRules(rules);
    extra.bucket_definitions.everyone = {
      parameters: "SELECT 1 AS x",
      data: ["SELECT id, user_id FROM app.preference WHERE user_id = bucket.x"],
    };
    expect(checkBuckets(extra, roles).join("\n")).toMatch(/buckets are/);
  });

  it("rejects a wildcard table source in a bucket keyed by bucket.trip_id", () => {
    const wildcard = copyRules(rules);
    wildcard.bucket_definitions.my_trip_files = {
      parameters: MY_TRIPS_PARAMETERS,
      data: ['SELECT id, trip_id FROM app."doc%" WHERE trip_id = bucket.trip_id'],
    };
    expect(checkBuckets(wildcard, roles).join("\n")).toMatch(/wildcard table source doc%/);
  });
});

/* ------------------------------------------------------------------ */
/* AC3                                                                 */
/* ------------------------------------------------------------------ */

/** The AC3 allowlist, written out here rather than read from the inventory. */
const DOCUMENT_METADATA = [
  "id",
  "trip_id",
  "owner_user_id",
  "booking_id",
  "kind",
  "title",
  "mime",
  "size_bytes",
  "sensitivity",
  "client_encrypted",
  "source",
  "created_at",
];

/** Document queries that do not return exactly DOCUMENT_METADATA, each straight from its column. */
function documentMetadataProblems(r: SyncRules): string[] {
  const problems: string[] = [];
  const queries = dataQueries(r).filter((q) => q.from?.name === "document");
  const buckets = queries.map((q) => q.bucket).sort();
  if (!isDeepStrictEqual(buckets, ["me", "my_admin_trips", "my_trips"])) {
    problems.push(`document buckets ${buckets.join(",")}`);
  }
  for (const query of queries) {
    const names = query.outputs.map((o) => o.name).sort();
    if (!isDeepStrictEqual(names, [...DOCUMENT_METADATA].sort())) {
      problems.push(`${query.bucket}.document returns ${names.join(",")}`);
    }
    for (const output of query.outputs) {
      if (!isDirectColumn(output, "document")) {
        problems.push(`${query.bucket}.document ${output.name} is not a direct column`);
      }
    }
  }
  return problems;
}

describe("document queries select only metadata columns", () => {
  it("each of the three document queries returns exactly the metadata allowlist", () => {
    expect(DOCUMENT_METADATA).toHaveLength(12);
    expect(documentMetadataProblems(rules)).toEqual([]);
    expect([...DOCUMENT_METADATA_COLUMNS].sort()).toEqual([...DOCUMENT_METADATA].sort());
    expect(checkProjections(rules, catalog, inventory)).toEqual([]);
  });

  it("fails when the rules and the inventory gain the same extra document column", () => {
    let widened = rules;
    for (const bucket of ["my_trips", "my_admin_trips", "me"]) {
      widened = replaceQuery(widened, bucket, "document", (sql) =>
        sql.replace(" mime,", " mime, r2_key,"),
      );
    }
    // The inventory's allowlist constant and its document entry gain the same column.
    const widenedAllowlist = [...DOCUMENT_METADATA_COLUMNS, "r2_key"];
    const widenedInventory = {
      ...inventory,
      document: { ...syncInventory.document, columns: widenedAllowlist },
    } as Record<string, InventoryEntry>;
    // The rules and the inventory agree, so only the fixed allowlist catches the extra column.
    expect(checkProjections(widened, catalog, widenedInventory, widenedAllowlist)).toEqual([]);
    expect(documentMetadataProblems(widened).join("\n")).toMatch(/returns .*r2_key/);
  });

  it("fails when a document query omits a listed column or returns an extra one", () => {
    for (const bucket of ["my_trips", "my_admin_trips", "me"]) {
      const omitted = replaceQuery(rules, bucket, "document", (sql) => sql.replace(" mime,", ""));
      expect(checkProjections(omitted, catalog, inventory).join("\n")).toMatch(/missing \[mime\]/);
      const extra = replaceQuery(rules, bucket, "document", (sql) =>
        sql.replace(" mime,", " mime, r2_key,"),
      );
      expect(checkProjections(extra, catalog, inventory).join("\n")).toMatch(/extra \[r2_key\]/);
    }
  });

  it("fails when title is replaced by another column AS title", () => {
    const swapped = replaceQuery(rules, "my_trips", "document", (sql) =>
      sql.replace(" title,", " sha256 AS title,"),
    );
    expect(checkProjections(swapped, catalog, inventory).join("\n")).toMatch(
      /my_trips\.document: title is not selected directly from document\.title/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* AC4                                                                 */
/* ------------------------------------------------------------------ */

describe("sync inventory matches the catalog and the classification", () => {
  it("lists every app table once, with buckets equal to the rules and reasons for the rest", () => {
    expect(checkInventory(rules, catalog.tables, inventory, appSchemaClasses)).toEqual([]);
    for (const table of NOT_SYNCED_TABLES) expect(inventory[table]?.synced, table).toBe(false);
    expect(syncInventory.document.buckets).toEqual(["my_trips", "my_admin_trips", "me"]);
  });

  it("fails when a not-synced table is added to a bucket", () => {
    const leaked = copyRules(rules);
    leaked.bucket_definitions.my_trips?.data.push(
      "SELECT id, trip_id FROM app.invite WHERE trip_id = bucket.trip_id",
    );
    expect(checkInventory(leaked, catalog.tables, inventory, appSchemaClasses).join("\n")).toMatch(
      /invite is not synced but appears in my_trips/,
    );
  });

  it("fails on a table missing from either side, an empty bucket set or a blank reason", () => {
    const { visit: _visit, ...withoutVisit } = inventory;
    expect(
      checkInventory(rules, catalog.tables, withoutVisit, appSchemaClasses).join("\n"),
    ).toMatch(/visit is in the catalog but not the inventory/);
    const ghost = { ...inventory, ghost: { synced: false as const, reason: "test" } };
    expect(checkInventory(rules, catalog.tables, ghost, appSchemaClasses).join("\n")).toMatch(
      /ghost is in the inventory but not the catalog/,
    );
    const empty = { ...inventory, trip: { synced: true, buckets: [], columns: ["id"] } };
    expect(
      checkInventory(
        rules,
        catalog.tables,
        empty as Record<string, InventoryEntry>,
        appSchemaClasses,
      ).join("\n"),
    ).toMatch(/trip is synced with no buckets/);
    const blank = { ...inventory, place: { synced: false as const, reason: "  " } };
    expect(checkInventory(rules, catalog.tables, blank, appSchemaClasses).join("\n")).toMatch(
      /place is not synced without a reason/,
    );
  });

  it("fails when a server_only table or an AC4 table is marked synced", () => {
    const serverOnly = {
      ...inventory,
      fx_rate: { synced: true, buckets: ["me"], columns: ["id"] },
    } as Record<string, InventoryEntry>;
    const problems = checkInventory(rules, catalog.tables, serverOnly, appSchemaClasses).join("\n");
    expect(problems).toMatch(/fx_rate is server_only but not marked not synced/);
    expect(problems).toMatch(/fx_rate must be marked not synced/);
  });

  it("fails when the inventory's buckets differ from the rules", () => {
    const fewer = {
      ...inventory,
      document: { ...syncInventory.document, buckets: ["my_trips", "me"] },
    };
    expect(
      checkInventory(
        rules,
        catalog.tables,
        fewer as Record<string, InventoryEntry>,
        appSchemaClasses,
      ).join("\n"),
    ).toMatch(/document: inventory buckets me,my_trips != rules me,my_admin_trips,my_trips/);
  });
});

/* ------------------------------------------------------------------ */
/* AC5                                                                 */
/* ------------------------------------------------------------------ */

describe("every synced column exists", () => {
  it("uses the pinned validator release", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as {
      devDependencies: Record<string, string>;
    };
    expect(pkg.devDependencies["@powersync/service-sync-rules"]).toBe("0.45.0");
    const entry = fileURLToPath(import.meta.resolve("@powersync/service-sync-rules"));
    const installed = JSON.parse(
      readFileSync(join(dirname(entry), "..", "package.json"), "utf8"),
    ) as {
      name: string;
      version: string;
    };
    expect(installed).toMatchObject({ name: "@powersync/service-sync-rules", version: "0.45.0" });
  });

  it("validates every parameter and data query offline, then finds each column in the catalog", () => {
    expect(validatorFindings(rulesText, catalog)).toEqual([]);
    expect(checkColumnsExist(rules, catalog)).toEqual([]);
  });

  it("fails on a misspelled column, in the validator and in the catalog check", () => {
    for (const [bucket, table, from, to] of [
      ["my_trips", "trip_member", "display_name", "display_nam"],
      ["me", "notification", "WHERE user_id", "WHERE usr_id"],
      ["my_trips", "trip_day", "|| date AS id", "|| day AS id"],
    ] as const) {
      const broken = replaceQuery(rules, bucket, table, (sql) => sql.replace(from, to));
      expect(validatorFindings(stringifyYaml(broken), catalog).join("\n"), to).toMatch(
        /Column not found/,
      );
      expect(checkColumnsExist(broken, catalog).join("\n"), to).toMatch(/does not exist/);
    }
    const parameters = copyRules(rules);
    const admin = parameters.bucket_definitions.my_admin_trips;
    if (admin === undefined) throw new Error("no my_admin_trips");
    admin.parameters = admin.parameters.replace("role =", "rol =");
    expect(checkColumnsExist(parameters, catalog).join("\n")).toMatch(
      /trip_member\.rol does not exist/,
    );
  });

  it("fails when the grammar rejects a query", () => {
    const broken = replaceQuery(rules, "me", "preference", (sql) =>
      sql.replace("WHERE user_id = bucket.user_id", "WHERE user_id = bucket.user_id LIMIT 1"),
    );
    expect(validatorFindings(stringifyYaml(broken), catalog)).not.toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* AC6                                                                 */
/* ------------------------------------------------------------------ */

type IdCase = {
  table: (typeof SYNTHETIC_ID_TABLES)[number];
  bucket: "my_trips" | "me";
  /** The column holding the bucket parameter. */
  scope: "trip_id" | "user_id";
  /** Inserts the rows; returns each row's key values. */
  seed: (tx: TransactionSql, ids: Fixture) => Promise<Record<string, string>[]>;
  /** Pairs of row indexes that differ in exactly the named key column. */
  pairs: [number, number, string][];
  /** A SET clause, or a statement, that changes a non-key column of every seeded row. */
  update: string | ((tx: TransactionSql, f: Fixture) => Promise<void>);
  /** For an update that moves the rows to another bucket: the new bucket parameter. */
  movesTo?: (f: Fixture) => string;
};

type Fixture = Awaited<ReturnType<typeof seedApp>> & {
  stopB: string;
  bookingB: string;
  costItemB: string;
  placeA: string;
  placeB: string;
};

async function fixture(tx: TransactionSql): Promise<Fixture> {
  const ids = await seedApp(tx);
  const one = async (query: Promise<{ id: string }[]>) => {
    const [row] = await query;
    if (row === undefined) throw new Error("insert returned no row");
    return row.id;
  };
  const stopB = await one(tx`INSERT INTO app.stop (trip_id, sort_key, title, kind, tz, created_by)
    VALUES (${ids.tripA}, 'a1', 'Ueno', 'sight', 'Asia/Tokyo', ${ids.userA}) RETURNING id`);
  const bookingB = await one(tx`INSERT INTO app.booking (trip_id, type, source, created_by)
    VALUES (${ids.tripA}, 'hotel', 'manual', ${ids.userA}) RETURNING id`);
  const costItemB = await one(tx`INSERT INTO app.cost_item
      (trip_id, category, phase, status, amount_minor, currency, source)
    VALUES (${ids.tripA}, 'hotels', 'pre_trip', 'paid', 2000, 'PHP', 'manual') RETURNING id`);
  const placeA = await one(
    tx`INSERT INTO app.place (name, kind) VALUES ('Senso-ji', 'sight') RETURNING id`,
  );
  const placeB = await one(
    tx`INSERT INTO app.place (name, kind) VALUES ('Ueno', 'park') RETURNING id`,
  );
  return { ...ids, stopB, bookingB, costItemB, placeA, placeB };
}

const ID_CASES: IdCase[] = [
  {
    table: "user_settings",
    bucket: "me",
    scope: "user_id",
    seed: async (tx, f) => {
      for (const [user, alias] of [
        [f.userA, "a-alias"],
        [f.userB, "b-alias"],
      ] as const) {
        await tx`INSERT INTO app.user_settings (user_id, inbound_alias) VALUES (${user}, ${alias})`;
      }
      return [{ user_id: f.userA }, { user_id: f.userB }];
    },
    pairs: [[0, 1, "user_id"]],
    update: "display_name = 'renamed'",
  },
  {
    table: "budget",
    bucket: "my_trips",
    scope: "trip_id",
    seed: async (tx, f) => {
      for (const trip of [f.tripA, f.tripB]) {
        const [snapshot] = await tx<{ id: string }[]>`INSERT INTO app.estimate_snapshot
            (trip_id, reason, lines, total_minor, currency, trip_version)
          VALUES (${trip}, 'budget_set', '[]'::jsonb, 0, 'PHP', 1) RETURNING id`;
        await tx`INSERT INTO app.budget (trip_id, amount_minor, currency, snapshot_id, set_by)
          VALUES (${trip}, 1000, 'PHP', ${snapshot?.id ?? ""}, ${f.userA})`;
      }
      return [{ trip_id: f.tripA }, { trip_id: f.tripB }];
    },
    pairs: [[0, 1, "trip_id"]],
    update: "amount_minor = amount_minor + 1",
  },
  {
    table: "trip_summary",
    bucket: "my_trips",
    scope: "trip_id",
    seed: async (tx, f) => {
      for (const trip of [f.tripA, f.tripB]) {
        await tx`INSERT INTO app.trip_summary
            (trip_id, trip_version, estimate_total_minor, actual_total_minor, currency)
          VALUES (${trip}, 1, 0, 0, 'PHP')`;
      }
      return [{ trip_id: f.tripA }, { trip_id: f.tripB }];
    },
    pairs: [[0, 1, "trip_id"]],
    update: "trip_version = trip_version + 1",
  },
  {
    table: "trip_member",
    bucket: "my_trips",
    scope: "trip_id",
    seed: async (tx, f) => {
      const rows = [
        { trip_id: f.tripA, user_id: f.userA },
        { trip_id: f.tripB, user_id: f.userA },
        { trip_id: f.tripA, user_id: f.userB },
      ];
      for (const r of rows) {
        await tx`INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
          VALUES (${r.trip_id}, ${r.user_id}, 'traveler', 'Member')`;
      }
      return rows;
    },
    pairs: [
      [0, 1, "trip_id"],
      [0, 2, "user_id"],
    ],
    update: "display_name = 'Renamed'",
  },
  {
    table: "stop_attendance",
    bucket: "my_trips",
    scope: "trip_id",
    seed: async (tx, f) => {
      const rows = [
        { stop_id: f.stopA, user_id: f.userA },
        { stop_id: f.stopB, user_id: f.userA },
        { stop_id: f.stopA, user_id: f.userB },
      ];
      for (const r of rows) {
        await tx`INSERT INTO app.stop_attendance (stop_id, user_id, trip_id)
          VALUES (${r.stop_id}, ${r.user_id}, ${f.tripA})`;
      }
      return rows;
    },
    pairs: [
      [0, 1, "stop_id"],
      [0, 2, "user_id"],
    ],
    update: "skipping = NOT skipping",
  },
  {
    table: "booking_traveler",
    bucket: "my_trips",
    scope: "trip_id",
    seed: async (tx, f) => {
      const rows = [
        { booking_id: f.bookingA, user_id: f.userA },
        { booking_id: f.bookingB, user_id: f.userA },
        { booking_id: f.bookingA, user_id: f.userB },
      ];
      for (const r of rows) {
        await tx`INSERT INTO app.booking_traveler (booking_id, user_id, trip_id)
          VALUES (${r.booking_id}, ${r.user_id}, ${f.tripA})`;
      }
      return rows;
    },
    pairs: [
      [0, 1, "booking_id"],
      [0, 2, "user_id"],
    ],
    // trip_id is the only non-key column, and it must match the booking's trip: both bookings
    // move to trip B with their travelers in one statement, so the composite foreign key holds.
    update: async (tx, f) => {
      await tx`WITH moved AS (
          UPDATE app.booking SET trip_id = ${f.tripB}
          WHERE id IN (${f.bookingA}, ${f.bookingB}) RETURNING id
        )
        UPDATE app.booking_traveler SET trip_id = ${f.tripB}
        WHERE booking_id IN (SELECT id FROM moved)`;
    },
    movesTo: (f) => f.tripB,
  },
  {
    table: "cost_share",
    bucket: "my_trips",
    scope: "trip_id",
    seed: async (tx, f) => {
      const rows = [
        { cost_item_id: f.costItemA, user_id: f.userA },
        { cost_item_id: f.costItemB, user_id: f.userA },
        { cost_item_id: f.costItemA, user_id: f.userB },
      ];
      for (const r of rows) {
        await tx`INSERT INTO app.cost_share (cost_item_id, user_id, trip_id, share_minor)
          VALUES (${r.cost_item_id}, ${r.user_id}, ${f.tripA}, 500)`;
      }
      return rows;
    },
    pairs: [
      [0, 1, "cost_item_id"],
      [0, 2, "user_id"],
    ],
    update: "share_minor = share_minor + 1",
  },
  {
    table: "trip_day",
    bucket: "my_trips",
    scope: "trip_id",
    seed: async (tx, f) => {
      const rows = [
        { trip_id: f.tripA, date: "2027-02-17" },
        { trip_id: f.tripB, date: "2027-02-17" },
        { trip_id: f.tripA, date: "2027-02-18" },
      ];
      for (const r of rows) {
        await tx`INSERT INTO app.trip_day (trip_id, date, theme) VALUES (${r.trip_id}, ${r.date}, 'Temples')`;
      }
      return rows;
    },
    pairs: [
      [0, 1, "trip_id"],
      [0, 2, "date"],
    ],
    update: "theme = 'Parks'",
  },
  {
    table: "visit_count",
    bucket: "me",
    scope: "user_id",
    seed: async (tx, f) => {
      const rows = [
        { user_id: f.userA, place_id: f.placeA },
        { user_id: f.userB, place_id: f.placeA },
        { user_id: f.userA, place_id: f.placeB },
      ];
      for (const r of rows) {
        await tx`INSERT INTO app.visit_count (user_id, place_id, visits, last_visited_on)
          VALUES (${r.user_id}, ${r.place_id}, 1, '2026-01-01')`;
      }
      return rows;
    },
    pairs: [
      [0, 1, "user_id"],
      [0, 2, "place_id"],
    ],
    update: "visits = visits + 1",
  },
];

describe("id expressions are unique and stable", () => {
  const config = hydrate(rulesText);

  it("covers exactly the synced tables keyed by something other than id", () => {
    expect(ID_CASES.map((c) => c.table).sort()).toEqual([...SYNTHETIC_ID_TABLES].sort());
  });

  it("builds each synthetic id from exactly the table's primary-key columns", () => {
    expect(checkIdExpressions(rules, catalog, syncedTables())).toEqual([]);
    const partial = replaceQuery(rules, "my_trips", "trip_member", (sql) =>
      sql.replace("trip_id || ':' || user_id AS id", "user_id AS id"),
    );
    expect(checkIdExpressions(partial, catalog, syncedTables()).join("\n")).toMatch(
      /trip_member: id uses \.user_id but the key is \.trip_id,\.user_id/,
    );
    const extra = replaceQuery(rules, "me", "user_settings", (sql) =>
      sql.replace("SELECT user_id AS id", "SELECT user_id || ':' || updated_at AS id"),
    );
    expect(checkIdExpressions(extra, catalog, syncedTables()).join("\n")).toMatch(
      /user_settings: id uses/,
    );
  });

  it.each(ID_CASES)(
    "$table emits one distinct, non-null text id per row, unchanged by a non-key update",
    async (c) => {
      await inRollback(owner, async (tx) => {
        const f = await fixture(tx);
        const keys = await c.seed(tx, f);
        const keyColumns = catalog.primaryKeys[c.table] ?? [];
        expect(keyColumns.length).toBeGreaterThan(0);

        type Read = { ids: string[]; scopes: string[]; rows: unknown[] };
        const idsOf = async (): Promise<Read> => {
          const out: string[] = [];
          const scopes: string[] = [];
          const seen: unknown[] = [];
          for (const key of keys) {
            const where = keyColumns
              .map((column, i) => `t."${column}"::text = $${i + 1}`)
              .join(" AND ");
            const params = keyColumns.map((column) => key[column] ?? "");
            const rows = await readSqliteRows(tx, catalog, c.table, where, params);
            expect(rows, JSON.stringify(key)).toHaveLength(1);
            const row = rows[0] ?? {};
            const scope = row[c.scope];
            if (typeof scope !== "string") throw new Error(`${c.table}: no ${c.scope}`);
            scopes.push(scope);
            seen.push(row);
            const emitted: Emitted[] = evaluate(config, c.table, row).filter(
              (e) => e.bucket === bucketId(c.bucket, scope) && e.table === c.table,
            );
            expect(emitted, JSON.stringify(key)).toHaveLength(1);
            const id = emitted[0]?.id;
            expect(typeof id).toBe("string");
            expect(id?.length).toBeGreaterThan(0);
            expect(emitted[0]?.data.id).toBe(id);
            out.push(id ?? "");
          }
          return { ids: out, scopes, rows: seen };
        };

        const read = await idsOf();
        const before = read.ids;
        expect(new Set(before).size, `${c.table} ids are unique`).toBe(before.length);
        for (const [a, b, column] of c.pairs) {
          expect(keys[a]?.[column], column).not.toBe(keys[b]?.[column]);
          for (const other of keyColumns.filter((k) => k !== column)) {
            expect(keys[a]?.[other], `${column} pair shares ${other}`).toBe(keys[b]?.[other]);
          }
          expect(before[a], `${c.table} pair differing in ${column}`).not.toBe(before[b]);
        }
        expect(
          [...new Set(c.pairs.map(([, , column]) => column))].sort(),
          "a pair for every key column",
        ).toEqual([...keyColumns].sort());

        if (typeof c.update === "string") {
          await tx.unsafe(`UPDATE app."${c.table}" SET ${c.update}`);
        } else {
          await c.update(tx, f);
        }
        const after = await idsOf();
        // The update really changed every row, and only outside the key.
        after.rows.forEach((row, i) => {
          expect(row, `${c.table} row ${i} changed`).not.toEqual(read.rows[i]);
        });
        if (c.movesTo === undefined) {
          expect(after.scopes).toEqual(read.scopes);
        } else {
          const target = c.movesTo(f);
          expect(read.scopes.every((scope) => scope !== target)).toBe(true);
          expect(after.scopes.every((scope) => scope === target)).toBe(true);
        }
        expect(after.ids).toEqual(before);
      });
    },
  );
});

/* ------------------------------------------------------------------ */
/* AC7                                                                 */
/* ------------------------------------------------------------------ */

describe("admin bucket roles come from the permission policy", () => {
  it("the my_admin_trips parameter query is built from SENSITIVE_DOCUMENT_ROLES", () => {
    expect(checkAdminRoles(rules, roles)).toEqual([]);
    expect(normalise(rules.bucket_definitions.my_admin_trips?.parameters ?? "")).toBe(
      `SELECT trip_id FROM app.trip_member WHERE user_id = request.user_id() AND (${SENSITIVE_DOCUMENT_ROLES.map((r) => `role = '${r}'`).join(" OR ")})`,
    );
  });

  it("an added role fails the check", () => {
    const widened = copyRules(rules);
    const admin = widened.bucket_definitions.my_admin_trips;
    if (admin === undefined) throw new Error("no my_admin_trips");
    admin.parameters = admin.parameters.replace(
      "role = 'co_admin')",
      "role = 'co_admin' OR role = 'traveler')",
    );
    expect(checkAdminRoles(widened, roles)).not.toEqual([]);
    expect(checkBuckets(widened, roles)).not.toEqual([]);
  });

  it("an added OR clause fails the check", () => {
    const widened = copyRules(rules);
    const admin = widened.bucket_definitions.my_admin_trips;
    if (admin === undefined) throw new Error("no my_admin_trips");
    admin.parameters = `${admin.parameters} OR user_id = request.user_id()`;
    expect(checkAdminRoles(widened, roles)).not.toEqual([]);
    expect(checkBuckets(widened, roles)).not.toEqual([]);
  });

  it("member and admin document queries follow classifyDocument for every accepted kind and sensitivity", async () => {
    const config = hydrate(rulesText);
    const [kinds] = await owner<{ values: string[] }[]>`
      SELECT enum_range(NULL::app.document_kind)::text[] AS values`;
    const [sensitivities] = await owner<{ values: string[] }[]>`
      SELECT enum_range(NULL::app.sensitivity)::text[] AS values`;
    const accepted: string[] = [];
    const rejected: string[] = [];
    await inRollback(owner, async (tx) => {
      const f = await seedApp(tx);
      for (const kind of kinds?.values ?? []) {
        for (const sensitivity of sensitivities?.values ?? []) {
          const label = `${kind}/${sensitivity}`;
          let id: string | undefined;
          try {
            await tx.savepoint(async (sp) => {
              const [row] = await sp<{ id: string }[]>`
                INSERT INTO app.document (trip_id, owner_user_id, kind, title, r2_key, mime, size_bytes, sha256, sensitivity, source)
                VALUES (${f.tripA}, NULL, ${kind}, ${label}, ${`k-${label}`}, 'application/pdf', 10, 'abc', ${sensitivity}, 'upload')
                RETURNING id`;
              id = row?.id;
            });
          } catch (error) {
            expect((error as { code?: string }).code, label).toBe("23514");
            rejected.push(label);
            continue;
          }
          accepted.push(label);
          const rows = await readSqliteRows(tx, catalog, "document", "t.id::text = $1", [id ?? ""]);
          expect(rows).toHaveLength(1);
          const emitted = evaluate(config, "document", rows[0] ?? {});
          const member = emitted.some((e) => e.bucket === bucketId("my_trips", f.tripA));
          const admin = emitted.some((e) => e.bucket === bucketId("my_admin_trips", f.tripA));
          const cls = classifyDocument({ kind, sensitivity });
          expect(member, `${label} member`).toBe(cls === "normal");
          expect(admin, `${label} admin`).toBe(cls === "sensitive");
          expect(
            emitted.every((e) => !e.bucket.startsWith("me[")),
            `${label} me`,
          ).toBe(true);
        }
      }
    });
    expect(rejected.sort()).toEqual(["passport/normal", "visa/normal"]);
    expect(accepted).toHaveLength((kinds?.values.length ?? 0) * 2 - 2);
  });
});

/* ------------------------------------------------------------------ */
/* AC12                                                                */
/* ------------------------------------------------------------------ */

describe("tech design distinguishes membership from share-link access", () => {
  const techDesign = readRepoFile("docs/whenture-tech-design.md");
  const line =
    techDesign.split("\n").find((l) => l.startsWith("- `trip_member(trip_id, user_id, role)`")) ??
    "";

  it("trip_member.role accepts admin, co_admin, traveler and viewer", () => {
    expect(line).toContain(
      "`trip_member.role` accepts `admin`, `co_admin`, `traveler` and `viewer`",
    );
  });

  it("a share link is a separate grant with no membership row and no membership bucket", () => {
    expect(line).toContain(
      "A read-only share link (no account needed) is a separate access grant: it creates neither a membership row nor access to a PowerSync membership bucket",
    );
    expect(techDesign).not.toContain("plus `viewer` for read-only share links");
  });
});
