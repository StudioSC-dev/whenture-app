import type { Db } from "@whenture/db";
import { type SQL, sql } from "drizzle-orm";

/*
 * The two screen queries. Each is exported as a builder that returns the SQL, so the budget run
 * can `EXPLAIN` exactly what a request runs, and as a reader that runs it and maps the rows.
 * Only `prices.destination`, `prices.watch_route`, `prices.window_score` and
 * `prices.flight_price_latest` are read; never price history.
 */

export interface YearQueryParams {
  /** First month, `YYYY-MM`. The query covers it and the 11 months after. */
  from: string;
  /** Include destinations with `is_local`. */
  local: boolean;
}

/** One destination with one of its `window_score` rows, or with nulls when it has none. */
export interface YearRow {
  destinationId: string;
  name: string;
  country: string;
  isLocal: boolean;
  /** `YYYY-MM`, or null for a destination with no score row in the 12 months. */
  month: string | null;
  score: string | null;
  reasons: unknown;
  reasonsVersion: number | null;
  historyDays: number | null;
}

/**
 * Destinations (local ones only when asked) left-joined to their `window_score` rows for the 12
 * months from `from`, by the primary key `(destination_id, month)`. Ordered by name then month;
 * the id breaks a tie between two destinations with the same name.
 */
export function yearQuery(params: YearQueryParams): SQL {
  const start = `${params.from}-01`;
  return sql`
    SELECT d.id AS destination_id,
           d.name,
           d.country,
           d.is_local,
           to_char(w.month, 'YYYY-MM') AS month,
           w.score,
           w.reasons,
           w.reasons_version,
           w.history_days
    FROM prices.destination d
    LEFT JOIN prices.window_score w
      ON w.destination_id = d.id
     AND w.month >= ${start}::date
     AND w.month < (${start}::date + interval '12 months')::date
    WHERE ${params.local}::boolean OR NOT d.is_local
    ORDER BY d.name, d.id, w.month`;
}

type YearDbRow = {
  destination_id: string;
  name: string;
  country: string;
  is_local: boolean;
  month: string | null;
  score: string | null;
  reasons: unknown;
  reasons_version: number | null;
  history_days: number | null;
};

export async function readYear(db: Db, params: YearQueryParams): Promise<YearRow[]> {
  const rows = await db.execute<YearDbRow>(yearQuery(params));
  return rows.map((row) => ({
    destinationId: row.destination_id,
    name: row.name,
    country: row.country,
    isLocal: row.is_local,
    month: row.month,
    score: row.score,
    reasons: row.reasons,
    reasonsVersion: row.reasons_version,
    historyDays: row.history_days,
  }));
}

export interface MonthQueryParams {
  destinationId: string;
  origin: string;
  cabin: string;
  /** `YYYY-MM`. */
  month: string;
}

/** One stored quote, or a row with `filter: null` when the route has no quote in the month. */
export interface MonthRow {
  routeId: string;
  filter: string | null;
  /** `YYYY-MM-DD`. */
  date: string | null;
  nights: number | null;
  /** `price_minor` mapped to a number. The service checks it is a safe integer. */
  priceMinor: number | null;
  currency: string | null;
  /** ISO 8601 in UTC with milliseconds. */
  observedAt: string | null;
}

/**
 * The route is resolved first: the active `watch_route` from `origin` to the destination whose
 * `cabins` contains the cabin, lowest `priority` then lowest `id`. Then `flight_price_latest` is
 * read by its primary key prefix (`route_id`, `cabin`, `filter`, `depart_date` range), only for
 * the filters the route collects. One row per stored quote; no row at all means no such route
 * (or no such destination). A route with no quote in the month gives one row of nulls.
 */
export function monthQuery(params: MonthQueryParams): SQL {
  const start = `${params.month}-01`;
  return sql`
    WITH route AS (
      SELECT r.id, r.filters
      FROM prices.watch_route r
      WHERE r.destination_id = ${params.destinationId}::uuid
        AND r.origin = ${params.origin}
        AND r.active
        AND ${params.cabin}::prices.cabin = ANY (r.cabins)
      ORDER BY r.priority, r.id
      LIMIT 1
    )
    SELECT route.id AS route_id,
           q.filter,
           to_char(q.depart_date, 'YYYY-MM-DD') AS depart_date,
           q.nights,
           q.price_minor::text AS price_minor,
           q.currency,
           to_char(q.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
    FROM route
    LEFT JOIN prices.flight_price_latest q
      ON q.route_id = route.id
     AND q.cabin = ${params.cabin}::prices.cabin
     AND q.filter = ANY (route.filters)
     AND q.depart_date >= ${start}::date
     AND q.depart_date < (${start}::date + interval '1 month')::date
    ORDER BY q.depart_date, q.filter`;
}

type MonthDbRow = {
  route_id: string;
  filter: string | null;
  depart_date: string | null;
  nights: number | null;
  price_minor: string | null;
  currency: string | null;
  observed_at: string | null;
};

export async function readMonth(db: Db, params: MonthQueryParams): Promise<MonthRow[]> {
  const rows = await db.execute<MonthDbRow>(monthQuery(params));
  return rows.map((row) => ({
    routeId: row.route_id,
    filter: row.filter,
    date: row.depart_date,
    nights: row.nights,
    // bigint arrives as text; Number() of a value beyond 2^53 is not a safe integer, which the
    // service rejects instead of serving a rounded price.
    priceMinor: row.price_minor === null ? null : Number(row.price_minor),
    currency: row.currency,
    observedAt: row.observed_at,
  }));
}
