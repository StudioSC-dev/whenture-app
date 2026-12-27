import { readdir } from "node:fs/promises";
import type { Sql } from "postgres";
import { describe, expect, inject, it } from "vitest";
import { applyMigrations, migrationsFolder } from "../src/setup.ts";
import { describeSchema, dumpRows, readCatalog } from "./catalog.ts";
import { connect } from "./helpers.ts";
import { createScratchDatabase, journalEntries } from "./legacy-db.ts";
import { seedApp } from "./schema-fixtures.ts";

const owner = connect("ownerUrl");

async function counts() {
  const [row] = await owner<{ tables: number; indexes: number; migrations: number }[]>`
    SELECT
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('app', 'prices') AND c.relkind IN ('r', 'p') AND NOT c.relispartition) AS tables,
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('app', 'prices') AND c.relkind IN ('i', 'I') AND NOT c.relispartition) AS indexes,
      (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS migrations`;
  if (!row) throw new Error("no counts");
  return row;
}

describe("migrations", () => {
  it("create every table and index of the schema", async () => {
    const committed = await journalEntries();
    expect(await counts()).toEqual({ tables: 52, indexes: 111, migrations: committed.length });
  });

  it("partition the two observation tables by range on observed_at", async () => {
    const rows = await owner<{ table: string; key: string }[]>`
      SELECT c.relname AS table, pg_get_partkeydef(c.oid) AS key
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'prices' AND c.relkind = 'p'
       ORDER BY 1`;
    expect(rows).toEqual([
      { table: "flight_price_obs", key: "RANGE (observed_at)" },
      { table: "hotel_price_obs", key: "RANGE (observed_at)" },
    ]);
  });

  it("applies every committed migration and reruns the migrator as a no-op on the same database", async () => {
    // The journal and the .sql files on disk list the same migrations, in both directions.
    const committed = await journalEntries();
    const files = (await readdir(migrationsFolder))
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.slice(0, -".sql".length))
      .sort();
    expect(files).toEqual(committed.map((e) => e.tag).sort());

    const snapshot = async (sql: Sql) => {
      const appTables = (await readCatalog(sql, "app")).tables;
      const pricesTables = (await readCatalog(sql, "prices")).tables;
      return {
        applied: (
          await sql<{ hash: string; created_at: string }[]>`
            SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id`
        ).map((r) => ({ hash: r.hash, createdAt: r.created_at })),
        app: await describeSchema(sql, "app"),
        prices: await describeSchema(sql, "prices"),
        appRows: await dumpRows(sql, "app", appTables),
        pricesRows: await dumpRows(sql, "prices", pricesTables),
      };
    };

    // The shared test database, as the other test files left it
    const before = await snapshot(owner);
    expect(before.applied).toHaveLength(committed.length);
    expect((await counts()).migrations).toBe(committed.length);
    await applyMigrations(inject("db").ownerUrl);
    await applyMigrations(inject("db").ownerUrl);
    expect(await snapshot(owner)).toEqual(before);

    // A database holding representative rows: their full contents survive each rerun
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await applyMigrations(db.url);
      const ids = await db.sql.begin((tx) => seedApp(tx));
      await db.sql`INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
                   VALUES (${ids.tripA}, ${ids.userA}, 'admin', 'A')`;
      await db.sql`INSERT INTO app.document (trip_id, kind, title, r2_key, mime, size_bytes, sha256, sensitivity, source)
                   VALUES (${ids.tripA}, 'passport', 'Passport', 'k1', 'application/pdf', 10, 'abc', 'sensitive', 'upload')`;
      const [destination] = await db.sql<{ id: string }[]>`
        INSERT INTO prices.destination (name, country, airports, default_nights)
        VALUES ('Tokyo', 'JP', ARRAY['HND', 'NRT'], 5) RETURNING id`;
      await db.sql`INSERT INTO prices.season_note (destination_id, month, adjustment, reason)
                   VALUES (${destination?.id ?? ""}, 9, 0.15, 'typhoon season')`;
      const seeded = await snapshot(db.sql);
      expect(seeded.appRows.trip_member).toHaveLength(1);
      expect(seeded.appRows.document).toHaveLength(1);
      expect(seeded.appRows.stop).toHaveLength(1);
      expect(seeded.pricesRows.destination).toHaveLength(1);
      for (let rerun = 1; rerun <= 2; rerun++) {
        await applyMigrations(db.url);
        expect(await snapshot(db.sql), `after rerun ${rerun}`).toEqual(seeded);
      }
    } finally {
      await db.drop();
    }
  });
});
