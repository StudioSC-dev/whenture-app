import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { MemoryBlobStore, MemoryNotifier } from "@whenture/ports/fakes";
import { beforeAll, describe, expect, it } from "vitest";
import type { PageProvider } from "../src/browser/browser.ts";
import { addDays, manilaDay } from "../src/dates.ts";
import { fileMemoryReaders, MemoryGuard } from "../src/jobs/memory.ts";
import { Runner, type StepResult } from "../src/jobs/runner.ts";
import { hotelStays, Scheduler } from "../src/jobs/scheduler.ts";
import { silentLogger } from "../src/log.ts";
import { stubSource } from "../src/sources/stub/index.ts";
import { loadExactDateWatches } from "../src/watchlist/exact-dates.ts";
import { ownerSql, scraperDb, seedWatchlist, yesterdayAt } from "./helpers.ts";

/**
 * `run` mode with the stub source end to end against Postgres 18: the watchlist seeded by
 * packages/db's seed as the owner, the scheduler and runner logged in as whenture_scraper.
 */
const owner = ownerSql();
const db = scraperDb();
const clock = () => yesterdayAt("10:00");
/** The committed example watches (made-up trips), read the way `run` mode reads its watch file. */
const exactDates = loadExactDateWatches(
  fileURLToPath(new URL("../watchlist.example.json", import.meta.url)),
  silentLogger,
);

const noBrowser: PageProvider = {
  withPage: () => Promise.reject(new Error("the stub must not need a browser")),
  afterJob: async () => {},
  close: async () => {},
};

/**
 * The partition of prices.flight_price_obs that holds `at`, made the way prices.ensure_partitions
 * makes it (UTC month, `flight_price_obs_YYYY_MM`). On the first of a month yesterday 10:00 Manila
 * is still in the previous UTC month, which a fresh database has no partition for.
 */
async function ensureFlightPartitionAt(at: Date): Promise<void> {
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  const pad = (n: number) => String(n).padStart(2, "0");
  const bound = (y: number, m: number) => `${y}-${pad(m + 1)}-01 00:00:00+00`;
  const next = new Date(Date.UTC(year, month + 1, 1));
  const name = `flight_price_obs_${year}_${pad(month + 1)}`;
  await owner.unsafe(
    `CREATE TABLE IF NOT EXISTS prices.${name} PARTITION OF prices.flight_price_obs FOR VALUES FROM ('${bound(year, month)}') TO ('${bound(next.getUTCFullYear(), next.getUTCMonth())}')`,
  );
}

beforeAll(async () => {
  await ensureFlightPartitionAt(clock());
  await owner`DELETE FROM prices.scrape_job`;
  await owner`DELETE FROM prices.source_state`;
  await owner`DELETE FROM prices.flight_price_latest`;
  seedWatchlist();
});

describe("run mode with the stub source", () => {
  it("queues deduped jobs (scheduler run twice), runs them in priority order and records everything", async () => {
    const scheduler = new Scheduler({
      db,
      sources: [stubSource],
      exactDates,
      clock,
      random: Math.random,
      // A tiny spread so every job of the day is already due.
      scale: 0.000_001,
      log: silentLogger,
    });

    const first = await scheduler.tick();
    expect(first.partitionsEnsured).toBe(true);
    const day = manilaDay(clock());
    const hotelPerArea = new Set(hotelStays(addDays(day, 1)).map((s) => `${s.checkIn}|${s.stay}`))
      .size;
    // Month calendars: Tokyo 24, Hong Kong 12, Melbourne 24, Coron 6, Siargao 6.
    // Exact dates: 2 trips x 2 cabins x 2 slots. Hotels: 8 areas x 5 or 6 distinct weekend stays
    // (5 when the first Friday from tomorrow falls in the next month, so two months share it).
    expect(hotelPerArea).toBeGreaterThanOrEqual(5);
    expect(hotelPerArea).toBeLessThanOrEqual(6);
    const expected = 72 + 8 + 8 * hotelPerArea;
    expect(first).toMatchObject({ planned: expected, inserted: expected });

    const second = await scheduler.tick();
    expect(second).toEqual({ planned: expected, inserted: 0, partitionsEnsured: false });

    // Files share one database and run in an order this file does not control (runner.test.ts
    // leaves its last test's rows behind). Plant such leftovers: the counts below are this run's.
    const leftover = { runId: crypto.randomUUID(), at: clock(), day: addDays(day, 30) };
    await owner`
      INSERT INTO prices.flight_price_obs
        (observed_at, source, route_id, origin, dest, depart_date, cabin, filter, price_minor, currency, run_id)
      VALUES (${leftover.at}, 'booking', ${crypto.randomUUID()}, 'MNL', 'NRT', ${leftover.day},
              'economy', 'cheapest', 1000000, 'PHP', ${leftover.runId})`;
    await owner`
      INSERT INTO prices.flight_itinerary_obs
        (observed_at, depart_date, cabin, carriers, price_minor, currency, run_id)
      VALUES (${leftover.at}, ${leftover.day}, 'economy', ${["PR"]}, 1000000, 'PHP', ${leftover.runId})`;

    const counts = await owner<{ source: string; kind: string; n: number; keys: number }[]>`
      SELECT source, kind::text, count(*)::int AS n, count(DISTINCT dedupe_key)::int AS keys
        FROM prices.scrape_job GROUP BY 1, 2 ORDER BY 2`;
    expect(counts).toEqual([
      { source: "stub", kind: "exact_dates", n: 8, keys: 8 },
      { source: "stub", kind: "hotel_search", n: 8 * hotelPerArea, keys: 8 * hotelPerArea },
      { source: "stub", kind: "month_calendar", n: 72, keys: 72 },
    ]);

    const store = new MemoryBlobStore();
    const notifier = new MemoryNotifier();
    const runner = new Runner({
      db,
      store,
      notifier,
      sources: [stubSource],
      scraperId: "e2e",
      memory: new MemoryGuard(fileMemoryReaders(), 1),
      pages: noBrowser,
      clock,
      random: Math.random,
      sleep: async () => {},
      scale: 1,
      log: silentLogger,
    });
    const steps: StepResult[] = [];
    for (let i = 0; i < 12; i++) steps.push(await runner.runOnce());
    const ran = steps.flatMap((s) => (s.kind === "ran" ? [s] : []));
    expect(ran).toHaveLength(12);
    expect(ran.every((s) => s.outcome === "ok")).toBe(true);
    // The 8 exact-date checks (priority 1) first, then the priority 3 calendars.
    expect(ran.map((s) => s.priority)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 3, 3, 3, 3]);
    expect(notifier.sent).toEqual([]);

    // scrape_run holds only this test's runs (the beforeAll job delete cascades to it).
    const [itin] = await owner`
      SELECT count(*)::int AS n FROM prices.flight_itinerary_obs
       WHERE run_id IN (SELECT id FROM prices.scrape_run)`;
    expect(itin?.n).toBe(8 * 3);
    const calendarRows = ran.slice(8).reduce((sum, s) => sum + s.rowsWritten, 0);
    const [obs] = await owner`
      SELECT count(*)::int AS n FROM prices.flight_price_obs
       WHERE run_id IN (SELECT id FROM prices.scrape_run)`;
    expect(obs?.n).toBe(calendarRows);
    const [latest] = await owner`
      SELECT count(*)::int AS n, bool_and(price_minor = min_seen_minor) AS consistent
        FROM prices.flight_price_latest`;
    expect(latest?.n).toBeGreaterThan(0);
    expect(latest?.consistent).toBe(true);

    const runs = await owner<
      { outcome: string; parser_version: string; peak_memory_mb: number; raw_key: string }[]
    >`SELECT outcome, parser_version, peak_memory_mb, raw_key FROM prices.scrape_run`;
    expect(runs).toHaveLength(12);
    for (const run of runs) {
      expect(run).toMatchObject({ outcome: "ok", parser_version: "stub-1" });
      expect(run.peak_memory_mb).toBeGreaterThan(0);
      expect(run.raw_key).toMatch(/^raw\/stub\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.json\.gz$/);
      const blob = await store.get(run.raw_key);
      const doc = JSON.parse(gunzipSync(blob ?? new Uint8Array()).toString("utf8"));
      expect(doc.version).toBe(1);
      expect(doc.responses[0].url).toMatch(/^https:\/\/stub\.invalid\//);
    }

    const [state] =
      await owner`SELECT consecutive_failures, last_ok_at FROM prices.source_state WHERE source = 'stub'`;
    expect(state?.consecutive_failures).toBe(0);
    expect(state?.last_ok_at).toBeInstanceOf(Date);
  });
});
