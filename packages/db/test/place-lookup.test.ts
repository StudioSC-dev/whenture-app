import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { describe, expect, inject, it } from "vitest";
import { applyMigrations, applyRoles } from "../src/setup.ts";
import { describeSchema, dumpRows, readCatalog } from "./catalog.ts";
import { connect } from "./helpers.ts";
import { createScratchDatabase, journalEntries, migrationsPrefix } from "./legacy-db.ts";

const packageRoot = new URL("../", import.meta.url);
const api = connect("apiUrl");
const owner = connect("ownerUrl");

/**
 * The migrations up to and including `number`. The comparison goes from 0002 to 0003 exactly, so
 * a later migration cannot change its result.
 */
async function through(number: string): Promise<string> {
  const entries = await journalEntries();
  const at = entries.findIndex((e) => e.tag.startsWith(`${number}_`));
  if (at < 0) throw new Error(`no ${number} migration in the journal`);
  return await migrationsPrefix(at + 1);
}

/** The API login's URL pointed at another database in the same container. */
function apiUrlFor(databaseUrl: string): string {
  const u = new URL(inject("db").apiUrl);
  u.pathname = new URL(databaseUrl).pathname;
  return u.toString();
}

async function placeLookupDml(sql: postgres.Sql): Promise<void> {
  await sql.begin(async (tx) => {
    const [user] = await tx<{ id: string }[]>`
      INSERT INTO app.app_user (email) VALUES ('place-lookup-dml@example.test') RETURNING id`;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO app.place_lookup (kind, user_id, query)
      VALUES ('search', ${user?.id ?? ""}, 'senso-ji') RETURNING id`;
    const id = row?.id ?? "";
    const read = await tx`SELECT status FROM app.place_lookup WHERE id = ${id}`;
    expect(read).toEqual([{ status: "queued" }]);
    await tx`UPDATE app.place_lookup SET status = 'done', results = '[]'::jsonb WHERE id = ${id}`;
    const deleted = await tx`DELETE FROM app.place_lookup WHERE id = ${id} RETURNING id`;
    expect(deleted).toHaveLength(1);
    // Leave nothing behind in a shared database.
    await tx`DELETE FROM app.app_user WHERE id = ${user?.id ?? ""}`;
  });
}

describe("schema adds only place_lookup", () => {
  it("migrates an empty database and a database at 0002, reruns as a no-op, and adds only app.place_lookup", async () => {
    // An empty database migrates to the head, and a second run changes nothing.
    const empty = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await applyMigrations(empty.url);
      const once = await describeSchema(empty.sql, "app");
      await applyMigrations(empty.url);
      expect(await describeSchema(empty.sql, "app")).toEqual(once);
      expect((await readCatalog(empty.sql, "app")).tables).toContain("place_lookup");
    } finally {
      await empty.drop();
    }

    // A database at 0002, with roles applied there, then migrated to 0003.
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await db.migrateWith(await through("0002"));
      await db.sql.unsafe(await readFile(new URL("sql/partitions.sql", packageRoot), "utf8"));
      await applyRoles(db.url);
      const appTables = (await readCatalog(db.sql, "app")).tables;
      const pricesTables = (await readCatalog(db.sql, "prices")).tables;
      const appBefore = await describeSchema(db.sql, "app");
      const pricesBefore = await describeSchema(db.sql, "prices");
      const appRowsBefore = await dumpRows(db.sql, "app", appTables);
      const pricesRowsBefore = await dumpRows(db.sql, "prices", pricesTables);
      const tablesBefore = await db.sql<{ name: string }[]>`
        SELECT n.nspname || '.' || c.relname AS name FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY 1`;

      const to0003 = await through("0003");
      await db.migrateWith(to0003);
      const appAfter = await describeSchema(db.sql, "app");
      await db.migrateWith(to0003);
      expect(await describeSchema(db.sql, "app"), "a second run is a no-op").toEqual(appAfter);

      expect(await describeSchema(db.sql, "prices")).toEqual(pricesBefore);
      expect(await dumpRows(db.sql, "app", appTables)).toEqual(appRowsBefore);
      expect(await dumpRows(db.sql, "prices", pricesTables)).toEqual(pricesRowsBefore);

      const tablesAfter = await db.sql<{ name: string }[]>`
        SELECT n.nspname || '.' || c.relname AS name FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY 1`;
      const before = new Set(tablesBefore.map((t) => t.name));
      expect(tablesAfter.map((t) => t.name).filter((t) => !before.has(t))).toEqual([
        "app.place_lookup",
      ]);

      const diff = (kind: "columns" | "indexes" | "constraints" | "enums") => ({
        added: appAfter[kind].filter((x) => !appBefore[kind].includes(x)).sort(),
        removed: appBefore[kind].filter((x) => !appAfter[kind].includes(x)).sort(),
      });
      expect(appAfter.partitions).toEqual(appBefore.partitions);
      expect(appAfter.routines).toEqual(appBefore.routines);
      expect(appAfter.policies).toEqual(appBefore.policies);
      expect(appAfter.rowSecurity.filter((r) => !appBefore.rowSecurity.includes(r))).toEqual([
        "place_lookup rls=false force=false",
      ]);
      expect(appBefore.rowSecurity.filter((r) => !appAfter.rowSecurity.includes(r))).toEqual([]);
      expect(diff("enums")).toEqual({
        added: [
          "place_lookup_kind search,details",
          "place_lookup_status queued,running,done,failed",
        ],
        removed: [],
      });
      expect(diff("columns").removed).toEqual([]);
      expect(diff("columns").added.every((c) => c.startsWith("place_lookup."))).toBe(true);
      expect(diff("columns").added).toHaveLength(16);
      expect(diff("constraints")).toEqual({
        added: [
          "place_lookup place_lookup_details_chk CHECK (((kind <> 'details'::app.place_lookup_kind) OR (place_id IS NOT NULL)))",
          "place_lookup place_lookup_place_id_place_id_fk FOREIGN KEY (place_id) REFERENCES app.place(id) ON DELETE CASCADE",
          "place_lookup place_lookup_pkey PRIMARY KEY (id)",
          "place_lookup place_lookup_search_chk CHECK (((kind <> 'search'::app.place_lookup_kind) OR ((user_id IS NOT NULL) AND (query IS NOT NULL))))",
          "place_lookup place_lookup_user_id_app_user_id_fk FOREIGN KEY (user_id) REFERENCES app.app_user(id) ON DELETE CASCADE",
          "place_lookup place_lookup_id_not_null NOT NULL id",
          "place_lookup place_lookup_kind_not_null NOT NULL kind",
          "place_lookup place_lookup_status_not_null NOT NULL status",
          "place_lookup place_lookup_results_version_not_null NOT NULL results_version",
          "place_lookup place_lookup_attempts_not_null NOT NULL attempts",
          "place_lookup place_lookup_created_at_not_null NOT NULL created_at",
        ].sort(),
        removed: [],
      });
      expect(diff("indexes")).toEqual({
        added: [
          "place_lookup place_lookup_claim_idx CREATE INDEX place_lookup_claim_idx ON app.place_lookup USING btree (status, created_at)",
          "place_lookup place_lookup_created_idx CREATE INDEX place_lookup_created_idx ON app.place_lookup USING btree (created_at)",
          "place_lookup place_lookup_details_active_uq CREATE UNIQUE INDEX place_lookup_details_active_uq ON app.place_lookup USING btree (place_id) WHERE ((kind = 'details'::app.place_lookup_kind) AND (status = ANY (ARRAY['queued'::app.place_lookup_status, 'running'::app.place_lookup_status])))",
          "place_lookup place_lookup_pkey CREATE UNIQUE INDEX place_lookup_pkey ON app.place_lookup USING btree (id)",
        ],
        removed: [],
      });

      // The API login reaches the new table through the default privileges roles.sql set at 0002.
      const scratchApi = postgres(apiUrlFor(db.url), { max: 1, onnotice: () => {} });
      try {
        await placeLookupDml(scratchApi);
      } finally {
        await scratchApi.end();
      }
    } finally {
      await db.drop();
    }
  });

  it("lets the whenture_api login insert, select, update and delete place_lookup rows", async () => {
    await placeLookupDml(api);
    const [left] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.app_user WHERE email = 'place-lookup-dml@example.test'`;
    expect(left?.n).toBe(0);
  });
});
