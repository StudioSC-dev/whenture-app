import { addDays, manilaDay, manilaInstant, manilaMinutes } from "../dates.ts";

/** A source of uniform random numbers in [0, 1), injected so tests are deterministic. */
export type Random = () => number;
export type Clock = () => Date;
/** Waits `ms`, resolving early (never rejecting) when the signal aborts. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export type JobKind = "month_calendar" | "exact_dates" | "hotel_search";
export type WindowName = "flight" | "hotel";

/** A daily window in Asia/Manila, in minutes after local midnight, end exclusive. */
export type DailyWindow = { startMin: number; endMin: number };

/**
 * Flight jobs 06:00 to 22:00, hotel jobs (the heavier searches) 00:00 to 04:30 while the box is
 * quiet. Analytics runs at 05:00; nothing is scraped from 05:00 to 06:00 either way.
 */
export const WINDOWS: Readonly<Record<WindowName, DailyWindow>> = {
  flight: { startMin: 6 * 60, endMin: 22 * 60 },
  hotel: { startMin: 0, endMin: 4 * 60 + 30 },
};
export const ANALYTICS_BLACKOUT: DailyWindow = { startMin: 5 * 60, endMin: 6 * 60 };

/** Base waits, before SCRAPER_PACING_SCALE. */
export const PAGE_WAIT_MS = { min: 20_000, max: 90_000 } as const;
/** The price plan's "roughly one search every 10 to 20 minutes"; Google blocked a 2 minute rhythm. */
export const JOB_GAP_MS = { min: 600_000, max: 1_200_000 } as const;
/**
 * Paced sources (Google Flights) wait 2 to 2.5 hours between page loads. Google blocked both a
 * 2 minute rhythm and the 10 to 20 minute one above on 2026-11-17 (STU-713).
 */
export const PACED_GAP_MS = { min: 2 * 3_600_000, max: 2.5 * 3_600_000 } as const;
/**
 * The longest a paced source's page load may start after its reservation (`scrape_run.started_at`).
 * Later (a slow commit, say), the page is not loaded. Scaled like the other waits.
 */
export const RESERVATION_MAX_LAG_MS = 60_000;
/** The lag's floor when scaled down: the commit and the next read take a few milliseconds. */
export const MIN_RESERVATION_LAG_MS = 250;
/** SCRAPER_DAILY_JOB_CAP's default: page loads per Manila day for a paced source. */
export const DEFAULT_DAILY_JOB_CAP = 6;
/** A person's pause between actions on an open page (a click, opening a dialog). */
export const ACTION_PAUSE_MS = { min: 1_500, max: 4_000 } as const;
export const SCHEDULER_INTERVAL_MS = 10 * 60_000;
export const MEMORY_RECHECK_MS = 2 * 60_000;
export const LOCK_RETRY_MS = 30_000;
export const IDLE_POLL_MS = 60_000;
/** The scheduler never ticks faster than this, even with a tiny pacing scale. */
export const MIN_SCHEDULER_INTERVAL_MS = 5_000;

export function windowFor(kind: JobKind): WindowName {
  return kind === "hotel_search" ? "hotel" : "flight";
}

function inDaily(w: DailyWindow, at: Date): boolean {
  const m = manilaMinutes(at);
  return m >= w.startMin && m < w.endMin;
}

/** Pure: whether a job of this kind may run at `at`. */
export function inWindow(kind: JobKind, at: Date): boolean {
  return inDaily(WINDOWS[windowFor(kind)], at) && !inDaily(ANALYTICS_BLACKOUT, at);
}

/** Pure: the nightly analytics job owns 05:00 to 06:00 Manila; the runner stays idle. */
export function inAnalyticsBlackout(at: Date): boolean {
  return inDaily(ANALYTICS_BLACKOUT, at);
}

export type SchedulingWindow = {
  /** The Manila date the window belongs to; goes in the dedupe key. */
  day: string;
  /** The full window that day. */
  windowStart: Date;
  windowEnd: Date;
  /** Where jobs may be placed: from max(now, windowStart) to windowEnd. */
  start: Date;
  end: Date;
};

/**
 * Pure: the window jobs of this kind are scheduled into. Today's while it hasn't ended (starting
 * now if it is open), otherwise tomorrow's.
 */
export function schedulingWindow(kind: JobKind, now: Date): SchedulingWindow {
  const w = WINDOWS[windowFor(kind)];
  let day = manilaDay(now);
  if (now.getTime() >= manilaInstant(day, w.endMin).getTime()) day = addDays(day, 1);
  const windowStart = manilaInstant(day, w.startMin);
  const windowEnd = manilaInstant(day, w.endMin);
  const start = now.getTime() > windowStart.getTime() ? now : windowStart;
  return { day, windowStart, windowEnd, start, end: windowEnd };
}

/**
 * Pure: a random instant in [start, end). `scale` (SCRAPER_PACING_SCALE, 1 in production) shrinks
 * the spread from `start` for dry runs, so jobs fall due within seconds.
 */
export function spreadIn(range: { start: Date; end: Date }, random: Random, scale = 1): Date {
  const span = Math.max(0, range.end.getTime() - range.start.getTime());
  return new Date(range.start.getTime() + Math.floor(random() * span * scale));
}

function between(range: { min: number; max: number }, random: Random, scale: number): number {
  return Math.round((range.min + random() * (range.max - range.min)) * scale);
}

/** Pure: the wait before a page load, 20 to 90 seconds (times the pacing scale). */
export function pageWaitMs(random: Random, scale = 1): number {
  return between(PAGE_WAIT_MS, random, scale);
}

/** Pure: the wait between jobs, 10 to 20 minutes (times the pacing scale). */
export function jobGapMs(random: Random, scale = 1): number {
  return between(JOB_GAP_MS, random, scale);
}

/**
 * Pure: the gap a paced source keeps after a page load, 2 to 2.5 hours. The 2 hour floor holds at
 * scale 1 (production); below it (dry runs and tests) the gap shrinks like every other wait.
 */
export function pacedGapMs(random: Random, scale = 1): number {
  return between(PACED_GAP_MS, random, scale);
}

/** Pure: `RESERVATION_MAX_LAG_MS` times the pacing scale, at least `MIN_RESERVATION_LAG_MS`. */
export function reservationMaxLagMs(scale = 1): number {
  return scaled(RESERVATION_MAX_LAG_MS, scale, MIN_RESERVATION_LAG_MS);
}

/**
 * Pure: the gap the runner keeps between a paced source's reservations, the drawn gap plus
 * `reservationMaxLagMs`. Each page load starts no earlier than its reservation and at most the
 * lag after it, so consecutive page loads are at least the drawn gap (2 hours at scale 1) apart.
 */
export function reservationGapMs(random: Random, scale = 1): number {
  return pacedGapMs(random, scale) + reservationMaxLagMs(scale);
}

export type PacingDecision =
  | { ok: true }
  | { ok: false; reason: "cap" | "gap"; until: Date; loadsToday: number };

/**
 * Pure: whether a paced source may start another page load at `now`. `starts` are when its recent
 * runs started (any kind, any outcome: each was a page load), `gapMs` the gap drawn after the
 * latest one. At most `cap` starts per Manila calendar day, each at least `gapMs` after the last.
 */
export function pacingGate(input: {
  now: Date;
  starts: readonly Date[];
  cap: number;
  gapMs: number;
}): PacingDecision {
  const day = manilaDay(input.now);
  const loadsToday = input.starts.filter((s) => manilaDay(s) === day).length;
  if (loadsToday >= input.cap) {
    return { ok: false, reason: "cap", until: manilaInstant(addDays(day, 1), 0), loadsToday };
  }
  const last = Math.max(...input.starts.map((s) => s.getTime()));
  if (input.starts.length > 0 && input.now.getTime() - last < input.gapMs) {
    return { ok: false, reason: "gap", until: new Date(last + input.gapMs), loadsToday };
  }
  return { ok: true };
}

/** Pure: the pause between actions on an open page, 1.5 to 4 seconds (times the pacing scale). */
export function actionPauseMs(random: Random, scale = 1): number {
  return between(ACTION_PAUSE_MS, random, scale);
}

/** Pure: a fixed interval times the pacing scale, never under `floor`. */
export function scaled(ms: number, scale: number, floor = 0): number {
  return Math.max(floor, Math.round(ms * scale));
}

/** Real abortable sleep, the production `Sleep`. */
export const realSleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
