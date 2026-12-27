import type { Db } from "@whenture/db";
import { MAX_SEARCH_RESULTS, type PlaceDetails, type Places, PlacesError } from "@whenture/ports";
import { sql } from "drizzle-orm";
import type { Logger } from "pino";
import { loggedError } from "../../middleware/logging.ts";
import type { PlaceLookups } from "../../types.ts";

/*
 * The place lookup runner: built by main.ts, outside every request. A run starts when something
 * asks for one (a search, a poll, a saved place, process start) and makes a pass: it tidies up,
 * then finishes queued lookups one at a time until none are queued. Then it ends and leaves no
 * timer, so an idle process sends the database nothing. Each process has at most one run. A start
 * that arrives during a pass asks for one more full pass, because that pass may already have
 * looked past the new row.
 *
 * Each lookup: it claims the oldest queued `place_lookup` row (searches before details) with FOR
 * UPDATE SKIP LOCKED, marks it running, calls the places port outside any transaction, then stores
 * the result or the typed error. A database error is logged and ends the pass; nothing retries on
 * a timer.
 *
 * Each claim bumps `attempts`, and the attempt number is the claim's token: a result is stored
 * only while the row is still `running` with that token. Once maintenance queues the row again,
 * another claim takes it, or the row is deleted, the earlier attempt can publish nothing.
 *
 * Each port call is bounded by `callTimeoutMs`, well under the 2-minute stale window. A call that
 * does not answer in time counts as a failed attempt under the same retry policy as a stale row:
 * queued again, or failed as `unavailable` at the third attempt.
 *
 * Every port call gets its own `AbortSignal`. The deadline aborts it, so the adapter stops its
 * fetch and body read and never caches a late answer. `stop()` aborts the active call too and
 * queues its claimed row again with the attempt given back: a shutdown is not the provider's
 * fault, so it must not push a lookup toward the third-attempt failure. Only then does `stop()`
 * resolve, and the caller closes the pool.
 *
 * It writes only `place_lookup`, `place` and `place_provider_ref`, which are server only. When
 * the worker app exists, the runner and the table move there with no change to the routes.
 */

/** A row running for longer than this is queued again. */
export const STALE_RUNNING = "2 minutes";
/** A row that reaches this many attempts and goes stale fails as `unavailable`. */
export const MAX_ATTEMPTS = 3;
/** Rows older than this are deleted, except details still queued or running. */
export const KEEP_FOR = "24 hours";
/** The default bound on one port call, well under `STALE_RUNNING`. */
export const CALL_TIMEOUT_MS = 30_000;
/** The longest a poll waits for its search. */
export const POLL_WAIT_MS = 2_000;

/** The runner is stopping, so the active port call was aborted. */
class CallAborted extends Error {
  constructor() {
    super("the place lookup runner is stopping");
    this.name = "CallAborted";
  }
}

/** A port call that did not answer within `callTimeoutMs`. */
class CallTimeout extends Error {
  constructor(ms: number) {
    super(`the places port did not answer within ${ms} ms`);
    this.name = "CallTimeout";
  }
}

/** A port call that failed with something other than a `PlacesError`: not a database error. */
class CallFailed extends Error {
  constructor(cause: unknown) {
    super("the places port failed unexpectedly", { cause });
    this.name = "CallFailed";
  }
}

type Claimed = {
  id: string;
  kind: "search" | "details";
  query: string | null;
  nearLat: number | null;
  nearLng: number | null;
  placeId: string | null;
  providerRef: string | null;
  attempts: number;
};

export interface PlaceLookupRunnerOptions {
  db: Db;
  places: Places;
  log: Pick<Logger, "error" | "warn">;
  /** Wall-clock time for the `fetchedAt` stored with place details. Default `new Date()`. */
  now?: () => Date;
  /** The longest one port call may take before it counts as a failed attempt. Default 30 000 ms. */
  callTimeoutMs?: number;
}

export interface PlaceLookupRunner extends PlaceLookups {
  /** Claims and runs one queued lookup. False when nothing was queued or the database failed. */
  tick(): Promise<boolean>;
  /**
   * Queues stale running rows again (or fails them after 3 attempts) and deletes old rows. Skips
   * rows another process has locked.
   */
  maintain(): Promise<void>;
  /**
   * Aborts the active port call, queues its claimed row again (the attempt is given back), then
   * ends the run. Resolves once the requeue is done, so the pool may close; rejects with the
   * first requeue failure after everything has drained. Every call returns the same promise, and
   * stopping is final. Safe to call twice and before `start()`.
   */
  stop(): Promise<void>;
}

/** An error as the log gets it: a database error without its values, which can hold a location. */
function safe(error: unknown): unknown {
  return error instanceof Error ? loggedError(error) : error;
}

/** What a done search stores: the contract's candidate shape, at most 10. */
function candidatesOf(found: Awaited<ReturnType<Places["search"]>>) {
  return found.slice(0, MAX_SEARCH_RESULTS).map((c) => ({
    providerRef: c.id,
    ...(c.nameJa === undefined ? {} : { nameJa: c.nameJa }),
    ...(c.nameEn === undefined ? {} : { nameEn: c.nameEn }),
    lat: c.lat,
    lng: c.lng,
    category: c.category,
    type: c.type,
    source: c.source,
    attribution: c.attribution,
  }));
}

/** `place.details`, version 1: the raw hours string and where the details came from. */
function placeDetailsOf(details: PlaceDetails, providerRef: string, fetchedAt: Date) {
  return {
    v: 1,
    openingHours: details.openingHours ?? null,
    website: details.website ?? null,
    phone: details.phone ?? null,
    fetchedAt: fetchedAt.toISOString(),
    providerRef,
    source: details.source,
    attribution: details.attribution,
  };
}

export function createPlaceLookupRunner(options: PlaceLookupRunnerOptions): PlaceLookupRunner {
  const { db, places, log } = options;
  const now = options.now ?? (() => new Date());
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;

  /** Aborted by `stop()`. A stop is final: the runner is never started again. */
  const shutdown = new AbortController();

  /**
   * One port call with its own signal, or `CallTimeout` once `callTimeoutMs` passes, or
   * `CallAborted` once the runner stops. Either way the interruption is recorded and its promise
   * rejected before the signal aborts, so a port that rejects on abort cannot win, and an answer
   * that arrives after the deadline or the shutdown never wins either, even from a cache. An
   * unexpected error from the port becomes `CallFailed`, so it is never taken for a database error.
   */
  async function bounded<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (shutdown.signal.aborted) throw new CallAborted();
    const controller = new AbortController();
    let interruption: Error | undefined;
    let interrupt: (error: Error) => void = () => undefined;
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = (error) => {
        interruption ??= error;
        reject(error);
        controller.abort();
      };
    });
    interrupted.catch(() => undefined);
    const onShutdown = () => interrupt(new CallAborted());
    const timer = setTimeout(() => interrupt(new CallTimeout(callTimeoutMs)), callTimeoutMs);
    shutdown.signal.addEventListener("abort", onShutdown, { once: true });
    try {
      // Inside the try, so a synchronous throw from the port still clears the timer.
      const pending = call(controller.signal);
      pending.catch(() => undefined);
      const answer = await Promise.race([interrupted, pending]);
      if (interruption !== undefined) throw interruption;
      return answer;
    } catch (error) {
      // A port can reject with no reason, which must not match an interruption that never came.
      if (interruption !== undefined && error === interruption) throw error;
      if (error instanceof PlacesError) throw error;
      throw new CallFailed(error);
    } finally {
      clearTimeout(timer);
      shutdown.signal.removeEventListener("abort", onShutdown);
    }
  }

  async function claim(): Promise<Claimed | undefined> {
    const [row] = (await db.execute(sql`
      UPDATE app.place_lookup l
         SET status = 'running', attempts = l.attempts + 1, started_at = now()
        FROM (SELECT id FROM app.place_lookup
               WHERE status = 'queued'
               ORDER BY kind, created_at, id
               LIMIT 1
                 FOR UPDATE SKIP LOCKED) next
       WHERE l.id = next.id
      RETURNING l.id, l.kind, l.query, l.near_lat AS "nearLat", l.near_lng AS "nearLng",
                l.place_id AS "placeId", l.provider_ref AS "providerRef", l.attempts`)) as unknown as Claimed[];
    return row;
  }

  /** Marks the claimed attempt failed with the port's reason, if it still holds the row. */
  async function fail(row: Claimed, reason: PlacesError["reason"]): Promise<void> {
    await db.execute(sql`
      UPDATE app.place_lookup
         SET status = 'failed', error = ${reason}, finished_at = now()
       WHERE id = ${row.id} AND status = 'running' AND attempts = ${row.attempts}`);
  }

  /**
   * A timed-out attempt, if it still holds the row: queued again, or failed as `unavailable` once
   * it reaches `MAX_ATTEMPTS`, the same policy maintenance applies to a stale row.
   */
  async function retryLater(row: Claimed): Promise<void> {
    await db.execute(sql`
      UPDATE app.place_lookup
         SET status = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'queued' END::app.place_lookup_status,
             error = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'unavailable' ELSE error END,
             finished_at = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN now() ELSE finished_at END,
             started_at = NULL
       WHERE id = ${row.id} AND status = 'running' AND attempts = ${row.attempts}`);
  }

  /**
   * A shutdown: the attempt is given back and the row queued again, if this attempt still holds
   * it. The next claim then reuses the attempt number, which is safe because the aborted call
   * can store nothing: its result is dropped in `bounded`.
   */
  async function requeueForShutdown(row: Claimed): Promise<void> {
    await db.execute(sql`
      UPDATE app.place_lookup
         SET status = 'queued', attempts = attempts - 1, started_at = NULL
       WHERE id = ${row.id} AND status = 'running' AND attempts = ${row.attempts}`);
  }

  async function runSearch(row: Claimed): Promise<void> {
    const near =
      row.nearLat === null || row.nearLng === null
        ? undefined
        : { lat: Number(row.nearLat), lng: Number(row.nearLng) };
    const candidates = await bounded(async (signal) =>
      candidatesOf(await places.search(row.query ?? "", near, signal)),
    );
    await db.execute(sql`
      UPDATE app.place_lookup
         SET status = 'done', results = ${JSON.stringify(candidates)}::jsonb,
             results_version = 1, finished_at = now()
       WHERE id = ${row.id} AND status = 'running' AND attempts = ${row.attempts}`);
  }

  async function runDetails(row: Claimed): Promise<void> {
    const ref = row.providerRef ?? "";
    const details = await bounded((signal) => places.details(ref, signal));
    const fetchedAt = now();
    await db.transaction(async (tx) => {
      const held = await tx.execute(sql`
        UPDATE app.place_lookup
           SET status = 'done', finished_at = now(), results_version = 1,
               results = ${details === null ? null : JSON.stringify(details)}::jsonb
         WHERE id = ${row.id} AND status = 'running' AND attempts = ${row.attempts}
        RETURNING id`);
      // Requeued, claimed again or deleted meanwhile: this attempt no longer owns the lookup.
      if (held.length === 0 || details === null) return;
      const colon = ref.indexOf(":");
      await tx.execute(sql`
        UPDATE app.place
           SET details = ${JSON.stringify(placeDetailsOf(details, ref, fetchedAt))}::jsonb,
               details_version = 1, updated_at = now()
         WHERE id = ${row.placeId}`);
      await tx.execute(sql`
        UPDATE app.place_provider_ref SET fetched_at = ${fetchedAt.toISOString()}::timestamptz
         WHERE provider = ${ref.slice(0, colon)} AND provider_id = ${ref.slice(colon + 1)}
           AND place_id = ${row.placeId}`);
    });
  }

  /** Every tick in flight, so `stop()` can wait for each one's requeue. */
  const inFlight = new Set<Promise<boolean>>();
  /** Requeues that failed at shutdown; `stop()` reports the first. */
  const shutdownFailures: unknown[] = [];

  function tick(): Promise<boolean> {
    // Once stopping, nothing new is claimed.
    if (shutdown.signal.aborted) return Promise.resolve(false);
    const current = runTick();
    inFlight.add(current);
    const done = () => inFlight.delete(current);
    current.then(done, done);
    return current;
  }

  async function runTick(): Promise<boolean> {
    let row: Claimed | undefined;
    try {
      row = await claim();
      if (row === undefined) return false;
      await attempt(row);
      return true;
    } catch (error) {
      // The database: a row it claimed stays running, and goes stale.
      log.error({ err: safe(error), lookupId: row?.id }, "place lookup database error");
      return false;
    } finally {
      if (row !== undefined) endWaits(row.id);
    }
  }

  /** One claimed row, from the port call to the stored outcome. Throws only database errors. */
  async function attempt(row: Claimed): Promise<void> {
    try {
      if (row.kind === "search") await runSearch(row);
      else await runDetails(row);
    } catch (error) {
      if (error instanceof PlacesError) await fail(row, error.reason);
      else if (error instanceof CallTimeout) {
        log.warn({ lookupId: row.id, attempt: row.attempts }, "place lookup timed out");
        await retryLater(row);
      } else if (error instanceof CallAborted) {
        try {
          await requeueForShutdown(row);
        } catch (requeueError) {
          // First, so `stop()` reports it even when the log throws.
          shutdownFailures.push(requeueError);
          log.error({ err: safe(requeueError), lookupId: row.id }, "place lookup requeue failed");
        }
      } else if (error instanceof CallFailed) {
        // Leave the row running; once it is stale, maintenance retries it.
        log.error({ err: safe(error.cause), lookupId: row.id }, "place lookup failed");
      } else throw error;
    }
  }

  async function maintain(): Promise<void> {
    await db.execute(sql`
      UPDATE app.place_lookup
         SET status = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'queued' END::app.place_lookup_status,
             error = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'unavailable' ELSE error END,
             finished_at = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN now() ELSE finished_at END,
             started_at = NULL
       WHERE id IN (SELECT id FROM app.place_lookup
                     WHERE status = 'running' AND started_at < now() - ${STALE_RUNNING}::interval
                       FOR UPDATE SKIP LOCKED)`);
    // Details still to fetch are kept: an import may have queued them long before any run.
    await db.execute(sql`
      DELETE FROM app.place_lookup
       WHERE id IN (SELECT id FROM app.place_lookup
                     WHERE created_at < now() - ${KEEP_FOR}::interval
                       AND NOT (kind = 'details' AND status IN ('queued', 'running'))
                       FOR UPDATE SKIP LOCKED)`);
  }

  /** The polls waiting here, each for an attempt at its search or the end of the run. */
  const waits = new Set<{ searchId: string; end: () => void }>();

  function endWaits(searchId?: string): void {
    for (const wait of waits) {
      if (searchId === undefined || wait.searchId === searchId) wait.end();
    }
  }

  /** The run in progress, if any, and whether a start has asked for a pass that has not begun. */
  let run: Promise<void> | null = null;
  let passWanted = false;

  async function runPasses(): Promise<void> {
    while (passWanted && !shutdown.signal.aborted) {
      passWanted = false;
      try {
        await pass();
      } catch {
        // Only a log that throws gets here, so there is nowhere to report it. The run goes on.
      }
    }
    // No await since the check above, so no start can fall between it and going idle.
    run = null;
    endWaits();
  }

  /** Tidies up, then finishes queued lookups until none are left or the database fails. */
  async function pass(): Promise<void> {
    try {
      await maintain();
    } catch (error) {
      log.error({ err: safe(error) }, "place lookup maintenance error");
      return;
    }
    let more = true;
    while (more) more = await tick();
  }

  let stopping: Promise<void> | null = null;

  /** The one stop: every caller of `stop()` gets this promise, so all see the same outcome. */
  async function drain(): Promise<void> {
    shutdown.abort();
    // The run ends once the aborted call has been requeued; every direct `tick()` is drained too.
    await run;
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    // A requeue that failed leaves its row running: report it so shutdown does not look clean.
    if (shutdownFailures.length > 0) throw shutdownFailures[0];
  }

  return {
    tick,
    maintain,
    start() {
      if (shutdown.signal.aborted) return;
      passWanted = true;
      run ??= runPasses();
    },
    attempted(searchId, signal) {
      return new Promise((resolve) => {
        if (run === null || signal.aborted) return resolve();
        const end = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", end);
          waits.delete(wait);
          resolve();
        };
        const wait = { searchId, end };
        const timer = setTimeout(end, POLL_WAIT_MS);
        signal.addEventListener("abort", end);
        waits.add(wait);
      });
    },
    stop() {
      stopping ??= drain();
      return stopping;
    },
  };
}
