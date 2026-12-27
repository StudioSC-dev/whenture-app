import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { BookingsResponse } from "@whenture/contracts";
import { createDb, type Db, tripBookings, tripsForUser } from "@whenture/db";
import { startTestDatabase, type TestDatabase } from "@whenture/db/testing";
import { FakeRouting } from "@whenture/ports/fakes";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { indexScanNames, readLimits } from "../scripts/budget-checks.ts";
import {
  explainRuns,
  leadingColumns,
  measureBookingsBudget,
  measureTripBudgets,
  measureTripListBudget,
  PERF_USER_ID,
  TRIP_ID,
  TRIP_LIST_LIMIT,
} from "../scripts/trip-budgets.ts";
import { getBookings } from "../src/features/trips/reads.ts";

/** Every scan node in an EXPLAIN plan, as "node type on relation using index". */
function scans(plan: unknown): string[] {
  if (Array.isArray(plan)) return plan.flatMap(scans);
  if (typeof plan !== "object" || plan === null) return [];
  const node = plan as Record<string, unknown>;
  const here =
    typeof node["Relation Name"] === "string"
      ? [
          `${String(node["Node Type"])} on ${node["Relation Name"]}${
            typeof node["Index Name"] === "string" ? ` using ${node["Index Name"]}` : ""
          }`,
        ]
      : [];
  return [...here, ...Object.values(node).flatMap(scans)];
}

/*
 * The trip budgets against a real Postgres 18 loaded with the performance seed, through the API
 * login. Its own container: perf.sql (and perf-api.sql's perf user) adds about a million rows that other files must not see.
 */

let database: TestDatabase;
let owner: ReturnType<typeof postgres>;
let db: Db;

beforeAll(async () => {
  database = await startTestDatabase();
  owner = postgres(database.ownerUrl, { max: 1, onnotice: () => {} });
  for (const name of ["perf.sql", "perf-api.sql"]) {
    const file = fileURLToPath(new URL(`../../../packages/db/seed/${name}`, import.meta.url));
    await owner.unsafe(await readFile(file, "utf8"));
  }
  db = createDb(database.apiUrl, { role: "api", max: 1 });
}, 600_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await owner?.end();
  await database?.stop();
});

describe("trip budgets on the performance seed", () => {
  it("trip budgets measure the selected seeded trip as the api login", async () => {
    // The trip has live costs in both currencies within one category.
    const both = await owner<{ category: string }[]>`
      SELECT category::text AS category FROM app.cost_item
      WHERE trip_id = ${TRIP_ID} AND deleted_at IS NULL
      GROUP BY category HAVING count(DISTINCT currency) = 2`;
    expect(both.length).toBeGreaterThan(0);
    const [stops] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.stop WHERE trip_id = ${TRIP_ID} AND deleted_at IS NULL`;
    expect(stops?.n).toBe(50);

    // Generous limits: only the plan checks decide here, never machine load.
    const limits = readLimits({
      BUDGET_ITINERARY_QUERY_MS: "1000",
      BUDGET_COST_QUERY_MS: "1000",
    });
    const results = await measureTripBudgets(db, limits, TRIP_ID);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(results[0]?.line).toMatch(
      /^PASS trip itinerary query: .*trip_id index stop_trip_day_idx/,
    );
    expect(results[1]?.line).toMatch(
      /^PASS trip cost by category query: .*trip_id index cost_item_/,
    );
    // A limit nothing can meet fails each query on its own.
    const tight = await measureTripBudgets(
      db,
      readLimits({ BUDGET_ITINERARY_QUERY_MS: "0.000001", BUDGET_COST_QUERY_MS: "1000" }),
      TRIP_ID,
    );
    expect(tight.map((r) => r.ok)).toEqual([false, true]);
  });

  it("leading columns come from the real indexes, not the later columns", async () => {
    const stop = await leadingColumns(db, "stop");
    expect(stop.stop_trip_day_idx).toBe("trip_id"); // (trip_id, date, sort_key)
    expect(stop.stop_id_trip_uq).toBe("id"); // (id, trip_id): trip_id is only a later column
    expect(stop.stop_pkey).toBe("id");

    const cost = await leadingColumns(db, "cost_item");
    expect(cost.cost_item_trip_category_idx).toBe("trip_id");
    expect(cost.cost_item_trip_key_idx).toBe("trip_id");
    expect(cost.cost_item_id_trip_uq).toBe("id"); // (id, trip_id)
    expect(cost.cost_item_source_idx).toBe("source");

    // Exactly the indexes that start with trip_id are reported as such.
    const lead = (map: Record<string, string>) =>
      Object.keys(map)
        .filter((name) => map[name] === "trip_id")
        .sort();
    expect(lead(stop)).toEqual(["stop_trip_day_idx"]);
    expect(lead(cost)).toEqual(["cost_item_trip_category_idx", "cost_item_trip_key_idx"]);
  });

  it("the trip list query reads trip_member by its user_id index on the performance seed", async () => {
    const [member] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.trip_member WHERE user_id = ${PERF_USER_ID}`;
    expect(member?.n).toBeGreaterThan(0);
    const result = await measureTripListBudget(
      db,
      readLimits({ BUDGET_TRIP_LIST_QUERY_MS: "1000" }),
    );
    expect(result.ok, result.line).toBe(true);
    expect(result.line).toMatch(
      /^PASS trip list query: .*user_id index trip_member_\w+, no seq scan/,
    );
    const members = await leadingColumns(db, "trip_member");
    expect(Object.values(members)).toContain("user_id");
  });

  it("bookings query budget: the real plan passes and the statement returns the seeded bookings", async () => {
    // A generous limit: only the plan decides here. The budgets CI job enforces the 5 ms.
    const result = await measureBookingsBudget(
      db,
      readLimits({ BUDGET_BOOKINGS_QUERY_MS: "1000" }),
    );
    expect(result.ok, result.line).toBe(true);
    expect(result.line).toMatch(
      /^PASS trip bookings query: .*trip_id index booking_trip_type_idx, no seq scan/,
    );

    type Row = { role: string; bookings: { id: string; stopIds: string[]; files: unknown[] }[] };
    const [row] = (await db.execute(tripBookings(TRIP_ID, PERF_USER_ID))) as unknown as Row[];
    expect(row?.role).toBe("admin");
    expect(row?.bookings).toHaveLength(10);
    const linked = await owner<{ id: string; bookingId: string }[]>`
      SELECT id, booking_id AS "bookingId" FROM app.stop
       WHERE trip_id = ${TRIP_ID} AND deleted_at IS NULL AND booking_id IS NOT NULL`;
    expect(linked).toHaveLength(10);
    const seeded = await owner<{ id: string; bookingId: string }[]>`
      SELECT id, booking_id AS "bookingId" FROM app.document WHERE trip_id = ${TRIP_ID}`;
    expect(seeded).toHaveLength(10);
    for (const booking of row?.bookings ?? []) {
      expect(booking.files).toEqual([
        {
          id: seeded.find((f) => f.bookingId === booking.id)?.id,
          name: "ticket.pdf",
          contentType: "application/pdf",
          sizeBytes: 200_000,
          addedAt: expect.any(String),
        },
      ]);
      expect(booking.stopIds).toEqual(
        linked.filter((s) => s.bookingId === booking.id).map((s) => s.id),
      );
      expect(booking.stopIds).toHaveLength(1);
    }
    // The seeded details are valid, so the route can answer with them.
    const read = await getBookings({ db, routing: new FakeRouting() }, PERF_USER_ID, TRIP_ID);
    expect(BookingsResponse.parse(read).bookings).toHaveLength(10);
  });

  it("the trip list plan reads trip_member by trip_member_user_trip_idx and each trip by its primary key", async () => {
    const [plan] = await explainRuns(db, tripsForUser(PERF_USER_ID, null, TRIP_LIST_LIMIT));
    const found = scans(plan);
    const all = found.join("; ");
    // Neither table is read sequentially.
    expect(
      found.filter((s) => s.startsWith("Seq Scan")),
      all,
    ).toEqual([]);
    // trip_member only through its (user_id, trip_id) index; trip only through its primary key.
    const indexes = indexScanNames(plan);
    expect(indexes, all).toContain("trip_member_user_trip_idx");
    expect(indexes, all).toContain("trip_pkey");
    expect(new Set(indexes), all).toEqual(new Set(["trip_member_user_trip_idx", "trip_pkey"]));
    expect(
      found.filter((s) => s.includes(" on trip ")),
      all,
    ).toEqual(["Index Scan on trip using trip_pkey"]);
  });
});
