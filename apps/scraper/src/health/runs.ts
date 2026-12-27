import { scrapeRun } from "@whenture/db/schema";
import { sql as dsql } from "drizzle-orm";
import type { Sql } from "postgres";
import type { RunOutcome } from "../jobs/backoff.ts";
import type { Tx } from "../store/observations.ts";

export type RunRecord = {
  id: string;
  jobId: string;
  startedAt: Date;
  outcome: RunOutcome;
  rawKey: string | null;
  parserVersion: string | null;
  rowsWritten: number;
  peakMemoryMb: number | null;
};

/**
 * The `scrape_run` row for a finished job; finished_at is the database's now(). A paced source
 * reserved the row (outcome null) just before its page load: that row is completed and keeps its
 * started_at.
 */
export async function recordRun(tx: Tx, run: RunRecord): Promise<void> {
  const finished = {
    finishedAt: dsql`now()`,
    outcome: run.outcome,
    rawKey: run.rawKey,
    parserVersion: run.parserVersion,
    rowsWritten: run.rowsWritten,
    peakMemoryMb: run.peakMemoryMb,
  };
  await tx
    .insert(scrapeRun)
    .values({ id: run.id, jobId: run.jobId, startedAt: run.startedAt, ...finished })
    .onConflictDoUpdate({ target: scrapeRun.id, set: finished });
}

/** `parser_version` of a reserved run whose page was never loaded: nothing was parsed. */
export const NO_PAGE_PARSER_VERSION = "none: no page loaded";

/**
 * A reserved run whose page was never loaded (the load was held after the reservation committed):
 * it stays in history and counts as a page load for pacing, with outcome `error` and
 * `NO_PAGE_PARSER_VERSION`, which keeps it out of the success rate.
 */
export async function abandonRun(sql: Sql, runId: string): Promise<void> {
  await sql`
    UPDATE prices.scrape_run
       SET finished_at = now(), outcome = 'error', parser_version = ${NO_PAGE_PARSER_VERSION}
     WHERE id = ${runId} AND outcome IS NULL`;
}

export type SourceDayStats = { source: string; total: number; ok: number };

/**
 * Runs per source started between two instants (a Manila day), and how many were ok. Runs whose
 * page was never loaded are left out.
 */
export async function runStatsBetween(sql: Sql, from: Date, to: Date): Promise<SourceDayStats[]> {
  return sql<SourceDayStats[]>`
    SELECT j.source, count(*)::int AS total, count(*) FILTER (WHERE r.outcome = 'ok')::int AS ok
      FROM prices.scrape_run r JOIN prices.scrape_job j ON j.id = r.job_id
     WHERE r.started_at >= ${from.toISOString()}::timestamptz
       AND r.started_at < ${to.toISOString()}::timestamptz
       AND r.parser_version IS DISTINCT FROM ${NO_PAGE_PARSER_VERSION}
     GROUP BY j.source
     ORDER BY j.source`;
}

export type RouteFreshness = { routeId: string; destination: string; lastObservedAt: Date | null };

/** The newest observation per active route, read from flight_price_latest (one row per date). */
export async function routeFreshness(sql: Sql): Promise<RouteFreshness[]> {
  // Epoch milliseconds: createDb's Drizzle client turns off postgres.js timestamp parsing.
  const rows = await sql<{ routeId: string; destination: string; lastMs: number | null }[]>`
    SELECT r.id AS "routeId", d.name AS destination,
           (extract(epoch FROM max(l.observed_at)) * 1000)::float8 AS "lastMs"
      FROM prices.watch_route r
      JOIN prices.destination d ON d.id = r.destination_id
      LEFT JOIN prices.flight_price_latest l ON l.route_id = r.id
     WHERE r.active
     GROUP BY r.id, d.name
     ORDER BY d.name`;
  return rows.map((r) => ({
    routeId: r.routeId,
    destination: r.destination,
    lastObservedAt: r.lastMs === null ? null : new Date(r.lastMs),
  }));
}
