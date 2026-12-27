import { manilaDay } from "../src/dates.ts";
import { PAUSE_HOURS, type RunOutcome } from "../src/jobs/backoff.ts";
import {
  IDLE_POLL_MS,
  inAnalyticsBlackout,
  inWindow,
  jobGapMs,
  pacingGate,
  type Random,
  reservationGapMs,
  SCHEDULER_INTERVAL_MS,
  schedulingWindow,
  spreadIn,
} from "../src/jobs/pacing.ts";
import type { MonthCalendarParams } from "../src/jobs/params.ts";
import { type LastTried, planRotation, routeWindowKey } from "../src/jobs/rotation.ts";
import { MAX_ATTEMPTS, RETRY_AFTER_MS } from "../src/jobs/runner.ts";
import { planJobs, type RouteRow } from "../src/jobs/scheduler.ts";
import type { PriceSource } from "../src/sources/types.ts";

/**
 * A pure model of `run` mode for one paced source: the scheduler tick (planJobs, then
 * planRotation) every SCHEDULER_INTERVAL_MS and the runner loop (pacing gate, claim by priority
 * then scheduled_for, window and pause deferrals, retries, job gap) on a virtual clock. Each run
 * takes no time. It reuses the production pure functions; the database code around them is
 * covered by the scheduler and runner tests.
 */
export type SimJob = {
  id: string;
  params: MonthCalendarParams;
  scheduledFor: Date;
  priority: number;
  dedupeKey: string;
  status: "queued" | "done" | "failed";
  attempts: number;
  lastError: string | null;
};

export type SimRun = { at: Date; jobId: string; key: string; outcome: RunOutcome };

export type SimOptions = {
  source: PriceSource;
  routes: readonly RouteRow[];
  start: Date;
  end: Date;
  cap: number;
  scale: number;
  random: Random;
  /** Jobs already queued at `start` (a restart). */
  queue?: SimJob[];
  /** The outcome of the nth run (0-based); default ok. */
  outcome?: (n: number) => RunOutcome;
  /** Called after every scheduler tick with the jobs now queued. */
  afterTick?: (at: Date, queued: readonly SimJob[], runs: readonly SimRun[]) => void;
};

export type SimResult = { runs: SimRun[]; jobs: SimJob[] };

export function simulate(opts: SimOptions): SimResult {
  const jobs: SimJob[] = [...(opts.queue ?? [])];
  const runs: SimRun[] = [];
  const lastTried = new Map<string, LastTried>();
  let nextId = jobs.length;
  let pausedUntil = 0;
  let gapMs = 0;
  let t = opts.start.getTime();
  let nextTick = t;
  let nextStep = t;

  const tick = (now: Date) => {
    const w = schedulingWindow("month_calendar", now);
    const candidates = planJobs({
      now,
      random: opts.random,
      scale: opts.scale,
      sources: [opts.source],
      routes: opts.routes,
      hotelAreas: [],
      exactDates: [],
      lastDays: new Map(),
    }).filter((j) => j.kind === "month_calendar");
    const queued = jobs.filter((j) => j.status === "queued");
    const plan = planRotation({
      window: w,
      now,
      random: opts.random,
      scale: opts.scale,
      candidates,
      everyDays: new Map(opts.routes.map((r) => [r.id, r.everyDays])),
      jobs: queued.map((j) => ({
        id: j.id,
        status: "queued",
        params: j.params,
        scheduledFor: j.scheduledFor,
      })),
      lastTried,
      loadsOnDay: runs.filter((r) => manilaDay(r.at) === w.day).length,
      cap: opts.cap,
    });
    for (const c of plan.cancel) {
      const job = jobs.find((j) => j.id === c.id);
      if (job?.status === "queued") {
        job.status = "failed";
        job.lastError = `cancelled: ${c.reason}`;
      }
    }
    for (const p of plan.insert) {
      const existing = jobs.find((j) => j.dedupeKey === p.dedupeKey);
      if (existing === undefined) {
        jobs.push({
          id: `job-${nextId++}`,
          params: p.params as MonthCalendarParams,
          scheduledFor: p.scheduledFor,
          priority: p.priority,
          dedupeKey: p.dedupeKey,
          status: "queued",
          attempts: 0,
          lastError: null,
        });
      } else if (existing.status === "failed" && existing.lastError?.startsWith("cancelled: ")) {
        Object.assign(existing, {
          status: "queued",
          attempts: 0,
          lastError: null,
          scheduledFor: p.scheduledFor,
        });
      }
    }
    opts.afterTick?.(
      now,
      jobs.filter((j) => j.status === "queued"),
      runs,
    );
  };

  /** One runner step; returns the wait before the next. */
  const step = (now: Date): number => {
    const idle = Math.round(IDLE_POLL_MS * opts.scale);
    if (inAnalyticsBlackout(now)) return idle;
    const gate = pacingGate({ now, starts: runs.map((r) => r.at), cap: opts.cap, gapMs });
    if (!gate.ok) return idle;
    const job = jobs
      .filter((j) => j.status === "queued" && j.scheduledFor.getTime() <= now.getTime())
      .sort(
        (a, b) => a.priority - b.priority || a.scheduledFor.getTime() - b.scheduledFor.getTime(),
      )[0];
    if (job === undefined) return idle;
    if (pausedUntil > now.getTime()) {
      job.scheduledFor = new Date(pausedUntil);
      return 0;
    }
    if (!inWindow("month_calendar", now)) {
      job.scheduledFor = spreadIn(schedulingWindow("month_calendar", now), opts.random, opts.scale);
      return 0;
    }
    const outcome = opts.outcome?.(runs.length) ?? "ok";
    const key = routeWindowKey(job.params);
    runs.push({ at: now, jobId: job.id, key, outcome });
    // As loadLastTried reads runs: error and timeout are failures, anything else a visit.
    const prev = lastTried.get(key);
    lastTried.set(
      key,
      outcome === "error" || outcome === "timeout"
        ? { visit: prev?.visit, failure: now, failures: (prev?.failures ?? 0) + 1 }
        : { visit: now, failure: undefined, failures: 0 },
    );
    gapMs = reservationGapMs(opts.random, opts.scale);
    job.attempts++;
    if (outcome === "blocked") pausedUntil = now.getTime() + PAUSE_HOURS * 3_600_000;
    if (outcome === "ok") job.status = "done";
    else if (job.attempts >= MAX_ATTEMPTS) job.status = "failed";
    else {
      const retry = now.getTime() + Math.round(RETRY_AFTER_MS * opts.scale);
      job.scheduledFor = new Date(Math.max(retry, pausedUntil));
    }
    return jobGapMs(opts.random, opts.scale);
  };

  const interval = Math.max(1, Math.round(SCHEDULER_INTERVAL_MS * opts.scale));
  while (t < opts.end.getTime()) {
    if (nextTick <= nextStep) {
      tick(new Date(nextTick));
      nextTick += interval;
    } else {
      nextStep += Math.max(1, step(new Date(nextStep)));
    }
    t = Math.min(nextTick, nextStep);
  }
  return { runs, jobs };
}

/** A small seeded PRNG (mulberry32), so a simulation is the same on every run. */
export function seeded(seed: number): Random {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4_294_967_296;
  };
}
