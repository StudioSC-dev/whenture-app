import type { BlobStore, Notifier } from "@whenture/ports";
import type { Sql } from "postgres";
import { addDays, manilaDay, manilaInstant } from "../dates.ts";
import type { PauseReason } from "../jobs/backoff.ts";
import type { Logger } from "../log.ts";
import type { SourceId } from "../sources/types.ts";
import { captureTimestamp } from "../store/raw.ts";
import {
  type RouteFreshness,
  routeFreshness,
  runStatsBetween,
  type SourceDayStats,
} from "./runs.ts";

/**
 * Alert rules. ntfy is deferred, so the Notifier in production is LogNotifier (one JSON line per
 * alert in the container log).
 *
 * 1. A source paused (block page, CAPTCHA or 3 failures in a row): sent by the runner.
 * 2. A parser error on a new response shape: sent by the runner.
 * 3. No observations for a route in 36 hours: checked by the scheduler loop.
 * 4. A day's success rate under 90% (per source, the previous Manila day): checked once a day.
 * 5. Restarts in a loop: a startup-count heuristic. Each start writes a marker through the
 *    BlobStore; 3 or more starts within 10 minutes alert. A crash before the marker is written
 *    (a bad environment, say) is not counted; Docker's restart policy and `docker ps` cover that.
 */
export const STALE_ROUTE_HOURS = 36;
export const MIN_SUCCESS_RATE = 0.9;
export const RESTART_LOOP_COUNT = 3;
export const RESTART_LOOP_MINUTES = 10;

export function sourcePausedAlert(
  source: SourceId,
  reason: PauseReason,
  until: Date | null,
  note: string,
): Parameters<Notifier["send"]>[0] {
  return {
    title: `Scraper source paused: ${source}`,
    message: `${reason === "blocked" ? "Block page or CAPTCHA" : "3 failures in a row"}; paused until ${until?.toISOString() ?? "unknown"}. ${note}`,
    priority: "high",
    tags: ["scraper", "paused", source],
  };
}

export function parseErrorAlert(
  source: SourceId,
  jobId: string,
  parserVersion: string,
  message: string,
  rawKey: string | null,
): Parameters<Notifier["send"]>[0] {
  return {
    title: `Parser error: ${source}`,
    message: `Parser ${parserVersion} failed on a response shape it doesn't know (job ${jobId}): ${message}. Raw: ${rawKey ?? "not saved"}`,
    priority: "high",
    tags: ["scraper", "parse_error", source],
  };
}

/** Pure: routes whose newest observation is older than 36 hours, or that never had one once the process has been up that long. */
export function staleRoutes(
  rows: readonly RouteFreshness[],
  now: Date,
  startedAt: Date,
): RouteFreshness[] {
  const limit = now.getTime() - STALE_ROUTE_HOURS * 3_600_000;
  return rows.filter((r) =>
    r.lastObservedAt === null ? startedAt.getTime() <= limit : r.lastObservedAt.getTime() < limit,
  );
}

/** Pure: sources whose success rate for the day is under 90%. */
export function lowSuccess(stats: readonly SourceDayStats[]): SourceDayStats[] {
  return stats.filter((s) => s.total > 0 && s.ok / s.total < MIN_SUCCESS_RATE);
}

/** Pure: whether the start times (newest included) show a restart loop. */
export function isRestartLoop(starts: readonly Date[], now: Date): boolean {
  const since = now.getTime() - RESTART_LOOP_MINUTES * 60_000;
  return starts.filter((s) => s.getTime() >= since).length >= RESTART_LOOP_COUNT;
}

const STARTUP_PREFIX = "health/startups";

function parseTimestamp(ts: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(ts);
  if (m === null) return null;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
}

/**
 * Writes this start's marker (`health/startups/{scraperId}/{timestamp}`), prunes markers older
 * than an hour, and returns whether the recent starts look like a restart loop.
 */
export async function recordStartup(
  store: BlobStore,
  scraperId: string,
  now: Date,
): Promise<{ loop: boolean; recentStarts: number }> {
  const prefix = `${STARTUP_PREFIX}/${scraperId.replace(/[^A-Za-z0-9._-]/g, "-")}/`;
  await store.put(`${prefix}${captureTimestamp(now)}`, new Uint8Array(), {
    contentType: "text/plain",
  });
  const starts: Date[] = [];
  const hourAgo = now.getTime() - 3_600_000;
  for await (const key of store.list(prefix)) {
    const at = parseTimestamp(key.slice(prefix.length));
    if (at === null) continue;
    if (at.getTime() < hourAgo) await store.delete(key);
    else starts.push(at);
  }
  const since = now.getTime() - RESTART_LOOP_MINUTES * 60_000;
  return {
    loop: isRestartLoop(starts, now),
    recentStarts: starts.filter((s) => s.getTime() >= since).length,
  };
}

export type HealthDeps = {
  sql: Sql;
  notifier: Notifier;
  log: Logger;
  /** When this process started (rule 3 waits 36 hours before flagging a route with no data). */
  startedAt: Date;
  /** Rule 3 only applies when a running source can collect month calendars. */
  collectsFlights: boolean;
};

const REALERT_MS = 24 * 3_600_000;

/** Periodic checks for rules 3 and 4; each alert repeats at most once a day per subject. */
export class HealthMonitor {
  readonly #deps: HealthDeps;
  readonly #lastSent = new Map<string, number>();
  #successCheckedFor: string | null = null;

  constructor(deps: HealthDeps) {
    this.#deps = deps;
  }

  async #send(key: string, now: Date, alert: Parameters<Notifier["send"]>[0]): Promise<boolean> {
    const last = this.#lastSent.get(key);
    if (last !== undefined && now.getTime() - last < REALERT_MS) return false;
    this.#lastSent.set(key, now.getTime());
    await this.#deps.notifier.send(alert);
    return true;
  }

  /** Rule 3. Returns the destinations alerted on. */
  async checkStaleRoutes(now: Date): Promise<string[]> {
    if (!this.#deps.collectsFlights) return [];
    const stale = staleRoutes(await routeFreshness(this.#deps.sql), now, this.#deps.startedAt);
    const sent: string[] = [];
    for (const r of stale) {
      const since = r.lastObservedAt?.toISOString() ?? "never";
      const ok = await this.#send(`stale:${r.routeId}`, now, {
        title: `No prices for ${r.destination}`,
        message: `No observations for the ${r.destination} route in ${STALE_ROUTE_HOURS} hours (last: ${since}).`,
        priority: "default",
        tags: ["scraper", "stale_route"],
      });
      if (ok) sent.push(r.destination);
    }
    return sent;
  }

  /** Rule 4, once per Manila day, for the day before. Returns the sources alerted on. */
  async checkDailySuccess(now: Date): Promise<string[]> {
    const today = manilaDay(now);
    if (this.#successCheckedFor === today) return [];
    this.#successCheckedFor = today;
    const yesterday = addDays(today, -1);
    const stats = await runStatsBetween(
      this.#deps.sql,
      manilaInstant(yesterday, 0),
      manilaInstant(today, 0),
    );
    const sent: string[] = [];
    for (const s of lowSuccess(stats)) {
      const pct = Math.round((s.ok / s.total) * 100);
      const ok = await this.#send(`success:${s.source}:${yesterday}`, now, {
        title: `Low success rate: ${s.source}`,
        message: `${s.source} succeeded on ${s.ok} of ${s.total} runs on ${yesterday} (${pct}%, under ${MIN_SUCCESS_RATE * 100}%).`,
        priority: "default",
        tags: ["scraper", "success_rate", s.source],
      });
      if (ok) sent.push(s.source);
    }
    return sent;
  }

  async check(now: Date): Promise<void> {
    const stale = await this.checkStaleRoutes(now);
    const low = await this.checkDailySuccess(now);
    if (stale.length > 0 || low.length > 0) {
      this.#deps.log("health alerts sent", { staleRoutes: stale.length, lowSuccess: low });
    }
  }
}
