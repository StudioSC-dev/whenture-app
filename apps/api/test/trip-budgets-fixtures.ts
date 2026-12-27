import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { type BudgetResult, checkTripQuery } from "../scripts/budget-checks.ts";

/*
 * Shared fixtures for the trip budget tests: EXPLAIN plans per table and a fake `db.execute`
 * that records each statement and answers EXPLAIN and catalog reads.
 */

export const dialect = new PgDialect();

export function explain(executionMs: number, plan: Record<string, unknown>): unknown {
  return [{ Plan: plan, "Planning Time": 0.1, "Execution Time": executionMs }];
}

export const scan = (type: string, relation: string, index?: string) => ({
  "Node Type": type,
  "Relation Name": relation,
  ...(index === undefined ? {} : { "Index Name": index }),
});

/** Per table: its trip index, an index that does not lead with trip_id, and the catalog map. */
export const TABLES = {
  stop: {
    tripIndex: "stop_trip_day_idx",
    otherIndex: "stop_date_trip_idx", // trip_id is a later column
    leading: { stop_trip_day_idx: "trip_id", stop_date_trip_idx: "date", stop_pkey: "id" },
  },
  cost_item: {
    tripIndex: "cost_item_trip_category_idx",
    otherIndex: "cost_item_category_trip_idx", // trip_id is a later column
    leading: {
      cost_item_trip_category_idx: "trip_id",
      cost_item_category_trip_idx: "category",
      cost_item_pkey: "id",
    },
  },
} as const;

export type Table = keyof typeof TABLES;

/** `trip_member` for the trip list budget: the index that starts with user_id, and the others. */
export const TRIP_MEMBER_LEADING = {
  trip_member_pkey: "trip_id",
  trip_member_user_trip_idx: "user_id",
} as const;

/** A passing trip list plan: trip_member by its user_id index, then trip by primary key. */
export const tripListPlan = () => ({
  "Node Type": "Nested Loop",
  Plans: [
    scan("Index Scan", "trip_member", "trip_member_user_trip_idx"),
    scan("Index Scan", "trip", "trip_pkey"),
  ],
});

/** The indexes of `booking`, with their first columns. */
export const BOOKING_LEADING = {
  booking_pkey: "id",
  booking_id_trip_uq: "id",
  booking_trip_type_idx: "trip_id",
} as const;

/** A passing bookings plan: booking by its trip_id index, next to its stops. */
export const bookingsPlan = () => ({
  "Node Type": "Nested Loop",
  Plans: [
    scan("Index Scan", "booking", "booking_trip_type_idx"),
    scan("Index Scan", "stop", "stop_trip_day_idx"),
  ],
});

export const tripPlan = (table: Table) => ({
  "Node Type": "Sort",
  Plans: [scan("Index Scan", table, TABLES[table].tripIndex)],
});
export const bitmapPlan = (table: Table) => ({
  "Node Type": "Bitmap Heap Scan",
  "Relation Name": table,
  Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": TABLES[table].tripIndex }],
});
export const seqPlan = (table: Table) => ({
  "Node Type": "Sort",
  Plans: [scan("Seq Scan", table)],
});
export const mixedPlan = (table: Table) => ({
  "Node Type": "Append",
  Plans: [scan("Index Scan", table, TABLES[table].tripIndex), scan("Seq Scan", table)],
});
export const nonLeadingPlan = (table: Table) => ({
  "Node Type": "Sort",
  Plans: [scan("Index Scan", table, TABLES[table].otherIndex)],
});

export const BUDGET_NAMES = {
  stop: "trip itinerary query",
  cost_item: "trip cost by category query",
};

export function check(
  table: Table,
  plan: Record<string, unknown>,
  ms = 0.1,
  limitMs = 5,
): BudgetResult {
  return checkTripQuery({
    budget: BUDGET_NAMES[table],
    explains: [1, 2, 3, 4, 5].map(() => explain(ms, plan)),
    limitMs,
    table,
    leadingColumns: TABLES[table].leading,
  });
}

/**
 * The execution times of the six EXPLAIN runs of one query (one warm-up, five measured) whose
 * median is `medianMs`. Every run differs: the warm-up is far slower, one measured run is an
 * outlier and the first measured run is below the median, so a first-sample, a mean or a
 * median-with-warm-up implementation lands on the wrong side of the limit.
 */
export function runTimes(medianMs: number): number[] {
  return [medianMs + 40, medianMs - 0.3, medianMs + 0.2, medianMs, medianMs + 3, medianMs - 0.1];
}

/**
 * A fake `db.execute`: records each statement and answers EXPLAIN and catalog reads. The trip
 * list query (`trip_member`) has a median of `medianMs.trip_member` and the bookings query one of
 * `medianMs.booking`, 1 ms when not given. `bookingPlans` gives the plan of each of the bookings
 * query's six runs.
 */
export function fakeDb(
  medianMs: Record<Table, number> & { trip_member?: number; booking?: number },
  bookingPlans: (run: number) => Record<string, unknown> = bookingsPlan,
) {
  const sent: { text: string; params: unknown[] }[] = [];
  const runs: Record<Table | "trip_member" | "booking", number> = {
    stop: 0,
    cost_item: 0,
    trip_member: 0,
    booking: 0,
  };
  const db = {
    execute: (async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      sent.push({ text, params });
      if (text.includes("prices.")) {
        return [{ "QUERY PLAN": explain(0.1, { "Node Type": "Result" }) }];
      }
      // First: the bookings query reads trip_member and stop too.
      if (text.includes("app.booking") || params.includes("booking")) {
        if (text.includes("pg_index")) {
          return Object.entries(BOOKING_LEADING).map(([index_name, first_column]) => ({
            index_name,
            first_column,
          }));
        }
        const times = runTimes(medianMs.booking ?? 1);
        const run = runs.booking++;
        const ms = times[run % times.length] as number;
        return [{ "QUERY PLAN": explain(ms, bookingPlans(run)) }];
      }
      if (text.includes('"app"."trip_member"') || params.includes("trip_member")) {
        if (text.includes("pg_index")) {
          return Object.entries(TRIP_MEMBER_LEADING).map(([index_name, first_column]) => ({
            index_name,
            first_column,
          }));
        }
        const times = runTimes(medianMs.trip_member ?? 1);
        const ms = times[runs.trip_member++ % times.length] as number;
        return [{ "QUERY PLAN": explain(ms, tripListPlan()) }];
      }
      const table: Table =
        text.includes('"app"."stop"') || params.includes("stop") ? "stop" : "cost_item";
      if (text.includes("pg_index")) {
        return Object.entries(TABLES[table].leading).map(([index_name, first_column]) => ({
          index_name,
          first_column,
        }));
      }
      const times = runTimes(medianMs[table]);
      const ms = times[runs[table]++ % times.length] as number;
      return [{ "QUERY PLAN": explain(ms, tripPlan(table)) }];
    }) as never,
  };
  return { db, sent };
}
