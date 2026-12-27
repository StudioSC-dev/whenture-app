import { LogNotifier } from "@whenture/adapters/log-notifier";
import { createDb } from "@whenture/db";
import { BrowserSession } from "../browser/browser.ts";
import { createBlobStore, type RunEnv } from "../config.ts";
import { HealthMonitor, recordStartup } from "../health/alerts.ts";
import { fileMemoryReaders, MemoryGuard } from "../jobs/memory.ts";
import {
  MIN_SCHEDULER_INTERVAL_MS,
  realSleep,
  SCHEDULER_INTERVAL_MS,
  type Sleep,
  scaled,
} from "../jobs/pacing.ts";
import { Runner, recoverStaleJobs } from "../jobs/runner.ts";
import { Scheduler } from "../jobs/scheduler.ts";
import { errorMessage, jsonLogger, type Logger } from "../log.ts";
import { resolveSources } from "../sources/registry.ts";
import { loadExactDateWatches } from "../watchlist/exact-dates.ts";

/** Pool size: one connection reserved for the advisory lock, two for jobs and the scheduler. */
const POOL_MAX = 3;

export type ServiceLoopsDeps = {
  signal: AbortSignal;
  intervalMs: number;
  sleep: Sleep;
  /** The scheduler's tick: reconciles the queue (cancels stale and duplicate jobs). */
  tick: () => Promise<void>;
  /** After a tick that succeeded (the health checks). */
  afterTick: () => Promise<void>;
  runner: (signal: AbortSignal) => Promise<void>;
  log: Logger;
};

/**
 * The scheduler loop and the runner loop side by side until the signal aborts. The runner starts
 * only after a tick has succeeded, so stale or duplicate jobs left in the queue by a previous run
 * are cancelled before anything is claimed; a failed tick is retried at the next interval.
 */
export async function serviceLoops(d: ServiceLoopsDeps): Promise<void> {
  let reconciled = () => {};
  const firstTick = new Promise<void>((resolve) => {
    reconciled = resolve;
  });
  const schedulerLoop = async () => {
    while (!d.signal.aborted) {
      try {
        await d.tick();
        reconciled();
        await d.afterTick();
      } catch (error) {
        d.log("scheduler tick failed", { error: errorMessage(error) });
      }
      await d.sleep(d.intervalMs, d.signal);
    }
    // Lets the runner loop see the abort and return.
    reconciled();
  };
  const runnerLoop = async () => {
    await firstTick;
    if (!d.signal.aborted) await d.runner(d.signal);
  };
  await Promise.all([schedulerLoop(), runnerLoop()]);
}

/**
 * `run` mode, the composition root: env, database (scraper role), BlobStore, LogNotifier (ntfy is
 * deferred), then the scheduler loop and the runner loop side by side until SIGTERM or SIGINT.
 * On a signal the runner finishes the job in flight, releases the lock, and the browser and pool
 * are closed. The browser starts only when a job needs a page.
 */
export async function runService(env: RunEnv): Promise<number> {
  const log = jsonLogger();
  const startedAt = new Date();
  // Before anything else: a bad watch file stops startup here.
  const exactDates = loadExactDateWatches(env.SCRAPER_EXACT_WATCHES_FILE, log);
  const scale = env.SCRAPER_PACING_SCALE;
  const sources = resolveSources(env.SCRAPER_SOURCES, { pacingScale: scale });
  const store = createBlobStore(env);
  const notifier = new LogNotifier();

  log("scraper starting", {
    scraperId: env.SCRAPER_ID,
    sources: sources.map((s) => ({ id: s.id, ...s.capabilities })),
    pacingScale: scale,
    dailyJobCap: env.SCRAPER_DAILY_JOB_CAP,
    minHostFreeMb: env.SCRAPER_MIN_HOST_FREE_MB,
  });
  if (scale !== 1) log("pacing scaled for a dry run", { pacingScale: scale });

  const startup = await recordStartup(store, env.SCRAPER_ID, startedAt);
  if (startup.loop) {
    await notifier.send({
      title: "Scraper restarting in a loop",
      message: `${startup.recentStarts} starts in the last 10 minutes on ${env.SCRAPER_ID}.`,
      priority: "high",
      tags: ["scraper", "restart_loop"],
    });
  }

  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    log("shutdown requested", { signal });
    controller.abort();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  const db = createDb(env.DATABASE_URL, { max: POOL_MAX, role: "scraper" });
  const pages = new BrowserSession({
    maxJobsPerBrowser: env.SCRAPER_MAX_JOBS_PER_BROWSER,
    browserLimitMb: env.SCRAPER_BROWSER_LIMIT_MB,
  });
  try {
    const recovered = await recoverStaleJobs(db.$client);
    log("stale jobs recovered", { count: recovered });

    const clock = () => new Date();
    const random = Math.random;
    const scheduler = new Scheduler({
      db,
      sources,
      exactDates,
      clock,
      random,
      scale,
      log,
      dailyJobCap: env.SCRAPER_DAILY_JOB_CAP,
    });
    const health = new HealthMonitor({
      sql: db.$client,
      notifier,
      log,
      startedAt,
      collectsFlights: sources.some((s) => s.capabilities.monthCalendar),
    });
    const runner = new Runner({
      db,
      store,
      notifier,
      sources,
      scraperId: env.SCRAPER_ID,
      memory: new MemoryGuard(fileMemoryReaders(), env.SCRAPER_MIN_HOST_FREE_MB),
      pages,
      clock,
      random,
      sleep: realSleep,
      scale,
      log,
      dailyJobCap: env.SCRAPER_DAILY_JOB_CAP,
    });

    await serviceLoops({
      signal: controller.signal,
      intervalMs: scaled(SCHEDULER_INTERVAL_MS, scale, MIN_SCHEDULER_INTERVAL_MS),
      sleep: realSleep,
      tick: async () => {
        await scheduler.tick();
      },
      afterTick: () => health.check(clock()),
      runner: (signal) => runner.loop(signal),
      log,
    });
    log("scraper stopped");
    return 0;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await pages.close();
    await db.$client.end({ timeout: 5 });
  }
}
