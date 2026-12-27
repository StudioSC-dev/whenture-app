import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as schema from "@whenture/db/schema";
import { getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appSchemaClasses } from "../../../../packages/db/src/schema-classes.ts";
import { applyTripChanges } from "../../src/features/trips/service/index.ts";
import { apiDir } from "../helpers.ts";
import {
  type Harness,
  harness,
  keyCount,
  newId,
  newKey,
  stopAdd,
  type TestUser,
  tokyoKyoto,
  tripState,
} from "./harness.ts";

/* AC9: one transaction and the only write path. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

/** `trip` and every table whose class is `trip`. */
const TRIP_TABLES = new Set(
  Object.entries(appSchemaClasses)
    .filter(([name, rules]) => name === "trip" || rules.class === "trip")
    .map(([name]) => name),
);

/** Drizzle table variables by name, for `db.insert(stop)` style writes. */
const TABLE_OF_VARIABLE = new Map(
  Object.entries(schema)
    .filter(([, value]) => is(value, PgTable))
    .map(([variable, value]) => [variable, getTableName(value as PgTable)]),
);

type Source = { path: string; text: string };

/**
 * Writes to `trip` or a trip-class table: Drizzle `insert`, `update` or `delete` of a table
 * variable, or SQL `INSERT INTO`, `UPDATE`, `DELETE FROM` (in any case) naming the table.
 */
function tripWrites(files: readonly Source[]): string[] {
  const found: string[] = [];
  for (const file of files) {
    for (const match of file.text.matchAll(/\.(insert|update|delete)\(\s*([A-Za-z_]\w*)\s*\)/g)) {
      const table = TABLE_OF_VARIABLE.get(match[2] as string);
      if (table !== undefined && TRIP_TABLES.has(table)) found.push(`${file.path}: ${match[0]}`);
    }
    // SQL keywords match in any case. An unquoted name folds to lower case, as Postgres folds it;
    // a quoted name keeps its case.
    for (const match of file.text.matchAll(
      /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:(?:"app"|app)\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_]\w*))/gi,
    )) {
      const table = match[1] ?? (match[2] as string).toLowerCase();
      if (TRIP_TABLES.has(table)) found.push(`${file.path}: ${match[0]}`);
    }
  }
  return found;
}

function sourcesUnder(dir: string): Source[] {
  const out: Source[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourcesUnder(path));
    else if (path.endsWith(".ts"))
      out.push({ path: relative(apiDir, path), text: readFileSync(path, "utf8") });
  }
  return out;
}

describe("one transaction and the only write path", () => {
  it("a batch whose third change fails writes nothing and stores no key", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const before = await tripState(h.owner, tripId);
    const keys = await keyCount(h.owner, alice.id);
    const reply = await h.change(alice, tripId, [
      stopAdd({ title: "One" }),
      { type: "day.set", date: "2027-02-18", theme: "Two" },
      { type: "stop.update", stopId: newId(), title: "Missing" },
    ]);
    expect(reply.status).toBe(404);
    expect(await tripState(h.owner, tripId)).toEqual(before);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
  });

  it("two concurrent stop.add requests after the same stop both succeed with distinct keys", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const anchor = newId();
    await h.apply(alice, tripId, [stopAdd({ id: anchor, title: "Anchor" })]);
    const [one, two] = await Promise.all([
      h.change(alice, tripId, [stopAdd({ afterStopId: anchor, title: "One" })]),
      h.change(alice, tripId, [stopAdd({ afterStopId: anchor, title: "Two" })]),
    ]);
    expect([one?.status, two?.status]).toEqual([200, 200]);
    const keys = await h.owner<{ sort_key: string }[]>`
      SELECT sort_key FROM app.stop WHERE trip_id = ${tripId}`;
    expect(new Set(keys.map((k) => k.sort_key)).size).toBe(3);
    expect((await tripState(h.owner, tripId)).version).toBe(4);
  });

  it("a 100-change batch applies in order and bumps the version once; 0 or 101 changes are 400", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const id = newId();
    const changes: unknown[] = [stopAdd({ id, title: "v0" })];
    for (let i = 1; i < 100; i++) changes.push({ type: "stop.update", stopId: id, title: `v${i}` });
    const reply = await h.apply(alice, tripId, changes);
    expect(reply.body.tripVersion).toBe(2);
    const [stop] = await h.owner`SELECT title, version FROM app.stop WHERE id = ${id}`;
    expect(stop).toEqual({ title: "v99", version: 100 });

    const before = await tripState(h.owner, tripId);
    const keys = await keyCount(h.owner, alice.id);
    expect((await h.change(alice, tripId, [])).status).toBe(400);
    const tooMany = Array.from({ length: 101 }, () => stopAdd());
    expect((await h.change(alice, tripId, tooMany)).status).toBe(400);
    expect(await tripState(h.owner, tripId)).toEqual(before);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
  });

  it("caller-owned transaction", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const before = await tripState(h.owner, tripId);
    const marker = `marker-${newId()}`;
    await expect(
      h.db.transaction(async (tx) => {
        await applyTripChanges(tx, { userId: alice.id, origin: "api" }, tripId, [
          stopAdd({ title: "Inside" }),
          { type: "day.set", date: "2027-02-19", theme: "Inside" },
        ]);
        await tx.execute(sql`
          INSERT INTO app.idempotency_key (user_id, key, request_hash, status)
          VALUES (${alice.id}, ${marker}, 'test', 200)`);
        throw new Error("caller fails after the change");
      }),
    ).rejects.toThrow("caller fails after the change");
    expect(await tripState(h.owner, tripId)).toEqual(before);
    const [marked] = await h.owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.idempotency_key WHERE key = ${marker}`;
    expect(marked?.n).toBe(0);
  });

  it("only write path to trip data", () => {
    expect(TRIP_TABLES.has("trip")).toBe(true);
    expect(TRIP_TABLES.has("stop")).toBe(true);
    expect(TRIP_TABLES.has("place_lookup")).toBe(false);
    const files = [...sourcesUnder(join(apiDir, "src")), ...sourcesUnder(join(apiDir, "scripts"))];
    const outside = files.filter((f) => !f.path.startsWith("src/features/trips/service/"));
    expect(outside.length).toBeGreaterThan(10);
    expect(tripWrites(outside)).toEqual([]);
    // The service itself does write: the scan is not blind.
    expect(
      tripWrites(files.filter((f) => f.path.startsWith("src/features/trips/service/"))).length,
    ).toBeGreaterThan(0);
    // A planted write outside the service fails the scan, in either form.
    const planted: Source[] = [
      {
        path: "src/features/planted.ts",
        text: "await tx.execute(sql`UPDATE app.stop SET title = 'x'`);",
      },
      { path: "scripts/planted.ts", text: "await db.insert(tripMember).values(row);" },
      { path: "src/planted.ts", text: 'sql`DELETE FROM "app"."trip_day" WHERE true`' },
    ];
    // SQL keywords and unquoted names are case-insensitive, so a lowercase write is caught too.
    planted.push(
      { path: "src/lower.ts", text: "await tx.execute(sql`update app.stop set title = 'x'`);" },
      { path: "src/mixed.ts", text: "sql`Insert Into APP.Trip_City (id) VALUES (1)`" },
    );
    expect(tripWrites([...outside, ...planted])).toEqual([
      "src/features/planted.ts: UPDATE app.stop",
      "scripts/planted.ts: .insert(tripMember)",
      'src/planted.ts: DELETE FROM "app"."trip_day"',
      "src/lower.ts: update app.stop",
      "src/mixed.ts: Insert Into APP.Trip_City",
    ]);
    // A quoted name keeps its case, so "Stop" is not the stop table.
    expect(
      tripWrites([{ path: "src/quoted.ts", text: 'sql`UPDATE app."Stop" SET x = 1`' }]),
    ).toEqual([]);
  });

  it("an edit, trip.delete and a later change roll back together and store no key", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const before = await tripState(h.owner, tripId);
    const keys = await keyCount(h.owner, alice.id);
    const reply = await h.change(alice, tripId, [
      { type: "trip.update", title: "Edited" },
      { type: "trip.delete" },
      { type: "day.set", date: "2027-02-18", theme: "After" },
    ]);
    expect(reply.status).toBe(404);
    expect(reply.body.code).toBe("not_found");
    expect(await tripState(h.owner, tripId)).toEqual(before);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
  });

  it("the same new stop id in two trips at once: one succeeds, the other is 409 and stores nothing", async () => {
    const a = await h.createTrip(alice, tokyoKyoto());
    const b = await h.createTrip(alice, tokyoKyoto());
    const beforeA = await tripState(h.owner, a);
    const beforeB = await tripState(h.owner, b);
    const keys = await keyCount(h.owner, alice.id);
    const id = newId();
    const [ra, rb] = await Promise.all([
      h.change(alice, a, [stopAdd({ id })], newKey()),
      h.change(alice, b, [stopAdd({ id })], newKey()),
    ]);
    const statuses = [ra?.status, rb?.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = ra?.status === 409 ? a : b;
    const loserBefore = loser === a ? beforeA : beforeB;
    expect(await tripState(h.owner, loser)).toEqual(loserBefore);
    expect(await keyCount(h.owner, alice.id)).toBe(keys + 1);
  });
});
