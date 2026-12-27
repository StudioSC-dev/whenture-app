import { readFile } from "node:fs/promises";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookingFiles } from "../src/index.ts";
import { ownerClient } from "../src/setup.ts";
import { startTestDatabase, type TestDatabase } from "../src/testing.ts";

// Its own container: perf.sql adds about a million rows that the other files must not see.
let database: TestDatabase;
let sql: ReturnType<typeof ownerClient>;

beforeAll(async () => {
  database = await startTestDatabase();
  sql = ownerClient(database.ownerUrl);
  for (const file of ["perf.sql", "perf-api.sql"]) {
    await sql.unsafe(await readFile(new URL(`../seed/${file}`, import.meta.url), "utf8"));
  }
}, 600_000);

afterAll(async () => {
  await sql?.end();
  await database?.stop();
});

/** The trip the trip-query budgets measure (the one docs/reference/perf-queries.sql uses). */
const BUDGET_TRIP = "00000000-0000-7000-a000-000000000500";

const routeIds = [1, 2, 3, 4, 5].map(
  (r) => `00000000-0000-7000-8000-${String(r).padStart(12, "0")}`,
);

describe("perf-api-seed", () => {
  it("perf-api-seed", async () => {
    const [counts] = await sql<
      { destinations: number; local: number; scores: number; identities: number }[]
    >`SELECT (SELECT count(*)::int FROM prices.destination) AS destinations,
             (SELECT count(*)::int FROM prices.destination WHERE is_local) AS local,
             (SELECT count(*)::int FROM prices.window_score) AS scores,
             (SELECT count(*)::int FROM app.user_identity) AS identities`;
    expect(counts).toEqual({ destinations: 50, local: 10, scores: 1200, identities: 1 });

    const routes = await sql<{ id: string; origin: string; cabins: string[]; filters: string[] }[]>`
      SELECT id, origin, cabins::text[] AS cabins, filters::text[] AS filters
      FROM prices.watch_route WHERE active ORDER BY id`;
    expect(routes.map((r) => r.id)).toEqual(routeIds);
    expect(routes.every((r) => r.origin === "MNL")).toBe(true);

    // Cabins and filters match the combinations perf.sql loaded prices for.
    for (const route of routes) {
      const combos = await sql<{ cabin: string; filter: string }[]>`
        SELECT DISTINCT cabin::text AS cabin, filter::text AS filter
        FROM prices.flight_price_latest WHERE route_id = ${route.id}`;
      const expected = new Set(combos.map((c) => `${c.cabin}/${c.filter}`));
      const declared = new Set(
        route.cabins.flatMap((cabin) => route.filters.map((filter) => `${cabin}/${filter}`)),
      );
      expect(declared).toEqual(expected);
    }

    const perMonth = await sql<{ n: number; months: number; destinations: number }[]>`
      SELECT count(*)::int AS n, count(DISTINCT month)::int AS months,
             count(DISTINCT destination_id)::int AS destinations
      FROM prices.window_score`;
    expect(perMonth[0]).toEqual({ n: 1200, months: 24, destinations: 50 });
    const bad = await sql`
      SELECT destination_id FROM prices.window_score GROUP BY destination_id
      HAVING count(*) <> 24 OR count(DISTINCT month) <> 24
          OR min(month) <> '2026-11-01' OR max(month) <> '2028-10-01'`;
    expect(bad).toHaveLength(0);
    const reasons = await sql`
      SELECT 1 FROM prices.window_score
      WHERE jsonb_typeof(reasons) <> 'array' OR jsonb_array_length(reasons) <> 3`;
    expect(reasons).toHaveLength(0);

    const linked = await sql`
      SELECT 1 FROM app.user_identity i JOIN app.app_user u ON u.id = i.user_id
      WHERE u.id = '00000000-0000-7000-9000-000000000501'`;
    expect(linked).toHaveLength(1);
  });

  it("perf-api-seed adds trip members and coordinates for the trip budgets", async () => {
    const [members] = await sql<{ owners: number; perf: number; budgetTrip: number }[]>`
      SELECT (SELECT count(*)::int FROM app.trip_member m JOIN app.trip t ON t.id = m.trip_id
               WHERE m.user_id = t.owner_id AND m.role = 'admin') AS owners,
             (SELECT count(*)::int FROM app.trip_member
               WHERE user_id = '00000000-0000-7000-9000-000000000501' AND role = 'admin') AS perf,
             (SELECT count(*)::int FROM app.trip_member
               WHERE user_id = '00000000-0000-7000-9000-000000000501' AND trip_id = ${BUDGET_TRIP}) AS "budgetTrip"`;
    expect(members).toEqual({ owners: 1000, perf: 20, budgetTrip: 1 });

    const stops = await sql<{ date: string; lat: number | null; lng: number | null }[]>`
      SELECT date::text AS date, (place_snapshot->>'lat')::float8 AS lat, (place_snapshot->>'lng')::float8 AS lng
      FROM app.stop WHERE trip_id = ${BUDGET_TRIP} AND deleted_at IS NULL`;
    expect(stops).toHaveLength(50);
    expect(stops.every((s) => s.lat !== null && s.lng !== null)).toBe(true);
    const days = new Set(stops.map((s) => s.date));
    // Consecutive pairs on the same day: 50 stops over 11 days.
    expect(stops.length - days.size).toBe(39);
  });

  it("perf seed gives each trip 10 bookings, each with one stop and with no cost", async () => {
    const [counts] = await sql<{ bookings: number; linked: number; perTrip: number[] }[]>`
      SELECT (SELECT count(*)::int FROM app.booking) AS bookings,
             (SELECT count(DISTINCT b.id)::int FROM app.booking b
                JOIN app.stop s ON s.booking_id = b.id AND s.trip_id = b.trip_id) AS linked,
             (SELECT array_agg(DISTINCT n) FROM (SELECT count(*)::int AS n FROM app.stop
               WHERE booking_id IS NOT NULL GROUP BY trip_id) x) AS "perTrip"`;
    expect(counts).toEqual({ bookings: 10_000, linked: 10_000, perTrip: [10] });
    // A confirmed, priced booking would need its own cost item, and the cost counts are fixed.
    const counting = await sql`
      SELECT 1 FROM app.booking WHERE status = 'confirmed' OR details->>'price' IS NOT NULL`;
    expect(counting).toHaveLength(0);
  });

  it("perf seed gives each booking one file that the bookings read returns", async () => {
    const trips = await sql<{ id: string }[]>`SELECT id FROM app.trip ORDER BY id LIMIT 1`;
    const query = new PgDialect().sqlToQuery(bookingFiles(trips[0]?.id ?? ""));
    const perBooking = await sql.unsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM ${query.sql} GROUP BY d.booking_id`,
      query.params as never[],
    );
    expect(perBooking.map((row) => row.n)).toEqual(Array(10).fill(1));
    const [files] = await sql<{ n: number; bookings: number }[]>`
      SELECT count(*)::int AS n, count(DISTINCT booking_id)::int AS bookings FROM app.document`;
    expect(files).toEqual({ n: 10_000, bookings: 10_000 });
  });

  it("perf seed assigns two currencies deterministically and preserves expected counts", async () => {
    const [counts] = await sql<{ trips: number; stops: number; costs: number; deleted: number }[]>`
      SELECT (SELECT count(*)::int FROM app.trip) AS trips,
             (SELECT count(*)::int FROM app.stop) AS stops,
             (SELECT count(*)::int FROM app.cost_item) AS costs,
             (SELECT count(*)::int FROM app.cost_item WHERE deleted_at IS NOT NULL) AS deleted`;
    expect(counts).toEqual({ trips: 1000, stops: 50000, costs: 30000, deleted: 0 });

    const perCurrency = await sql<{ currency: string; n: number }[]>`
      SELECT currency, count(*)::int AS n FROM app.cost_item GROUP BY currency ORDER BY currency`;
    expect(perCurrency).toEqual([
      { currency: "JPY", n: 20000 },
      { currency: "PHP", n: 10000 },
    ]);

    // The trip the budgets measure: a category holds live items in both currencies.
    const both = await sql<{ category: string; currencies: number }[]>`
      SELECT category::text AS category, count(DISTINCT currency)::int AS currencies
      FROM app.cost_item
      WHERE trip_id = ${BUDGET_TRIP} AND deleted_at IS NULL
      GROUP BY category HAVING count(DISTINCT currency) = 2`;
    expect(both.length).toBeGreaterThan(0);

    // Seeding again gives the same assignment (amounts are random, so they are not compared).
    const fingerprint = async (db: typeof sql) => {
      const [row] = await db<{ digest: string }[]>`
        SELECT md5(string_agg(source_id || ':' || category || ':' || currency, ',' ORDER BY source_id)) AS digest
        FROM app.cost_item`;
      return row?.digest;
    };
    const before = await fingerprint(sql);
    const text = await readFile(new URL("../seed/perf.sql", import.meta.url), "utf8");
    const insert = /INSERT INTO app\.cost_item[\s\S]*?;/.exec(text)?.[0];
    expect(insert).toBeDefined();
    const marker = new Error("rollback");
    let after: string | undefined;
    try {
      await sql.begin(async (tx) => {
        await tx`DELETE FROM app.cost_item`;
        await tx.unsafe(insert ?? "");
        after = await fingerprint(tx as unknown as typeof sql);
        throw marker;
      });
    } catch (error) {
      if (error !== marker) throw error;
    }
    expect(before).toBeDefined();
    expect(after).toBe(before);
  });

  it("perf-api-seed ends with ANALYZE", async () => {
    const text = await readFile(new URL("../seed/perf-api.sql", import.meta.url), "utf8");
    const statements = text
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.at(-1)).toBe("ANALYZE");
  });
});
