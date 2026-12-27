import { readFile } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { describe, expect, inject, it } from "vitest";
import { applyRoles, migrationsFolder } from "../src/setup.ts";
import { dumpRows, readCatalog } from "./catalog.ts";
import {
  createScratchDatabase,
  journalEntries,
  migrationsPrefix,
  type ScratchDatabase,
} from "./legacy-db.ts";

/* STU-932 AC1: restaurant is a booking type. */

const ENUM = ["flight", "hotel", "train", "restaurant", "activity", "car", "other"];

/**
 * This ticket's migration, the folder that ends just before it and the folder that ends with it.
 * Later migrations are left out, so they cannot change the result.
 */
async function folders() {
  const entries = await journalEntries();
  const at = entries.findIndex((e) => e.tag.endsWith("_restaurant_booking"));
  if (at < 0) throw new Error("no restaurant booking migration in the journal");
  return {
    tag: entries[at]?.tag ?? "",
    before: await migrationsPrefix(at),
    through: await migrationsPrefix(at + 1),
  };
}

async function bookingTypes(db: ScratchDatabase): Promise<string[]> {
  const rows = await db.sql<{ label: string }[]>`
    SELECT e.enumlabel AS label FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'app' AND t.typname = 'booking_type' ORDER BY e.enumsortorder`;
  return rows.map((r) => r.label);
}

describe("restaurant is a booking type", () => {
  it("the migration holds only the ALTER TYPE", async () => {
    const { tag } = await folders();
    const text = await readFile(join(migrationsFolder, `${tag}.sql`), "utf8");
    expect(text.trim()).toBe(
      `ALTER TYPE "app"."booking_type" ADD VALUE 'restaurant' BEFORE 'activity';`,
    );
  });

  it("an empty database migrates to it, every migration in one run", async () => {
    const { through } = await folders();
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await db.migrateWith(through);
      expect(await bookingTypes(db)).toEqual(ENUM);
    } finally {
      await db.drop();
    }
  });

  it("a filled database keeps its rows, and the API login can insert a restaurant", async () => {
    const { before, through } = await folders();
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await db.migrateWith(before);
      await db.sql.unsafe(
        await readFile(new URL("../sql/partitions.sql", import.meta.url), "utf8"),
      );
      await applyRoles(db.url);
      const old = ENUM.filter((type) => type !== "restaurant");
      expect(await bookingTypes(db)).toEqual(old);
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO app.app_user (email) VALUES ('booking-type@example.test') RETURNING id`;
      const userId = user?.id ?? "";
      const [trip] = await db.sql<{ id: string }[]>`
        INSERT INTO app.trip (owner_id, title) VALUES (${userId}, 'Filled') RETURNING id`;
      const tripId = trip?.id ?? "";
      for (const type of old) {
        await db.sql`
          INSERT INTO app.booking (trip_id, type, status, provider, details, source, created_by)
          VALUES (${tripId}, ${type}, 'confirmed', ${`Provider ${type}`}, '{"old":true}', 'manual', ${userId})`;
      }
      const { tables } = await readCatalog(db.sql, "app");
      const rows = await dumpRows(db.sql, "app", tables);
      expect(JSON.stringify(rows)).toContain("Provider car");

      await db.migrateWith(through);
      expect(await bookingTypes(db)).toEqual(ENUM);
      expect(await dumpRows(db.sql, "app", tables)).toEqual(rows);

      const apiUrl = new URL(inject("db").apiUrl);
      apiUrl.pathname = new URL(db.url).pathname;
      const api = postgres(apiUrl.toString(), { max: 1, onnotice: () => {} });
      try {
        const inserted = await api`
          INSERT INTO app.booking (trip_id, type, source, created_by)
          VALUES (${tripId}, 'restaurant', 'manual', ${userId}) RETURNING type::text AS type`;
        expect(inserted).toEqual([{ type: "restaurant" }]);
      } finally {
        await api.end();
      }
    } finally {
      await db.drop();
    }
  });
});
