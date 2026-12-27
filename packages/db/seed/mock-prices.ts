import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { mockSeedRefusal, ownerDatabaseUrl } from "../scripts/env.ts";
import type { Db } from "../src/client.ts";
import { createDb } from "../src/client.ts";
import {
  destination,
  flightPriceLatest,
  flightPriceObs,
  scrapeJob,
  scrapeRun,
  watchRoute,
  windowScore,
} from "../src/schema.ts";

/*
 * Dev seed: made-up flight prices for the watchlist routes, so the app can be built and tried
 * against a full year before real history exists. Nothing here is real data.
 *
 * Marks (no schema change):
 *   scrape_job.source = 'mock'        scrape_run.parser_version = 'mock/1'
 *   flight_price_obs.source = 'mock'
 * flight_price_latest has no provenance column. A latest row is mock when its key (route, cabin,
 * filter, departure date) has a mock observation at the same observed_at and no non-mock
 * observation. Every latest row this seed writes has exactly that, and a scraped row never does.
 *
 * Real data wins: a key that already has a latest row after the old mock rows are cleared is left
 * alone, and no non-mock row is ever updated or deleted. Running it again replaces the mock rows
 * (same counts), so it is idempotent.
 *
 * The price shape is made up: a base price per destination in PHP, a seasonal swing (dearest in
 * mid-December, cheapest in mid-June, plus or minus 20%), a weekend bump (Friday, Saturday and
 * Sunday departures cost 8% more) and noise (plus or minus 6%, from a hash of destination and
 * date, so a price never changes between runs). Round trip, economy, cheapest filter, PHP.
 */

export const MOCK_SOURCE = "mock";
export const MOCK_PARSER_VERSION = "mock/1";
export const MOCK_CURRENCY = "PHP";
/** The reason text on every placeholder year score; the seed overwrites a score only while it holds this. */
export const MOCK_SCORE_TEXT = "Mock score from made-up prices, not real history";

const CABIN = "economy" as const;
const FILTER = "cheapest" as const;
const SEASON_AMPLITUDE = 0.2;
const SEASON_PEAK_DAY_OF_YEAR = 349; // mid-December
const WEEKEND_BUMP = 1.08;
const NOISE_AMPLITUDE = 0.06;
const GOOD_AT = 1.05;
const AVOID_AT = 0.95;
const CHUNK = 500;

/** Made-up base round-trip prices in whole pesos, by destination name. */
const BASE_PESOS: Readonly<Record<string, number>> = {
  Tokyo: 24_000,
  "Hong Kong": 9_500,
  Melbourne: 38_000,
  Coron: 4_800,
  Siargao: 5_600,
};
const DEFAULT_BASE_PESOS = 15_000;

const DAY_MS = 86_400_000;

function parseDate(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}
function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function addDays(iso: string, days: number): string {
  return isoDate(new Date(parseDate(iso).getTime() + days * DAY_MS));
}
function addMonths(iso: string, months: number): string {
  const d = parseDate(iso);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return isoDate(target);
}
function dayOfYear(iso: string): number {
  const d = parseDate(iso);
  return Math.round((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY_MS) + 1;
}

const manilaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Manila",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today in Asia/Manila as `YYYY-MM-DD`, the zone the scraper schedules in. */
export function manilaToday(at: Date = new Date()): string {
  return manilaDate.format(at);
}

/** A number in [-1, 1) that depends only on the text, so prices are the same on every run. */
function noise(text: string): number {
  const n = createHash("sha1").update(text).digest().readUInt32BE(0);
  return (n / 2 ** 32) * 2 - 1;
}

/** The made-up round-trip price in PHP minor units (whole pesos times 100) for a departure date. */
export function mockPriceMinor(destinationName: string, departDate: string): number {
  const base = BASE_PESOS[destinationName] ?? DEFAULT_BASE_PESOS;
  const phase = (2 * Math.PI * (dayOfYear(departDate) - SEASON_PEAK_DAY_OF_YEAR)) / 365.25;
  const season = 1 + SEASON_AMPLITUDE * Math.cos(phase);
  const weekday = parseDate(departDate).getUTCDay();
  const weekend = weekday === 0 || weekday === 5 || weekday === 6 ? WEEKEND_BUMP : 1;
  const jitter = 1 + NOISE_AMPLITUDE * noise(`${destinationName}|${departDate}`);
  return Math.round(base * season * weekend * jitter) * 100;
}

/** `YYYY-MM-01` for the first of the month `offset` months after the month of `iso`. */
function monthStart(iso: string, offset: number): string {
  return addMonths(`${iso.slice(0, 7)}-01`, offset);
}

function mockMonthMean(destinationName: string, month: string): number {
  const days = Math.round(
    (parseDate(addMonths(month, 1)).getTime() - parseDate(month).getTime()) / DAY_MS,
  );
  let sum = 0;
  for (let i = 0; i < days; i++) sum += mockPriceMinor(destinationName, addDays(month, i));
  return sum / days;
}

export type MockScore = {
  month: string;
  flightIndex: number;
  score: "good" | "ok" | "avoid";
};

/**
 * Pure: 12 placeholder scores from the first day of `today`'s month. The flight index is the
 * year's mean mock price over the month's mean (above 1 means cheaper than the year), and the
 * score follows it: cheaper month, higher score.
 */
export function mockScores(destinationName: string, today: string): MockScore[] {
  const months = Array.from({ length: 12 }, (_, i) => monthStart(today, i));
  const means = months.map((m) => mockMonthMean(destinationName, m));
  const yearMean = means.reduce((a, b) => a + b, 0) / means.length;
  return months.map((month, i) => {
    const index = Math.round((yearMean / (means[i] ?? yearMean)) * 100) / 100;
    return {
      month,
      flightIndex: index,
      score: index >= GOOD_AT ? "good" : index <= AVOID_AT ? "avoid" : "ok",
    };
  });
}

export type MockSeedResult = {
  jobs: number;
  runs: number;
  observations: number;
  latest: number;
  skippedReal: number;
  scores: number;
};

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Removes every row this seed wrote earlier; nothing that is not identifiable as mock. */
async function clearMock(tx: Tx): Promise<void> {
  await tx.execute(sql`
    DELETE FROM prices.flight_price_latest l
     WHERE EXISTS (SELECT 1 FROM prices.flight_price_obs o
                    WHERE o.route_id = l.route_id AND o.cabin = l.cabin AND o.filter = l.filter
                      AND o.depart_date = l.depart_date AND o.observed_at = l.observed_at
                      AND o.source = ${MOCK_SOURCE})
       AND NOT EXISTS (SELECT 1 FROM prices.flight_price_obs o
                        WHERE o.route_id = l.route_id AND o.cabin = l.cabin
                          AND o.filter = l.filter AND o.depart_date = l.depart_date
                          AND o.source <> ${MOCK_SOURCE})`);
  await tx.delete(flightPriceObs).where(eq(flightPriceObs.source, MOCK_SOURCE));
  // scrape_run rows go with their job (ON DELETE CASCADE)
  await tx.delete(scrapeJob).where(eq(scrapeJob.source, MOCK_SOURCE));
}

/**
 * Writes the mock rows in one transaction. `today` (YYYY-MM-DD, default today in Manila) and
 * `now` only exist so a test can pin them.
 */
export async function seedMockPrices(
  db: Db,
  options: { today?: string; now?: Date } = {},
): Promise<MockSeedResult> {
  const today = options.today ?? manilaToday();
  const now = options.now ?? new Date();
  const end = addMonths(today, 12);

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('whenture.seed.mock'))`);
    await clearMock(tx);

    const routes = await tx
      .select({
        id: watchRoute.id,
        origin: watchRoute.origin,
        airports: watchRoute.airports,
        cabins: watchRoute.cabins,
        filters: watchRoute.filters,
        nights: watchRoute.nights,
        destinationId: watchRoute.destinationId,
        destinationName: destination.name,
      })
      .from(watchRoute)
      .innerJoin(destination, eq(destination.id, watchRoute.destinationId))
      .where(eq(watchRoute.active, true))
      .orderBy(destination.name, watchRoute.id);

    const result: MockSeedResult = {
      jobs: 0,
      runs: 0,
      observations: 0,
      latest: 0,
      skippedReal: 0,
      scores: 0,
    };

    for (const route of routes) {
      if (!route.cabins.includes(CABIN) || !route.filters.includes(FILTER)) continue;
      const dest = route.airports.join(",");

      const taken = new Set(
        (
          await tx
            .select({ departDate: flightPriceLatest.departDate })
            .from(flightPriceLatest)
            .where(
              and(
                eq(flightPriceLatest.routeId, route.id),
                eq(flightPriceLatest.cabin, CABIN),
                eq(flightPriceLatest.filter, FILTER),
              ),
            )
        ).map((r) => r.departDate),
      );

      const dates: string[] = [];
      for (let d = today; d < end; d = addDays(d, 1)) {
        if (taken.has(d)) result.skippedReal++;
        else dates.push(d);
      }
      if (dates.length === 0) continue;

      const [job] = await tx
        .insert(scrapeJob)
        .values({
          source: MOCK_SOURCE,
          kind: "month_calendar",
          params: {
            v: 1,
            routeId: route.id,
            origin: route.origin,
            dest,
            cabin: CABIN,
            filter: FILTER,
            nights: route.nights,
            windowStart: today,
            windowEnd: end,
          },
          scheduledFor: now,
          dedupeKey: `${MOCK_SOURCE}:month_calendar:${route.id}`,
          status: "done",
          attempts: 1,
        })
        .returning({ id: scrapeJob.id });
      if (!job) throw new Error(`could not create the mock job for route ${route.id}`);
      result.jobs++;

      const [run] = await tx
        .insert(scrapeRun)
        .values({
          jobId: job.id,
          startedAt: now,
          finishedAt: now,
          outcome: "ok",
          parserVersion: MOCK_PARSER_VERSION,
          rowsWritten: dates.length,
        })
        .returning({ id: scrapeRun.id });
      if (!run) throw new Error(`could not create the mock run for route ${route.id}`);
      result.runs++;

      const quotes = dates.map((departDate) => ({
        departDate,
        returnDate: addDays(departDate, route.nights),
        priceMinor: mockPriceMinor(route.destinationName, departDate),
      }));

      for (let i = 0; i < quotes.length; i += CHUNK) {
        const part = quotes.slice(i, i + CHUNK);
        await tx.insert(flightPriceObs).values(
          part.map((q) => ({
            observedAt: now,
            source: MOCK_SOURCE,
            routeId: route.id,
            origin: route.origin,
            dest,
            departDate: q.departDate,
            returnDate: q.returnDate,
            nights: route.nights,
            cabin: CABIN,
            filter: FILTER,
            priceMinor: q.priceMinor,
            currency: MOCK_CURRENCY,
            runId: run.id,
          })),
        );
        await tx.insert(flightPriceLatest).values(
          part.map((q) => ({
            routeId: route.id,
            cabin: CABIN,
            filter: FILTER,
            departDate: q.departDate,
            nights: route.nights,
            priceMinor: q.priceMinor,
            currency: MOCK_CURRENCY,
            observedAt: now,
            obsCount: 1,
            minSeenMinor: q.priceMinor,
          })),
        );
      }
      result.observations += quotes.length;
      result.latest += quotes.length;
    }

    // Placeholder year scores, one row per destination with a route and month. An existing score
    // is replaced only while it is itself a mock one (history_days 0 and the mock reason).
    const destinations = new Map(routes.map((r) => [r.destinationId, r.destinationName]));
    const mockReasons = [{ text: MOCK_SCORE_TEXT, kind: "price" }];
    for (const [destinationId, name] of destinations) {
      const rows = mockScores(name, today).map((s) => ({
        destinationId,
        month: s.month,
        flightIndex: s.flightIndex,
        score: s.score,
        reasons: mockReasons,
        reasonsVersion: 1,
        historyDays: 0,
      }));
      const written = await tx
        .insert(windowScore)
        .values(rows)
        .onConflictDoUpdate({
          target: [windowScore.destinationId, windowScore.month],
          set: {
            flightIndex: sql`excluded.flight_index`,
            score: sql`excluded.score`,
            reasons: sql`excluded.reasons`,
            reasonsVersion: sql`excluded.reasons_version`,
            historyDays: sql`excluded.history_days`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`${windowScore.historyDays} = 0 AND ${windowScore.reasons} @> ${JSON.stringify(mockReasons)}::jsonb`,
        })
        .returning({ month: windowScore.month });
      result.scores += written.length;
    }
    return result;
  });
}

if (import.meta.main) {
  const url = ownerDatabaseUrl();
  const refusal = mockSeedRefusal(url, process.env);
  if (refusal) {
    console.error(`db:seed-mock: ${refusal}`);
    process.exit(1);
  }
  const db = createDb(url, { max: 1, role: "owner" });
  try {
    const r = await seedMockPrices(db);
    console.log(
      `mock prices: ${r.jobs} jobs, ${r.runs} runs, ${r.observations} observations, ${r.latest} latest, ${r.scores} scores; left ${r.skippedReal} real dates alone`,
    );
  } finally {
    await db.$client.end();
  }
}
