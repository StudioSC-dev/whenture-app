import type { Db } from "@whenture/db";
import { scrapeJob } from "@whenture/db/schema";
import type { BlobStore, Notifier } from "@whenture/ports";
import { sql as dsql, eq } from "drizzle-orm";
import type { Page } from "playwright";
import type { Sql, TransactionSql } from "postgres";
import type { PageProvider } from "../browser/browser.ts";
import { parseErrorAlert, sourcePausedAlert } from "../health/alerts.ts";
import { abandonRun, recordRun } from "../health/runs.ts";
import { errorMessage, type Logger } from "../log.ts";
import { ParseError, SourceError } from "../sources/errors.ts";
import type {
  FlightItineraryObservation,
  FlightObservation,
  HotelObservation,
  PriceSource,
  RawResponse,
  SourceId,
  SourceResult,
} from "../sources/types.ts";
import {
  type Tx,
  writeFlightObservations,
  writeHotelObservations,
  writeItineraryObservations,
} from "../store/observations.ts";
import { writeRawRun } from "../store/raw.ts";
import { activePause, type RunOutcome, recordSourceOutcome } from "./backoff.ts";
import type { MemoryGuard } from "./memory.ts";
import {
  type Clock,
  DEFAULT_DAILY_JOB_CAP,
  IDLE_POLL_MS,
  inAnalyticsBlackout,
  inWindow,
  type JobKind,
  jobGapMs,
  LOCK_RETRY_MS,
  MEMORY_RECHECK_MS,
  type PacingDecision,
  pacingGate,
  pageWaitMs,
  type Random,
  reservationGapMs,
  reservationMaxLagMs,
  type Sleep,
  scaled,
  schedulingWindow,
  spreadIn,
} from "./pacing.ts";
import {
  type ExactDatesParams,
  type HotelSearchParams,
  type JobParams,
  type MonthCalendarParams,
  parseJobParams,
} from "./params.ts";

/** Shared with the analytics job, which takes it exclusively for its nightly run. */
export const ADVISORY_LOCK_KEY = 4242;
/**
 * Class of the transaction lock (with the source's hashtext as the second key) that serialises a
 * paced source's page-load reservations across runner processes.
 */
export const PACING_LOCK_CLASS = 4243;
export const STALE_AFTER_MINUTES = 15;
export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 30 * 60_000;
export const JOB_TIMEOUT_MS = 5 * 60_000;
export const PEAK_SAMPLE_MS = 1_000;

/**
 * The claim query (packages/db/test/job-claim.test.ts runs it without `$2`), plus `$2`:
 * comma-separated sources held back by pacing (empty for none), whose jobs stay queued.
 */
export const CLAIM_SQL = `
  UPDATE prices.scrape_job
     SET status = 'running', attempts = attempts + 1, started_at = now(), locked_by = $1
   WHERE id = (SELECT id FROM prices.scrape_job
                WHERE status = 'queued' AND scheduled_for <= now()
                  AND source <> ALL (string_to_array($2, ','))
                ORDER BY priority, scheduled_for
                FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING *`;

export type ClaimedJob = {
  id: string;
  source: string;
  kind: JobKind;
  params: unknown;
  priority: number;
  attempts: number;
  dedupeKey: string;
};

type ClaimRow = {
  id: string;
  source: string;
  kind: JobKind;
  params: unknown;
  priority: number;
  attempts: number;
  dedupe_key: string;
};

export async function claimJob(
  sql: Sql,
  scraperId: string,
  heldSources: readonly SourceId[] = [],
): Promise<ClaimedJob | null> {
  const [row] = await sql.unsafe<ClaimRow[]>(CLAIM_SQL, [scraperId, heldSources.join(",")]);
  if (row === undefined) return null;
  return {
    id: row.id,
    source: row.source,
    kind: row.kind,
    params: row.params,
    priority: row.priority,
    attempts: row.attempts,
    dedupeKey: row.dedupe_key,
  };
}

/** How far back a paced source's page loads are read: covers the Manila day and the gap. */
export const PAGE_LOAD_LOOKBACK_HOURS = 48;

/**
 * Database time now (clock_timestamp, so inside a transaction it is the moment of the read) and
 * when the source's runs in the lookback started (each run is one page load, whatever its kind or
 * outcome, finished or not), as Dates from epoch milliseconds.
 */
export async function recentPageLoads(
  sql: Sql | TransactionSql,
  source: SourceId,
): Promise<{ now: Date; starts: Date[] }> {
  const rows = await sql<{ nowMs: number; atMs: number | null }[]>`
    WITH t AS MATERIALIZED (SELECT clock_timestamp() AS at)
    SELECT (extract(epoch FROM t.at) * 1000)::float8 AS "nowMs",
           (extract(epoch FROM s.started_at) * 1000)::float8 AS "atMs"
      FROM t
      LEFT JOIN (SELECT r.started_at
                   FROM prices.scrape_run r JOIN prices.scrape_job j ON j.id = r.job_id
                  WHERE j.source = ${source}) AS s
        ON s.started_at > t.at - make_interval(hours => ${PAGE_LOAD_LOOKBACK_HOURS})`;
  const nowMs = rows[0]?.nowMs ?? Date.now();
  const starts = rows.flatMap((r) => (r.atMs === null ? [] : [new Date(r.atMs)]));
  return { now: new Date(nowMs), starts };
}

/** Jobs left `running` for over 15 minutes (a crash) go back to the queue. Run on startup. */
export async function recoverStaleJobs(sql: Sql): Promise<number> {
  const rows = await sql`
    UPDATE prices.scrape_job
       SET status = 'queued', locked_by = NULL
     WHERE status = 'running'
       AND started_at < now() - make_interval(mins => ${STALE_AFTER_MINUTES})
    RETURNING id`;
  return rows.length;
}

/** Handed to sources that never open a page (the stub): any use is a bug and throws. */
export const NO_PAGE: Page = new Proxy(
  {},
  {
    get(_target, prop) {
      throw new Error(`this source declared needsPage: false but used page.${String(prop)}`);
    },
  },
) as Page;

/**
 * Pure: the first `limit` properties of a hotel search, plus any later pinned ones (pinned
 * properties are tracked whatever their rank), so a source that returns more cannot exceed it.
 */
export function capHotelObservations(
  observations: readonly HotelObservation[],
  params: Pick<HotelSearchParams, "limit" | "pinnedProviderIds">,
): HotelObservation[] {
  const pinned = new Set(params.pinnedProviderIds);
  return observations.filter((o, i) => i < params.limit || pinned.has(o.providerPropertyId));
}

export class JobTimeoutError extends Error {
  override readonly name = "JobTimeoutError";
}

/** Thrown just before a page load that may not start now: the job goes back to the queue unspent. */
type HoldReason = "pacing" | "window" | "lag";

/** Run around each page load: `prepare` may wait; `handoff` is synchronous, right before it. */
type LoadGate = { prepare: () => Promise<void>; handoff: () => void };

const HOLD_LOG_REASON: Readonly<Record<HoldReason, string>> = {
  pacing: "pacing",
  window: "outside window",
  lag: "reservation lag over the limit",
};

class LoadHold extends Error {
  override readonly name = "LoadHold";
  readonly reason: HoldReason;
  readonly until: Date;

  constructor(reason: HoldReason, until: Date) {
    super(`page load held (${reason}) until ${until.toISOString()}`);
    this.reason = reason;
    this.until = until;
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JobTimeoutError(`job took over ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export type RunnerDeps = {
  db: Db;
  store: BlobStore;
  notifier: Notifier;
  /** The sources this process runs (SCRAPER_SOURCES). */
  sources: readonly PriceSource[];
  scraperId: string;
  memory: MemoryGuard;
  pages: PageProvider;
  /** Decides time windows and the analytics blackout (Asia/Manila). Database times use now(). */
  clock: Clock;
  random: Random;
  sleep: Sleep;
  /** SCRAPER_PACING_SCALE. */
  scale: number;
  log: Logger;
  jobTimeoutMs?: number;
  /** SCRAPER_DAILY_JOB_CAP: page loads per Manila day for a paced source. Default 6. */
  dailyJobCap?: number;
  /** A monotonic clock in milliseconds, for the reservation lag. Default performance.now(). */
  monotonic?: () => number;
};

export type IdleReason = "analytics" | "memory" | "locked" | "no_job";

export type StepResult =
  | { kind: "idle"; reason: IdleReason }
  | { kind: "deferred"; jobId: string; reason: "window" | "paused" | HoldReason }
  | { kind: "rejected"; jobId: string; reason: string }
  | {
      kind: "ran";
      jobId: string;
      runId: string;
      priority: number;
      outcome: RunOutcome;
      rowsWritten: number;
      peakMemoryMb: number | null;
    };

type Collected =
  | { kind: "month_calendar"; params: MonthCalendarParams; result: SourceResult<FlightObservation> }
  | {
      kind: "exact_dates";
      params: ExactDatesParams;
      result: SourceResult<FlightItineraryObservation>;
    }
  | { kind: "hotel_search"; params: HotelSearchParams; result: SourceResult<HotelObservation> };

/** Claims, runs and records one job at a time. */
export class Runner {
  readonly #d: RunnerDeps;
  readonly #sources: ReadonlyMap<string, PriceSource>;
  #signal: AbortSignal | undefined;
  #lastHostReason: string | null = null;
  /** Page loads started so far; the loop compares it across a step that threw. */
  #pageLoads = 0;
  /** Per paced source, the gap drawn after its latest page load (redrawn when a new one shows). */
  readonly #gaps = new Map<SourceId, { afterMs: number; gapMs: number }>();
  /** Per paced source, the last pacing decision logged, so a hold is logged once. */
  readonly #lastHold = new Map<SourceId, string>();

  constructor(deps: RunnerDeps) {
    this.#d = deps;
    this.#sources = new Map(deps.sources.map((s) => [s.id, s]));
  }

  get #sql(): Sql {
    return this.#d.db.$client;
  }

  /**
   * One step: memory guard, the shared advisory lock on a reserved connection, claim, run, record,
   * unlock. Never claims a job while the analytics job holds lock 4242 exclusively.
   */
  async runOnce(): Promise<StepResult> {
    const now = this.#d.clock();
    if (inAnalyticsBlackout(now)) return { kind: "idle", reason: "analytics" };

    const host = await this.#d.memory.checkHost();
    // Logged when the decision changes; every claimed job also carries the host figure.
    if (host.reason !== this.#lastHostReason) {
      this.#d.log("memory guard", {
        decision: host.action,
        reason: host.reason,
        hostAvailableMb: host.availableMb,
        minFreeMb: host.minFreeMb,
      });
      this.#lastHostReason = host.reason;
    }
    if (host.action === "wait") return { kind: "idle", reason: "memory" };

    // A session-level lock: taking and releasing it on the same reserved connection.
    const conn = await this.#sql.reserve();
    try {
      const [lock] = await conn<{ locked: boolean }[]>`
        SELECT pg_try_advisory_lock_shared(${ADVISORY_LOCK_KEY}) AS locked`;
      if (lock?.locked !== true) return { kind: "idle", reason: "locked" };
      try {
        const job = await claimJob(conn, this.#d.scraperId, await this.#heldSources(conn));
        if (job === null) return { kind: "idle", reason: "no_job" };
        this.#d.log("job claimed", {
          jobId: job.id,
          source: job.source,
          kind: job.kind,
          priority: job.priority,
          attempt: job.attempts,
          hostAvailableMb: host.availableMb,
        });
        return await this.#handle(job, now);
      } finally {
        await conn`SELECT pg_advisory_unlock_shared(${ADVISORY_LOCK_KEY})`.catch((error: unknown) =>
          this.#d.log("advisory unlock failed", { error: errorMessage(error) }),
        );
      }
    } finally {
      conn.release();
    }
  }

  /**
   * Whether a paced source may start a page load at `now`: under the day's cap and past the gap
   * since its last load. The gap is drawn at random once per page load, plus the reservation lag.
   */
  #gate(source: SourceId, now: Date, starts: readonly Date[]): PacingDecision {
    const lastMs = starts.length === 0 ? null : Math.max(...starts.map((s) => s.getTime()));
    let gap = this.#gaps.get(source);
    if (lastMs !== null && gap?.afterMs !== lastMs) {
      gap = { afterMs: lastMs, gapMs: reservationGapMs(this.#d.random, this.#d.scale) };
      this.#gaps.set(source, gap);
    }
    return pacingGate({
      now,
      starts,
      cap: this.#d.dailyJobCap ?? DEFAULT_DAILY_JOB_CAP,
      gapMs: gap?.gapMs ?? 0,
    });
  }

  /**
   * Paced sources that may not start a page load now, so their jobs stay queued (and wait whatever
   * their scheduled_for). A cheap filter before the claim; the binding check is `#reserve`, just
   * before the page load. Database time, like pauses, so it holds across restarts.
   */
  async #heldSources(sql: Sql): Promise<SourceId[]> {
    const held: SourceId[] = [];
    for (const source of this.#d.sources) {
      if (source.paced !== true) continue;
      const { now, starts } = await recentPageLoads(sql, source.id);
      const decision = this.#gate(source.id, now, starts);
      const state = decision.ok ? "open" : `${decision.reason}:${decision.until.toISOString()}`;
      if (state !== (this.#lastHold.get(source.id) ?? "open")) {
        this.#d.log(
          "pacing",
          decision.ok
            ? { source: source.id, decision: "open" }
            : {
                source: source.id,
                decision: "hold",
                reason: decision.reason,
                until: decision.until,
                loadsToday: decision.loadsToday,
              },
        );
      }
      this.#lastHold.set(source.id, state);
      if (!decision.ok) held.push(source.id);
    }
    return held;
  }

  async #handle(job: ClaimedJob, now: Date): Promise<StepResult> {
    const source = this.#sources.get(job.source);
    if (source === undefined) {
      await this.#fail(job, `source ${job.source} is not enabled on this runner`);
      return { kind: "rejected", jobId: job.id, reason: "source not enabled" };
    }

    const pausedUntil = await activePause(this.#sql, source.id);
    if (pausedUntil !== null) {
      await this.#putBack(job, pausedUntil);
      this.#d.log("job deferred", { jobId: job.id, reason: "source paused", until: pausedUntil });
      return { kind: "deferred", jobId: job.id, reason: "paused" };
    }

    if (!inWindow(job.kind, now)) {
      const at = spreadIn(schedulingWindow(job.kind, now), this.#d.random, this.#d.scale);
      await this.#putBack(job, at);
      this.#d.log("job deferred", { jobId: job.id, reason: "outside window", until: at });
      return { kind: "deferred", jobId: job.id, reason: "window" };
    }

    let parsed: JobParams;
    try {
      parsed = parseJobParams(job.kind, job.params);
    } catch (error) {
      await this.#fail(job, `bad params: ${errorMessage(error)}`);
      return { kind: "rejected", jobId: job.id, reason: "bad params" };
    }
    return this.#execute(job, source, parsed);
  }

  /**
   * Immediately before a paced source's page load: under a per-source transaction lock (so runner
   * processes take turns), the cap and the gap again at database time, then the `scrape_run` row
   * (outcome null) committed before the page is loaded. Every reservation counts as a page load
   * whatever happens next, including a crash. Returns its started_at; throws LoadHold if held.
   */
  async #reserve(job: ClaimedJob, source: SourceId, runId: string): Promise<Date> {
    return this.#sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${PACING_LOCK_CLASS}, hashtext(${source}))`;
      const { now, starts } = await recentPageLoads(tx, source);
      const decision = this.#gate(source, now, starts);
      if (!decision.ok) throw new LoadHold("pacing", decision.until);
      const [row] = await tx<{ atMs: number }[]>`
        INSERT INTO prices.scrape_run (id, job_id, started_at)
        VALUES (${runId}, ${job.id}, clock_timestamp())
        RETURNING (extract(epoch FROM started_at) * 1000)::float8 AS "atMs"`;
      if (row === undefined) throw new Error("could not reserve a page load");
      return new Date(row.atMs);
    });
  }

  /** Milliseconds from a reservation's started_at to now, read fresh from the database. */
  async #reservationLagMs(runId: string): Promise<number> {
    const [row] = await this.#sql<{ lagMs: number }[]>`
      SELECT (extract(epoch FROM clock_timestamp() - started_at) * 1000)::float8 AS "lagMs"
        FROM prices.scrape_run WHERE id = ${runId}`;
    if (row === undefined) throw new Error("the page-load reservation is missing");
    return row.lagMs;
  }

  /** Back to the queue without spending an attempt (nothing was fetched). */
  async #putBack(job: ClaimedJob, at: Date, lastError?: string): Promise<void> {
    await this.#d.db
      .update(scrapeJob)
      .set({
        status: "queued",
        attempts: dsql`greatest(${scrapeJob.attempts} - 1, 0)`,
        lockedBy: null,
        startedAt: null,
        scheduledFor: at,
        ...(lastError === undefined ? {} : { lastError }),
      })
      .where(eq(scrapeJob.id, job.id));
  }

  async #fail(job: ClaimedJob, error: string): Promise<void> {
    await this.#d.db
      .update(scrapeJob)
      .set({ status: "failed", lockedBy: null, lastError: error })
      .where(eq(scrapeJob.id, job.id));
    this.#d.log("job rejected", { jobId: job.id, error });
  }

  /**
   * `gate.prepare` runs after the page wait and the page setup; `gate.handoff` is synchronous and
   * runs immediately before the source is called, with no await between them.
   */
  async #collect(source: PriceSource, job: JobParams, gate: LoadGate): Promise<Collected> {
    const run = async <T>(fn: (page: Page) => Promise<T>): Promise<T> => {
      if (!source.needsPage) {
        await gate.prepare();
        gate.handoff();
        return fn(NO_PAGE);
      }
      await this.#d.sleep(pageWaitMs(this.#d.random, this.#d.scale), this.#signal);
      return this.#d.pages.withPage(async (page) => {
        await gate.prepare();
        gate.handoff();
        this.#pageLoads++;
        return fn(page);
      });
    };
    switch (job.kind) {
      case "month_calendar": {
        const method = source.monthCalendar;
        if (method === undefined) throw new Error(`${source.id} has no month calendar`);
        const { v: _v, routeId: _r, ...q } = job.params;
        return { ...job, result: await run((page) => method.call(source, page, q)) };
      }
      case "exact_dates": {
        const method = source.exactDates;
        if (method === undefined) throw new Error(`${source.id} has no exact-dates search`);
        const p = job.params;
        const q = {
          origin: p.origin,
          dest: p.dest,
          departDate: p.departDate,
          returnDate: p.returnDate,
          cabin: p.cabin,
          filter: p.filter,
        };
        return { ...job, result: await run((page) => method.call(source, page, q)) };
      }
      case "hotel_search": {
        const method = source.hotelSearch;
        if (method === undefined) throw new Error(`${source.id} has no hotel search`);
        const p = job.params;
        const q = {
          city: p.city,
          area: p.area,
          checkIn: p.checkIn,
          nights: p.nights,
          hotelClass: p.hotelClass,
          limit: p.limit,
          pinnedProviderIds: p.pinnedProviderIds,
        };
        return { ...job, result: await run((page) => method.call(source, page, q)) };
      }
    }
  }

  async #writeObservations(
    tx: Tx,
    collected: Collected,
    ctx: { runId: string; observedAt: Date; source: SourceId },
  ): Promise<number> {
    switch (collected.kind) {
      case "month_calendar":
        return writeFlightObservations(
          tx,
          { ...ctx, routeId: collected.params.routeId },
          collected.result.observations,
        );
      case "exact_dates":
        return writeItineraryObservations(
          tx,
          { ...ctx, routeId: collected.params.routeId },
          collected.result.observations,
        );
      case "hotel_search":
        return writeHotelObservations(
          tx,
          { ...ctx, areaId: collected.params.areaId },
          capHotelObservations(collected.result.observations, collected.params),
        );
    }
  }

  async #execute(job: ClaimedJob, source: PriceSource, parsed: JobParams): Promise<StepResult> {
    const { db, store, memory, log } = this.#d;
    const [started] = await this.#sql<{ id: string; atMs: number }[]>`
      SELECT uuidv7() AS id, (extract(epoch FROM now()) * 1000)::float8 AS "atMs"`;
    if (started === undefined) throw new Error("could not start a run");
    const runId = started.id;

    // Checked with fresh time right before the load: the claim's time is stale after the waits.
    const load: {
      reservedAt: Date | null;
      /** The database lag and the monotonic time just before that query was sent. */
      lag: { dbMs: number; sentAt: number } | null;
      closed: boolean;
    } = { reservedAt: null, lag: null, closed: false };
    const monotonic = this.#d.monotonic ?? (() => performance.now());
    const checkOpen = () => {
      if (load.closed) throw new Error("the job ended before its page load");
    };
    const checkWindow = () => {
      const now = this.#d.clock();
      if (!inWindow(job.kind, now)) {
        const at = spreadIn(schedulingWindow(job.kind, now), this.#d.random, this.#d.scale);
        throw new LoadHold("window", at);
      }
    };
    const gate: LoadGate = {
      prepare: async () => {
        checkOpen();
        checkWindow();
        if (source.paced !== true) return;
        const reservedAt = await this.#reserve(job, source.id, runId);
        load.reservedAt = reservedAt;
        checkOpen();
        const sentAt = monotonic();
        const dbMs = await this.#reservationLagMs(runId);
        load.lag = { dbMs, sentAt };
        checkOpen();
      },
      // The load starts while the job is open, inside the window and at most the lag after its
      // reservation, or not at all. The bound counts the query's round trip and everything since.
      handoff: () => {
        checkOpen();
        checkWindow();
        if (load.lag === null || load.reservedAt === null) return;
        const boundMs = load.lag.dbMs + (monotonic() - load.lag.sentAt);
        if (boundMs > reservationMaxLagMs(this.#d.scale)) {
          throw new LoadHold("lag", load.reservedAt);
        }
      },
    };

    const tracker = memory.peakTracker();
    await tracker.sample();
    const sampler = setInterval(() => void tracker.sample(), PEAK_SAMPLE_MS);
    sampler.unref();

    let outcome: RunOutcome;
    let collected: Collected | null = null;
    let raw: RawResponse[] = [];
    let parserVersion: string | null = null;
    let error: string | null = null;
    try {
      collected = await withTimeout(
        this.#collect(source, parsed, gate),
        this.#d.jobTimeoutMs ?? JOB_TIMEOUT_MS,
      );
      raw = collected.result.raw;
      parserVersion = collected.result.parserVersion;
      outcome = collected.result.blocked ? "blocked" : "ok";
      if (outcome === "blocked") error = "block page or CAPTCHA";
    } catch (e) {
      // A timed-out job's collect may still be running: it must not reach the source.
      load.closed = true;
      if (e instanceof LoadHold) {
        clearInterval(sampler);
        const reason = HOLD_LOG_REASON[e.reason];
        // A hold after the reservation committed: the reservation stays counted as a page load.
        const reserved = load.reservedAt !== null;
        if (reserved) await abandonRun(this.#sql, runId);
        await this.#putBack(
          job,
          e.until,
          reserved ? `no page was loaded: ${reason} after the reservation` : undefined,
        );
        log("job deferred", { jobId: job.id, reason, until: e.until, reserved });
        return { kind: "deferred", jobId: job.id, reason: e.reason };
      }
      error = errorMessage(e);
      if (e instanceof ParseError) {
        outcome = "parse_error";
        raw = e.raw;
        parserVersion = e.parserVersion;
      } else {
        outcome = e instanceof JobTimeoutError ? "timeout" : "error";
        // Whatever the source fetched before failing is still worth keeping.
        if (e instanceof SourceError) raw = e.raw;
      }
    } finally {
      load.closed = true;
    }
    // A paced source's run started at its reservation, the page load itself.
    const startedAt = load.reservedAt ?? new Date(started.atMs);

    // 1. Raw responses first, so a later failure never loses what was fetched.
    let rawKey: string | null = null;
    if (raw.length > 0) {
      try {
        rawKey = await writeRawRun(store, source.id, startedAt, runId, raw);
      } catch (e) {
        outcome = "error";
        error = `raw write failed: ${errorMessage(e)}`;
      }
    }

    // 2. Observations and the flight_price_latest upsert in one transaction.
    let rowsWritten = 0;
    if (outcome === "ok" && collected !== null) {
      const c = collected;
      try {
        rowsWritten = await db.transaction((tx) =>
          this.#writeObservations(tx, c, { runId, observedAt: startedAt, source: source.id }),
        );
      } catch (e) {
        outcome = "error";
        error = `observation write failed: ${errorMessage(e)}`;
      }
    }

    clearInterval(sampler);
    await tracker.sample();
    const peak = tracker.peak;

    // 3. Back-off state, then the scrape_run row and the job's status together.
    const state = await recordSourceOutcome(this.#sql, source.id, outcome, error);
    await db.transaction(async (tx) => {
      await recordRun(tx, {
        id: runId,
        jobId: job.id,
        startedAt,
        outcome,
        rawKey,
        parserVersion,
        rowsWritten,
        peakMemoryMb: peak?.mb ?? null,
      });
      await this.#finishJob(tx, job, outcome, error, state.pausedUntil);
    });

    log("job finished", {
      jobId: job.id,
      runId,
      source: source.id,
      kind: job.kind,
      priority: job.priority,
      outcome,
      rowsWritten,
      peakMemoryMb: peak?.mb ?? null,
      memorySource: peak?.source ?? null,
      rawKey,
      ...(error === null ? {} : { error }),
    });

    if (state.pause !== null) {
      await this.#d.notifier.send(
        sourcePausedAlert(source.id, state.pause, state.pausedUntil, error ?? ""),
      );
    }
    if (outcome === "parse_error") {
      await this.#d.notifier.send(
        parseErrorAlert(source.id, job.id, parserVersion ?? "unknown", error ?? "", rawKey),
      );
    }

    if (source.needsPage) await this.#d.pages.afterJob(await memory.containerUsageMb());

    return {
      kind: "ran",
      jobId: job.id,
      runId,
      priority: job.priority,
      outcome,
      rowsWritten,
      peakMemoryMb: peak?.mb ?? null,
    };
  }

  /**
   * ok: done. Otherwise back to the queue for another try (at the pause's end when the source is
   * paused, else after 30 minutes), or failed after the third attempt.
   */
  async #finishJob(
    tx: Tx,
    job: ClaimedJob,
    outcome: RunOutcome,
    error: string | null,
    pausedUntil: Date | null,
  ): Promise<void> {
    if (outcome === "ok") {
      await tx
        .update(scrapeJob)
        .set({ status: "done", lockedBy: null, lastError: null })
        .where(eq(scrapeJob.id, job.id));
      return;
    }
    if (job.attempts >= MAX_ATTEMPTS) {
      await tx
        .update(scrapeJob)
        .set({ status: "failed", lockedBy: null, lastError: error })
        .where(eq(scrapeJob.id, job.id));
      return;
    }
    const retrySecs = Math.round(scaled(RETRY_AFTER_MS, this.#d.scale) / 1000);
    const retryAt =
      pausedUntil === null
        ? dsql`now() + make_interval(secs => ${retrySecs})`
        : dsql`greatest(now() + make_interval(secs => ${retrySecs}), ${pausedUntil.toISOString()}::timestamptz)`;
    await tx
      .update(scrapeJob)
      .set({ status: "queued", lockedBy: null, lastError: error, scheduledFor: retryAt })
      .where(eq(scrapeJob.id, job.id));
  }

  /** How long to wait after a step before the next one. */
  waitAfter(step: StepResult): number {
    const { scale, random } = this.#d;
    switch (step.kind) {
      case "idle":
        switch (step.reason) {
          case "memory":
            return scaled(MEMORY_RECHECK_MS, scale);
          case "locked":
            return scaled(LOCK_RETRY_MS, scale);
          default:
            return scaled(IDLE_POLL_MS, scale);
        }
      case "ran":
        return jobGapMs(random, scale);
      default:
        return 0;
    }
  }

  /**
   * Runs steps until the signal aborts. A job in flight is finished and recorded before the loop
   * returns; waits end early on abort. Errors are logged and the loop carries on.
   */
  async loop(signal: AbortSignal): Promise<void> {
    this.#signal = signal;
    let lastIdle: IdleReason | null = null;
    while (!signal.aborted) {
      let step: StepResult;
      const loadsBefore = this.#pageLoads;
      try {
        step = await this.runOnce();
      } catch (error) {
        this.#d.log("runner step failed", { error: errorMessage(error) });
        // A step that loaded a page and then failed still owes the gap before the next load.
        const loaded = this.#pageLoads > loadsBefore;
        await this.#d.sleep(
          loaded ? jobGapMs(this.#d.random, this.#d.scale) : scaled(IDLE_POLL_MS, this.#d.scale),
          signal,
        );
        continue;
      }
      if (step.kind === "idle") {
        if (step.reason !== lastIdle) {
          this.#d.log("runner idle", {
            reason: step.reason,
            ...(step.reason === "locked"
              ? { note: `advisory lock ${ADVISORY_LOCK_KEY} is held exclusively; waiting` }
              : {}),
          });
        }
        lastIdle = step.reason;
      } else {
        lastIdle = null;
      }
      const wait = this.waitAfter(step);
      if (wait > 0) await this.#d.sleep(wait, signal);
    }
  }
}
