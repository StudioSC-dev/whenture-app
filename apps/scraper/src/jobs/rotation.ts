import type { Db } from "@whenture/db";
import { scrapeJob } from "@whenture/db/schema";
import { and, sql as dsql, eq, inArray } from "drizzle-orm";
import { addDays, addMonths, manilaInstant } from "../dates.ts";
import type { SourceId } from "../sources/types.ts";
import type { Random, SchedulingWindow } from "./pacing.ts";
import { type MonthCalendarParams, monthCalendarParams } from "./params.ts";
import type { PlannedJob } from "./scheduler.ts";

/**
 * Month-calendar rotation for paced sources (STU-713). A paced source gets only a few page loads a
 * day, far fewer than its route-windows (30 at the seeded watchlist), so instead of queueing every
 * route-window daily the scheduler keeps the queue to the day's remaining budget, filled with the
 * route-windows that have waited longest. Near windows count double, and a route's `every_days`
 * divides its claim, so near dates and daily routes come round more often.
 */

/** Near windows (departures this month or next) are refreshed about twice as often as far ones. */
export const NEAR_WEIGHT = 2;
/** How far back the page loads per route-window are looked up. */
export const ROTATION_LOOKBACK_DAYS = 60;
/** From this many failures in a row, a route-window is scored from its newest failure. */
export const FAILURES_BEFORE_DEMOTION = 3;

/**
 * A route-window: one route, cabin and fare filter over one calendar window, named by the
 * window's last day. The first window starts on the planning day, so its start moves daily while
 * its end stays put for the month; the others start on the 1st.
 */
export function routeWindowKey(
  p: Pick<MonthCalendarParams, "routeId" | "cabin" | "filter" | "windowEnd">,
): string {
  return `${p.routeId}:${p.cabin}:${p.filter}:${p.windowEnd}`;
}

/** Pure: the window's first departure falls in `day`'s month or the next one. */
export function isNearWindow(windowStart: string, day: string): boolean {
  return windowStart < addMonths(day, 2);
}

/** Pure: the window has passed, or its first departure date is before `day`. */
export function isStaleWindow(
  p: Pick<MonthCalendarParams, "windowStart" | "windowEnd">,
  day: string,
): boolean {
  return p.windowEnd < day || p.windowStart < day;
}

/**
 * A route-window's page loads in the lookback, read newest first (STU-783). A run with outcome
 * `error` or `timeout` is a failure; any other run (`ok`, `blocked`, `parse_error`, or a
 * reservation that never finished) is a visit, and a visit ends a run of failures.
 */
export type LastTried = {
  /** The newest visit, if the lookback holds one. */
  visit: Date | undefined;
  /** The newest failure newer than `visit`. */
  failure: Date | undefined;
  /** How many failures are newer than `visit`. */
  failures: number;
};

/**
 * Pure: the time a route-window is scored from. One or two failures since its last visit do not
 * count, so a load that failed is tried again within the day's budget (undefined, never tried,
 * when the lookback holds no visit). From FAILURES_BEFORE_DEMOTION failures in a row the newest
 * counts, so a route-window that keeps failing cannot take the whole budget.
 */
export function scoredFrom(t: LastTried | undefined): Date | undefined {
  if (t === undefined) return undefined;
  return t.failures >= FAILURES_BEFORE_DEMOTION ? t.failure : t.visit;
}

/**
 * Pure: how strongly a route-window wants a page load. Never tried: Infinity. Otherwise the days
 * since `lastTried` (see `scoredFrom`), times NEAR_WEIGHT when near, over the route's `every_days`.
 */
export function rotationScore(input: {
  lastTried: Date | undefined;
  now: Date;
  near: boolean;
  everyDays: number;
}): number {
  if (input.lastTried === undefined) return Number.POSITIVE_INFINITY;
  const days = (input.now.getTime() - input.lastTried.getTime()) / 86_400_000;
  return (days * (input.near ? NEAR_WEIGHT : 1)) / Math.max(1, input.everyDays);
}

export type QueuedPacedJob = {
  id: string;
  status: "queued" | "running";
  params: unknown;
  scheduledFor: Date;
};

export type CancelReason = "stale" | "duplicate" | "not_planned" | "rotation" | "bad_params";

export type RotationInput = {
  window: SchedulingWindow;
  now: Date;
  random: Random;
  scale: number;
  /** The source's month calendars for `window.day`: every route-window, as planJobs built them. */
  candidates: readonly PlannedJob[];
  /** `every_days` per route id. */
  everyDays: ReadonlyMap<string, number>;
  /** The source's month-calendar jobs now queued or running. */
  jobs: readonly QueuedPacedJob[];
  /** Per route-window key, its page loads in the lookback (`loadLastTried`). */
  lastTried: ReadonlyMap<string, LastTried>;
  /** Page loads the source already started on `window.day` (Manila), any kind. */
  loadsOnDay: number;
  cap: number;
};

export type RotationPlan = {
  insert: PlannedJob[];
  cancel: { id: string; reason: CancelReason }[];
  /** Queued jobs left as they are. */
  keep: string[];
};

/**
 * Pure: the day's month-calendar queue for a paced source. Queued jobs that are stale, duplicate a
 * route-window, belong to no route-window planned today or fall outside the day's selection are
 * cancelled; running ones are left alone and use up budget. The selection is the
 * `cap - loadsOnDay - running` route-windows with the highest `rotationScore`, each scored from
 * `scoredFrom` (ties: earlier window, then route priority). Selected route-windows without a job
 * get one, spread over the rest of the window in order. So the queue never holds more than the
 * day's remaining page loads, and at most one job per route-window.
 */
export function planRotation(input: RotationInput): RotationPlan {
  const day = input.window.day;
  const candidates = new Map(input.candidates.map((c) => [keyOf(c), c]));
  const cancel: RotationPlan["cancel"] = [];
  const present = new Map<string, QueuedPacedJob>();

  const running = input.jobs.filter((j) => j.status === "running");
  for (const job of running) {
    const parsed = monthCalendarParams.safeParse(job.params);
    if (parsed.success) present.set(routeWindowKey(parsed.data), job);
  }
  const queued = input.jobs
    .filter((j) => j.status === "queued")
    .sort((a, b) => a.scheduledFor.getTime() - b.scheduledFor.getTime() || cmp(a.id, b.id));
  for (const job of queued) {
    const parsed = monthCalendarParams.safeParse(job.params);
    if (!parsed.success) {
      cancel.push({ id: job.id, reason: "bad_params" });
      continue;
    }
    const key = routeWindowKey(parsed.data);
    if (isStaleWindow(parsed.data, day)) cancel.push({ id: job.id, reason: "stale" });
    else if (!candidates.has(key)) cancel.push({ id: job.id, reason: "not_planned" });
    else if (present.has(key)) cancel.push({ id: job.id, reason: "duplicate" });
    else present.set(key, job);
  }

  const budget = Math.max(0, input.cap - input.loadsOnDay - running.length);
  const runningKeys = new Set(
    [...present].filter(([, j]) => j.status === "running").map(([k]) => k),
  );
  const ranked = [...candidates]
    .filter(([key]) => !runningKeys.has(key))
    .map(([key, job]) => {
      const p = job.params as MonthCalendarParams;
      const score = rotationScore({
        lastTried: scoredFrom(input.lastTried.get(key)),
        now: input.now,
        near: isNearWindow(p.windowStart, day),
        everyDays: input.everyDays.get(p.routeId) ?? 1,
      });
      return { key, job, score, windowStart: p.windowStart };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        cmp(a.windowStart, b.windowStart) ||
        a.job.priority - b.job.priority ||
        cmp(a.key, b.key),
    );
  const selected = ranked.slice(0, budget);
  const selectedKeys = new Set(selected.map((s) => s.key));

  const keep: string[] = [];
  for (const [key, job] of present) {
    if (job.status !== "queued") continue;
    if (selectedKeys.has(key)) keep.push(job.id);
    else cancel.push({ id: job.id, reason: "rotation" });
  }

  const missing = selected.filter((s) => !present.has(s.key));
  const start = input.window.start.getTime();
  const part = (input.window.end.getTime() - start) / Math.max(1, missing.length);
  const insert = missing.map((s, i) => ({
    ...s.job,
    scheduledFor: new Date(start + Math.floor((i + input.random()) * part * input.scale)),
  }));
  return { insert, cancel, keep };
}

function keyOf(job: PlannedJob): string {
  return routeWindowKey(job.params as MonthCalendarParams);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The source's month-calendar jobs now queued or running. */
export async function loadPacedJobs(db: Db, source: SourceId): Promise<QueuedPacedJob[]> {
  const rows = await db.$client<
    { id: string; status: "queued" | "running"; params: unknown; scheduledMs: number }[]
  >`
    SELECT id, status::text AS status, params,
           (extract(epoch FROM scheduled_for) * 1000)::float8 AS "scheduledMs"
      FROM prices.scrape_job
     WHERE source = ${source} AND kind = 'month_calendar' AND status IN ('queued', 'running')`;
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    params: r.params,
    scheduledFor: new Date(r.scheduledMs),
  }));
}

/**
 * Per route-window key, its page loads in the lookback before `now`, across all its jobs: the
 * newest visit, and the failures newer than it (see `LastTried`). Older runs count as neither.
 */
export async function loadLastTried(
  db: Db,
  source: SourceId,
  now: Date,
): Promise<Map<string, LastTried>> {
  const since = new Date(now.getTime() - ROTATION_LOOKBACK_DAYS * 86_400_000).toISOString();
  const rows = await db.$client<
    {
      routeId: string;
      cabin: string;
      filter: string;
      windowEnd: string;
      visitMs: number | null;
      failureMs: number | null;
      failures: number;
    }[]
  >`
    WITH runs AS (
      SELECT j.params->>'routeId' AS "routeId", j.params->>'cabin' AS cabin,
             j.params->>'filter' AS filter, j.params->>'windowEnd' AS "windowEnd",
             r.started_at, coalesce(r.outcome IN ('error', 'timeout'), false) AS failed
        FROM prices.scrape_run r JOIN prices.scrape_job j ON j.id = r.job_id
       WHERE j.source = ${source} AND j.kind = 'month_calendar'
         AND r.started_at > ${since}::timestamptz
    ), marked AS (
      SELECT runs.*,
             max(started_at) FILTER (WHERE NOT failed)
               OVER (PARTITION BY "routeId", cabin, filter, "windowEnd") AS visit
        FROM runs
    )
    SELECT "routeId", cabin, filter, "windowEnd",
           (extract(epoch FROM max(visit)) * 1000)::float8 AS "visitMs",
           (extract(epoch FROM max(started_at) FILTER (WHERE after_visit)) * 1000)::float8
             AS "failureMs",
           (count(*) FILTER (WHERE after_visit))::int AS failures
      FROM (SELECT marked.*, failed AND (visit IS NULL OR started_at > visit) AS after_visit
              FROM marked) AS m
     GROUP BY 1, 2, 3, 4`;
  return new Map(
    rows.map((r) => [
      `${r.routeId}:${r.cabin}:${r.filter}:${r.windowEnd}`,
      {
        visit: r.visitMs === null ? undefined : new Date(r.visitMs),
        failure: r.failureMs === null ? undefined : new Date(r.failureMs),
        failures: r.failures,
      },
    ]),
  );
}

/** Page loads (runs of any kind) the source started on a Manila day. */
export async function loadsOnDay(db: Db, source: SourceId, day: string): Promise<number> {
  const from = manilaInstant(day, 0).toISOString();
  const to = manilaInstant(addDays(day, 1), 0).toISOString();
  const [row] = await db.$client<{ n: number }[]>`
    SELECT count(*)::int AS n
      FROM prices.scrape_run r JOIN prices.scrape_job j ON j.id = r.job_id
     WHERE j.source = ${source}
       AND r.started_at >= ${from}::timestamptz AND r.started_at < ${to}::timestamptz`;
  return row?.n ?? 0;
}

/**
 * Inserts the rotation's new jobs. A route-window cancelled earlier the same day and selected
 * again already has its dedupe key; that row is queued again instead, so the day's slot is not
 * lost. Returns how many jobs were queued.
 */
export async function insertRotationJobs(db: Db, jobs: readonly PlannedJob[]): Promise<number> {
  if (jobs.length === 0) return 0;
  const rows = await db
    .insert(scrapeJob)
    .values(
      jobs.map((j) => ({
        source: j.source,
        kind: j.kind,
        params: j.params,
        scheduledFor: j.scheduledFor,
        priority: j.priority,
        dedupeKey: j.dedupeKey,
      })),
    )
    .onConflictDoUpdate({
      target: scrapeJob.dedupeKey,
      set: {
        status: "queued",
        attempts: 0,
        lastError: null,
        scheduledFor: dsql`excluded.scheduled_for`,
      },
      setWhere: dsql`${scrapeJob.status} = 'failed' AND ${scrapeJob.lastError} LIKE 'cancelled: %'`,
    })
    .returning({ id: scrapeJob.id });
  return rows.length;
}

/**
 * Cancels queued jobs: `failed` with `cancelled: <reason>` as the error (job_status has no
 * cancelled value). Only rows still queued change, so a job the runner just claimed runs.
 */
export async function cancelJobs(
  db: Db,
  cancels: readonly { id: string; reason: CancelReason }[],
): Promise<number> {
  let cancelled = 0;
  const byReason = new Map<CancelReason, string[]>();
  for (const c of cancels) byReason.set(c.reason, [...(byReason.get(c.reason) ?? []), c.id]);
  for (const [reason, ids] of byReason) {
    const rows = await db
      .update(scrapeJob)
      .set({ status: "failed", lockedBy: null, lastError: `cancelled: ${reason}` })
      .where(and(inArray(scrapeJob.id, ids), eq(scrapeJob.status, "queued")))
      .returning({ id: scrapeJob.id });
    cancelled += rows.length;
  }
  return cancelled;
}
