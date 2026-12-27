import {
  type Db,
  tripBookings,
  tripCostByCategory,
  tripItinerary,
  tripsForUser,
} from "@whenture/db";
import { type SQLWrapper, sql } from "drizzle-orm";
import {
  type BudgetResult,
  checkTripListQuery,
  checkTripQuery,
  type Limits,
} from "./budget-checks.ts";

/*
 * The two trip-screen query budgets (STU-758): Q5 the itinerary and Q6 cost by category, each
 * measured on the performance seed for one seeded trip. They run the exported builders from
 * `@whenture/db`, the very queries a trip route will run, never a copy of the SQL.
 */

/** A seeded trip (perf.sql: 1,000 trips with 50 stops and 30 cost items each). */
export const TRIP_ID = "00000000-0000-7000-a000-000000000500";

/** The perf user (perf-api.sql): an admin of 20 seeded trips, `TRIP_ID` among them. */
export const PERF_USER_ID = "00000000-0000-7000-9000-000000000501";

/** The first page of the trip list, as `GET /v1/trips` asks for it by default. */
export const TRIP_LIST_LIMIT = 50;

export const QUERY_RUNS = 5;

export interface TripBudget {
  budget: string;
  /** The table the query reads; its plan needs a `trip_id` index and no sequential scan. */
  table: "stop" | "cost_item";
  limit: keyof Limits;
  build: (tripId: string) => SQLWrapper;
}

export const TRIP_BUDGETS: readonly TripBudget[] = [
  {
    budget: "trip itinerary query",
    table: "stop",
    limit: "itineraryQueryMs",
    build: tripItinerary,
  },
  {
    budget: "trip cost by category query",
    table: "cost_item",
    limit: "costQueryMs",
    build: tripCostByCategory,
  },
];

/** `EXPLAIN (ANALYZE, FORMAT JSON)` of `query`: one warm-up, then `QUERY_RUNS` measured. */
export async function explainRuns(db: Pick<Db, "execute">, query: SQLWrapper): Promise<unknown[]> {
  const explain = async () => {
    const rows = await db.execute<{ "QUERY PLAN": unknown }>(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`,
    );
    const plan = rows[0]?.["QUERY PLAN"];
    return typeof plan === "string" ? (JSON.parse(plan) as unknown) : plan;
  };
  await explain();
  const plans: unknown[] = [];
  for (let i = 0; i < QUERY_RUNS; i++) plans.push(await explain());
  return plans;
}

/** Each index of `app.<table>` with the name of its first column (expression indexes are skipped). */
export async function leadingColumns(
  db: Pick<Db, "execute">,
  table: string,
): Promise<Record<string, string>> {
  const rows = await db.execute<{ index_name: string; first_column: string }>(sql`
    SELECT i.relname AS index_name, a.attname AS first_column
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.indkey[0]
    WHERE n.nspname = 'app' AND t.relname = ${table}`);
  return Object.fromEntries(rows.map((row) => [row.index_name, row.first_column]));
}

/** Measures both trip budgets against the same trip, one result each, in a fixed order. */
export async function measureTripBudgets(
  db: Pick<Db, "execute">,
  limits: Limits,
  tripId: string = TRIP_ID,
): Promise<BudgetResult[]> {
  const results: BudgetResult[] = [];
  for (const entry of TRIP_BUDGETS) {
    results.push(
      checkTripQuery({
        budget: entry.budget,
        explains: await explainRuns(db, entry.build(tripId)),
        limitMs: limits[entry.limit],
        table: entry.table,
        leadingColumns: await leadingColumns(db, entry.table),
      }),
    );
  }
  return results;
}

/**
 * The trip list query budget: the exported `tripsForUser` builder for the perf user's first page,
 * which must read `trip_member` through an index that starts with `user_id` and scan neither
 * `trip` nor `trip_member` sequentially.
 */
export async function measureTripListBudget(
  db: Pick<Db, "execute">,
  limits: Limits,
  userId: string = PERF_USER_ID,
): Promise<BudgetResult> {
  return checkTripListQuery({
    budget: "trip list query",
    explains: await explainRuns(db, tripsForUser(userId, null, TRIP_LIST_LIMIT)),
    limitMs: limits.tripListQueryMs,
    leadingColumns: await leadingColumns(db, "trip_member"),
  });
}

/**
 * The bookings query budget: the whole statement `GET /v1/trips/{tripId}/bookings` runs, for one
 * seeded trip and a member of it. It must read `booking` through an index that starts with
 * `trip_id` and never scan it sequentially.
 */
export async function measureBookingsBudget(
  db: Pick<Db, "execute">,
  limits: Limits,
  tripId: string = TRIP_ID,
  userId: string = PERF_USER_ID,
): Promise<BudgetResult> {
  return checkTripQuery({
    budget: "trip bookings query",
    explains: await explainRuns(db, tripBookings(tripId, userId)),
    limitMs: limits.bookingsQueryMs,
    table: "booking",
    leadingColumns: await leadingColumns(db, "booking"),
  });
}
