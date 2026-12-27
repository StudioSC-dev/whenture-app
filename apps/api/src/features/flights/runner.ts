import type { Db } from "@whenture/db";
import { type FlightLeg, type FlightSchedules, FlightSchedulesError } from "@whenture/ports";
import { sql } from "drizzle-orm";
import type { Logger } from "pino";
import { loggedError } from "../../middleware/logging.ts";
import { chooseLegs } from "./legs.ts";
import { type FlightLookups, LEGS_VERSION } from "./types.ts";

/*
 * The flight lookup runner: built by main.ts, outside every request, in the shape of the place
 * lookup runner. A run starts when something asks for one (a lookup, a poll, process start) and
 * makes a pass: it tidies up, then finishes queued lookups one at a time until none are queued.
 * Then it ends and leaves no timer, so an idle process sends the database nothing.
 *
 * Each call to the source is decided and recorded in one transaction, under a transaction-level
 * advisory lock that every API process on the database takes: it claims the oldest queued
 * lookup, checks the weekly hard cap against the recorded calls, waits in the database until one
 * second has passed since the last recorded call, records the call with its time and marks the
 * lookup running. Only once that has committed is the source called, outside any transaction. So
 * the cap and the spacing hold across processes, and a lookup another transaction has not yet
 * committed is never seen.
 *
 * A call counts from the moment it is recorded and is never given back, also when the process
 * stops before the answer. A lookup gets at most two calls: a second only after the first was
 * `unavailable` (or cut off at the time limit), or after a run was left unfinished for over 2
 * minutes. `calls` is the call's token: a result is stored only while the lookup is still
 * `running` with that many calls, so the answer of an earlier call changes nothing.
 *
 * It writes only `flight_lookup` and `flight_source_call`, which are server only. No log line
 * holds the flight number, the date, an airport or the key: only the lookup id, the status and
 * the reason.
 */

/** A running lookup older than this is taken up again, or failed after its second call. */
export const STALE_RUNNING = "2 minutes";
/** The most calls one lookup gets. */
export const MAX_CALLS = 2;
/** Lookups and call records older than this are deleted. */
export const KEEP_FOR = "7 days";
/** The time limit on one call to the source. */
export const CALL_TIMEOUT_MS = 15_000;
/** The least time between two recorded calls: the source allows one request a second. */
export const CALL_SPACING_MS = 1_000;
/**
 * Added to the spacing, for the moment between a call's record and the call itself, so two calls
 * also reach the source a second apart.
 */
export const SPACING_MARGIN_MS = 50;
/** The longest a poll waits for its lookup. */
export const POLL_WAIT_MS = 2_000;
/** The advisory lock every process takes to decide and record a call. */
export const CALL_LOCK = 951_000_001;

/** The runner is stopping, so the active call was aborted. */
class CallAborted extends Error {
  constructor() {
    super("the flight lookup runner is stopping");
    this.name = "CallAborted";
  }
}

/** A call that did not answer within the time limit. */
class CallTimeout extends Error {
  constructor(ms: number) {
    super(`the flight source did not answer within ${ms} ms`);
    this.name = "CallTimeout";
  }
}

/** A call that failed with something other than the port's typed error. */
class CallFailed extends Error {
  constructor() {
    super("the flight source failed unexpectedly");
    this.name = "CallFailed";
  }
}

/**
 * A lookup with a recorded call. `createdAt` pins the row itself: a row deleted as too old and a
 * new one made later with the same id never match the same call.
 */
type Claimed = {
  id: string;
  createdAt: string;
  flightNumber: string;
  flightDate: string;
  calls: number;
};

type Claim =
  | { kind: "none" }
  /** Decided without a call: no provider, or the hard cap. */
  | { kind: "decided"; id: string }
  | { kind: "call"; row: Claimed };

export interface FlightLookupRunnerOptions {
  db: Db;
  /** The source, or null when `FLIGHTS_PROVIDER` is `none`: every lookup fails `unavailable`. */
  schedules: FlightSchedules | null;
  log: Pick<Logger, "error" | "warn">;
  /** `busyToday` is set when more than this many calls are recorded in the last 24 hours. */
  softDaily: number;
  /** No call is made once this many are recorded in the last 7 days. */
  hardWeekly: number;
  /** The time limit on one call. Default 15 000 ms. */
  callTimeoutMs?: number;
  /** The least time between two recorded calls. Default 1 000 ms; 0 turns spacing off. */
  callSpacingMs?: number;
}

export interface FlightLookupRunner extends FlightLookups {
  /** Decides or calls for one queued lookup. False when nothing was queued or the database failed. */
  tick(): Promise<boolean>;
  /** Takes up stale running lookups and deletes old rows. Skips rows another process has locked. */
  maintain(): Promise<void>;
  /**
   * Aborts the active call, then ends the run. The aborted call stays counted and its lookup
   * stays running until it goes stale. Every call returns the same promise; stopping is final.
   */
  stop(): Promise<void>;
}

/** An error as the log gets it: a database error without its values. */
function safe(error: unknown): unknown {
  return error instanceof Error ? loggedError(error) : error;
}

export function createFlightLookupRunner(options: FlightLookupRunnerOptions): FlightLookupRunner {
  const { db, schedules, log, softDaily, hardWeekly } = options;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const spacingMs = options.callSpacingMs ?? CALL_SPACING_MS;
  const waitMs = spacingMs > 0 ? spacingMs + SPACING_MARGIN_MS : 0;

  /** Aborted by `stop()`. A stop is final. */
  const shutdown = new AbortController();

  /** Whether more than the soft cap's calls are recorded in the last 24 hours. */
  const busyToday = sql`((SELECT count(*) FROM app.flight_source_call
                          WHERE called_at > clock_timestamp() - interval '24 hours') > ${softDaily})`;

  /**
   * One call with its own signal, or `CallTimeout` once the time limit passes, or `CallAborted`
   * once the runner stops. An answer that arrives after either never wins.
   */
  async function bounded(row: Claimed, source: FlightSchedules): Promise<FlightLeg[]> {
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
      const pending = source.legs(row.flightNumber, row.flightDate, controller.signal);
      pending.catch(() => undefined);
      const answer = await Promise.race([interrupted, pending]);
      if (interruption !== undefined) throw interruption;
      return answer;
    } catch (error) {
      if (interruption !== undefined && error === interruption) throw error;
      if (error instanceof FlightSchedulesError) throw error;
      throw new CallFailed();
    } finally {
      clearTimeout(timer);
      shutdown.signal.removeEventListener("abort", onShutdown);
    }
  }

  /** Claims the oldest queued lookup and, when a call may be made, records it. */
  async function claim(): Promise<Claim> {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${CALL_LOCK})`);
      const [row] = (await tx.execute(sql`
        SELECT id FROM app.flight_lookup
         WHERE status = 'queued'
         ORDER BY created_at, id
         LIMIT 1
           FOR UPDATE SKIP LOCKED`)) as unknown as { id: string }[];
      if (row === undefined) return { kind: "none" };
      const decide = async (error: string) => {
        await tx.execute(sql`
          UPDATE app.flight_lookup
             SET status = 'failed', error = ${error}, busy_today = ${busyToday},
                 finished_at = clock_timestamp(), started_at = NULL
           WHERE id = ${row.id}`);
        return { kind: "decided", id: row.id } as const;
      };
      if (schedules === null) return await decide("unavailable");
      const [cap] = (await tx.execute(sql`
        SELECT count(*)::int AS recorded FROM app.flight_source_call
         WHERE called_at > clock_timestamp() - interval '7 days'`)) as unknown as {
        recorded: number;
      }[];
      if ((cap?.recorded ?? 0) >= hardWeekly) return await decide("limit_reached");
      if (waitMs > 0) {
        await tx.execute(sql`
          SELECT pg_sleep(greatest(0, extract(epoch FROM
                   (SELECT max(called_at) FROM app.flight_source_call)
                   + ${waitMs}::float8 * interval '1 millisecond' - clock_timestamp())))`);
      }
      // Stopping: record nothing, so no call is counted that will not be made.
      if (shutdown.signal.aborted) return { kind: "none" };
      await tx.execute(
        sql`INSERT INTO app.flight_source_call (called_at) VALUES (clock_timestamp())`,
      );
      const [claimed] = (await tx.execute(sql`
        UPDATE app.flight_lookup
           SET status = 'running', calls = calls + 1, started_at = clock_timestamp()
         WHERE id = ${row.id}
        RETURNING id, created_at::text AS "createdAt", flight_number AS "flightNumber", flight_date::text AS "flightDate", calls`)) as unknown as Claimed[];
      if (claimed === undefined) throw new Error("the claimed lookup is gone");
      return { kind: "call", row: claimed };
    });
  }

  /** The lookup finished by this call: the same row, and the call still its latest. */
  const held = (row: Claimed) =>
    sql`id = ${row.id} AND created_at = ${row.createdAt}::timestamptz
        AND status = 'running' AND calls = ${row.calls}`;

  /** Stores the legs with the source's line and its address as they are now, never read again. */
  async function done(row: Claimed, legs: FlightLeg[], source: FlightSchedules): Promise<void> {
    await db.execute(sql`
      UPDATE app.flight_lookup
         SET status = 'done', legs = ${JSON.stringify(legs)}::jsonb, legs_version = ${LEGS_VERSION},
             attribution = ${source.attribution}, attribution_url = ${source.attributionUrl},
             busy_today = ${busyToday}, error = NULL,
             finished_at = clock_timestamp()
       WHERE ${held(row)}`);
  }

  async function fail(row: Claimed, reason: string): Promise<void> {
    await db.execute(sql`
      UPDATE app.flight_lookup
         SET status = 'failed', error = ${reason}, busy_today = ${busyToday},
             finished_at = clock_timestamp()
       WHERE ${held(row)}`);
  }

  /** An `unavailable` call: queued for its second call, or failed after it. */
  async function retryLater(row: Claimed): Promise<void> {
    await db.execute(sql`
      UPDATE app.flight_lookup
         SET status = CASE WHEN calls >= ${MAX_CALLS} THEN 'failed' ELSE 'queued' END::app.flight_lookup_status,
             error = CASE WHEN calls >= ${MAX_CALLS} THEN 'unavailable' ELSE error END,
             busy_today = CASE WHEN calls >= ${MAX_CALLS} THEN ${busyToday} ELSE busy_today END,
             finished_at = CASE WHEN calls >= ${MAX_CALLS} THEN clock_timestamp() ELSE finished_at END,
             started_at = NULL
       WHERE ${held(row)}`);
  }

  /** One recorded call, from the source to the stored outcome. Throws only database errors. */
  async function attempt(row: Claimed, source: FlightSchedules): Promise<void> {
    let legs: FlightLeg[];
    try {
      legs = await bounded(row, source);
    } catch (error) {
      if (error instanceof CallAborted) return;
      if (error instanceof FlightSchedulesError && error.reason !== "unavailable") {
        const reason = error.reason === "rate_limited" ? "limit_reached" : error.reason;
        await fail(row, reason);
        return;
      }
      const reason = error instanceof CallTimeout ? "timeout" : "unavailable";
      log.warn({ lookupId: row.id, call: row.calls, reason }, "flight lookup call failed");
      await retryLater(row);
      return;
    }
    const chosen = chooseLegs(legs, row.flightDate);
    if (chosen.length === 0) await fail(row, "not_found");
    else await done(row, chosen, source);
  }

  /** Every tick in flight, so `stop()` can wait for each one. */
  const inFlight = new Set<Promise<boolean>>();

  function tick(): Promise<boolean> {
    if (shutdown.signal.aborted) return Promise.resolve(false);
    const current = runTick();
    inFlight.add(current);
    const settle = () => inFlight.delete(current);
    current.then(settle, settle);
    return current;
  }

  async function runTick(): Promise<boolean> {
    let id: string | undefined;
    try {
      const claimed = await claim();
      if (claimed.kind === "none") return false;
      if (claimed.kind === "decided") {
        id = claimed.id;
        return true;
      }
      id = claimed.row.id;
      // A claim of kind "call" is made only with a source.
      if (schedules !== null) await attempt(claimed.row, schedules);
      return true;
    } catch (error) {
      // The database: a lookup it marked running stays running, and goes stale.
      log.error({ err: safe(error), lookupId: id }, "flight lookup database error");
      return false;
    } finally {
      if (id !== undefined) endWaits(id);
    }
  }

  async function maintain(): Promise<void> {
    await db.execute(sql`
      UPDATE app.flight_lookup
         SET status = CASE WHEN calls >= ${MAX_CALLS} THEN 'failed' ELSE 'queued' END::app.flight_lookup_status,
             error = CASE WHEN calls >= ${MAX_CALLS} THEN 'unavailable' ELSE error END,
             busy_today = CASE WHEN calls >= ${MAX_CALLS} THEN ${busyToday} ELSE busy_today END,
             finished_at = CASE WHEN calls >= ${MAX_CALLS} THEN clock_timestamp() ELSE finished_at END,
             started_at = NULL
       WHERE id IN (SELECT id FROM app.flight_lookup
                     WHERE status = 'running' AND started_at < now() - ${STALE_RUNNING}::interval
                       FOR UPDATE SKIP LOCKED)`);
    await db.execute(sql`
      DELETE FROM app.flight_lookup
       WHERE id IN (SELECT id FROM app.flight_lookup
                     WHERE created_at < now() - ${KEEP_FOR}::interval
                       FOR UPDATE SKIP LOCKED)`);
    await db.execute(sql`
      DELETE FROM app.flight_source_call
       WHERE id IN (SELECT id FROM app.flight_source_call
                     WHERE called_at < now() - ${KEEP_FOR}::interval
                       FOR UPDATE SKIP LOCKED)`);
  }

  /** The polls waiting here, each for its lookup or the end of the run. */
  const waits = new Set<{ lookupId: string; end: () => void }>();

  function endWaits(lookupId?: string): void {
    for (const wait of waits) {
      if (lookupId === undefined || wait.lookupId === lookupId) wait.end();
    }
  }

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
      log.error({ err: safe(error) }, "flight lookup maintenance error");
      return;
    }
    let more = true;
    while (more) more = await tick();
  }

  let stopping: Promise<void> | null = null;

  async function drain(): Promise<void> {
    shutdown.abort();
    await run;
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  }

  return {
    tick,
    maintain,
    start() {
      if (shutdown.signal.aborted) return;
      passWanted = true;
      run ??= runPasses();
    },
    attempted(lookupId, signal) {
      return new Promise((resolve) => {
        if (run === null || signal.aborted) return resolve();
        const end = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", end);
          waits.delete(wait);
          resolve();
        };
        const wait = { lookupId, end };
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
