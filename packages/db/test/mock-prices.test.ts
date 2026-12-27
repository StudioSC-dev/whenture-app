import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { mockSeedRefusal } from "../scripts/env.ts";
import {
  MOCK_PARSER_VERSION,
  MOCK_SCORE_TEXT,
  manilaToday,
  mockPriceMinor,
  mockScores,
  seedMockPrices,
} from "../seed/mock-prices.ts";
import { seedWatchlist } from "../seed/watchlist.ts";
import { createDb } from "../src/client.ts";
import { connect } from "./helpers.ts";

const run = promisify(execFile);
const owner = connect("ownerUrl");
const db = createDb(inject("db").ownerUrl, { max: 2, role: "owner" });
const packageRoot = new URL("../", import.meta.url);

const today = manilaToday();
const addDays = (iso: string, n: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const monthOfToday = `${today.slice(0, 7)}-01`;

let realDate: string;
let tokyoRouteId: string;
let siargaoId: string;
const REAL_PRICE = 1_234_500;

async function counts() {
  const [row] = await owner`
    SELECT (SELECT count(*)::int FROM prices.scrape_job) AS jobs,
           (SELECT count(*)::int FROM prices.scrape_run) AS runs,
           (SELECT count(*)::int FROM prices.flight_price_obs) AS obs,
           (SELECT count(*)::int FROM prices.flight_price_latest) AS latest,
           (SELECT count(*)::int FROM prices.window_score) AS scores`;
  return row;
}

beforeAll(async () => {
  await owner`DELETE FROM prices.flight_price_latest`;
  await owner`DELETE FROM prices.flight_price_obs`;
  await owner`DELETE FROM prices.scrape_job`;
  await owner`DELETE FROM prices.route_month_stats`;
  await owner`DELETE FROM prices.window_score`;
  await owner`DELETE FROM prices.watch_hotel_area`;
  await owner`DELETE FROM prices.watch_route`;
  await owner`DELETE FROM prices.destination`;
  await seedWatchlist(db);

  const [tokyo] = await owner`
    SELECT r.id FROM prices.watch_route r JOIN prices.destination d ON d.id = r.destination_id
     WHERE d.name = 'Tokyo'`;
  tokyoRouteId = String(tokyo?.id);
  const [siargao] = await owner`SELECT id FROM prices.destination WHERE name = 'Siargao'`;
  siargaoId = String(siargao?.id);

  // A scraped-looking row for a date the seed would otherwise fill
  realDate = addDays(today, 3);
  const [job] = await owner`
    INSERT INTO prices.scrape_job (source, kind, params, scheduled_for, dedupe_key, status)
    VALUES ('google_flights', 'month_calendar', '{"v":1}'::jsonb, now(), 'real-test-job', 'done')
    RETURNING id`;
  const [scrape] = await owner`
    INSERT INTO prices.scrape_run (job_id, started_at, outcome, parser_version, rows_written)
    VALUES (${String(job?.id)}, now(), 'ok', 'gf/3', 1) RETURNING id`;
  await owner`
    INSERT INTO prices.flight_price_obs
      (observed_at, source, route_id, origin, dest, depart_date, return_date, nights, cabin, filter,
       price_minor, currency, run_id)
    VALUES (now(), 'google_flights', ${tokyoRouteId}, 'MNL', 'HND,NRT', ${realDate}, ${addDays(realDate, 10)},
            10, 'economy', 'cheapest', ${REAL_PRICE}, 'PHP', ${String(scrape?.id)})`;
  await owner`
    INSERT INTO prices.flight_price_latest
      (route_id, cabin, filter, depart_date, nights, price_minor, currency, observed_at, obs_count,
       min_seen_minor)
    VALUES (${tokyoRouteId}, 'economy', 'cheapest', ${realDate}, 10, ${REAL_PRICE}, 'PHP', now(), 1, ${REAL_PRICE})`;

  // A real year score that the seed must leave alone
  await owner`
    INSERT INTO prices.window_score (destination_id, month, score, reasons, history_days)
    VALUES (${siargaoId}, ${monthOfToday}, 'good', '[{"text":"Real reason","kind":"price"}]'::jsonb, 90)`;
});

afterAll(async () => {
  await db.$client.end();
});

describe("db:seed-mock guard", () => {
  const local = "postgres://whenture_owner:dev@localhost:5432/whenture";

  it("allows a localhost database when WHENTURE_ENV is dev", () => {
    expect(mockSeedRefusal(local, { WHENTURE_ENV: "dev" })).toBeNull();
  });

  it("refuses without WHENTURE_ENV=dev, and any host that is not this machine", () => {
    expect(mockSeedRefusal(local, {})).toMatch(/WHENTURE_ENV/);
    expect(mockSeedRefusal(local, { WHENTURE_ENV: "production" })).toMatch(/WHENTURE_ENV/);
    expect(
      mockSeedRefusal("postgres://u:p@db.example.com:5432/whenture", { WHENTURE_ENV: "dev" }),
    ).toMatch(/db\.example\.com/);
  });

  async function script(env: Record<string, string>) {
    try {
      await run(process.execPath, ["seed/mock-prices.ts"], {
        cwd: packageRoot,
        env: { PATH: process.env.PATH ?? "", ...env },
      });
      return { code: 0, stderr: "" };
    } catch (error) {
      const e = error as { code?: number; stderr?: string };
      return { code: e.code ?? 1, stderr: e.stderr ?? "" };
    }
  }

  it("the script exits non-zero and writes nothing on either refusal", async () => {
    const before = await counts();
    const noEnv = await script({ OWNER_DATABASE_URL: inject("db").ownerUrl });
    expect(noEnv.code).not.toBe(0);
    expect(noEnv.stderr).toMatch(/WHENTURE_ENV/);
    const remote = await script({
      WHENTURE_ENV: "dev",
      OWNER_DATABASE_URL: "postgres://u:p@db.example.com:5432/whenture",
    });
    expect(remote.code).not.toBe(0);
    expect(remote.stderr).toMatch(/db\.example\.com/);
    expect(await counts()).toEqual(before);
  });
});

describe("db:seed-mock", () => {
  let first: Awaited<ReturnType<typeof seedMockPrices>>;
  let afterFirst: Awaited<ReturnType<typeof counts>>;

  beforeAll(async () => {
    first = await seedMockPrices(db, { today });
    afterFirst = await counts();
  });

  it("fills every watchlist route for today to 12 months ahead, leaving the real date alone", async () => {
    const end = new Date(`${today}T00:00:00Z`);
    end.setUTCMonth(end.getUTCMonth() + 12);
    const days = Math.round((end.getTime() - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
    expect(first.jobs).toBe(5);
    expect(first.runs).toBe(5);
    expect(first.observations).toBe(5 * days - 1);
    expect(first.latest).toBe(5 * days - 1);
    expect(first.skippedReal).toBe(1);

    const rows = await owner`
      SELECT d.name, count(*)::int AS n, min(l.depart_date)::text AS first,
             max(l.depart_date)::text AS last
        FROM prices.flight_price_latest l
        JOIN prices.watch_route r ON r.id = l.route_id
        JOIN prices.destination d ON d.id = r.destination_id
       GROUP BY d.name ORDER BY d.name`;
    expect(rows.map((r) => r.name)).toEqual([
      "Coron",
      "Hong Kong",
      "Melbourne",
      "Siargao",
      "Tokyo",
    ]);
    for (const r of rows) {
      expect(r.first).toBe(today);
      expect(r.last).toBe(addDays(String(end.toISOString().slice(0, 10)), -1));
      expect(r.n).toBe(days); // Tokyo includes the real row
    }
  });

  it("writes the scraper's columns: economy, cheapest, the route's nights, PHP minor units", async () => {
    const [row] = await owner`
      SELECT o.source, o.origin, o.dest, o.cabin::text AS cabin, o.filter::text AS filter,
             o.nights, o.currency, o.price_minor::text AS price, o.return_date - o.depart_date AS stay,
             l.price_minor::text AS latest_price, l.min_seen_minor::text AS min_seen, l.obs_count
        FROM prices.flight_price_obs o
        JOIN prices.flight_price_latest l ON (l.route_id, l.cabin, l.filter, l.depart_date)
                                           = (o.route_id, o.cabin, o.filter, o.depart_date)
        JOIN prices.watch_route r ON r.id = o.route_id
        JOIN prices.destination d ON d.id = r.destination_id
       WHERE d.name = 'Tokyo' AND o.source = 'mock' AND o.depart_date = ${addDays(today, 5)}`;
    expect(row).toMatchObject({
      source: "mock",
      origin: "MNL",
      dest: "HND,NRT",
      cabin: "economy",
      filter: "cheapest",
      nights: 10,
      currency: "PHP",
      stay: 10,
      obs_count: 1,
    });
    expect(row?.price).toBe(String(mockPriceMinor("Tokyo", addDays(today, 5))));
    expect(row?.latest_price).toBe(row?.price);
    expect(row?.min_seen).toBe(row?.price);
  });

  it("never touches the real row or its observation", async () => {
    const [latest] = await owner`
      SELECT price_minor::text AS price, obs_count FROM prices.flight_price_latest
       WHERE route_id = ${tokyoRouteId} AND depart_date = ${realDate}`;
    expect(latest).toEqual({ price: String(REAL_PRICE), obs_count: 1 });
    const real = await owner`
      SELECT 1 FROM prices.flight_price_obs WHERE source <> 'mock' AND depart_date = ${realDate}`;
    expect(real).toHaveLength(1);
    const mockOnRealDate = await owner`
      SELECT 1 FROM prices.flight_price_obs WHERE source = 'mock' AND depart_date = ${realDate}
         AND route_id = ${tokyoRouteId}`;
    expect(mockOnRealDate).toHaveLength(0);
  });

  it("marks mock rows: job source, run parser version, observation source", async () => {
    const jobs = await owner`SELECT source FROM prices.scrape_job WHERE source = 'mock'`;
    expect(jobs).toHaveLength(5);
    const runs = await owner`
      SELECT r.parser_version, r.outcome::text AS outcome, r.rows_written
        FROM prices.scrape_run r JOIN prices.scrape_job j ON j.id = r.job_id
       WHERE j.source = 'mock'`;
    expect(runs).toHaveLength(5);
    for (const r of runs) {
      expect(r.parser_version).toBe(MOCK_PARSER_VERSION);
      expect(r.outcome).toBe("ok");
    }
    const [real] = await owner`
      SELECT (SELECT count(*)::int FROM prices.scrape_job WHERE source <> 'mock') AS jobs,
             (SELECT count(*)::int FROM prices.scrape_run WHERE parser_version <> 'mock/1') AS runs`;
    expect(real).toEqual({ jobs: 1, runs: 1 });
  });

  it("identifies every written latest row as mock, and no scraped row", async () => {
    const [mock] = await owner`
      SELECT count(*)::int AS n FROM prices.flight_price_latest l
       WHERE EXISTS (SELECT 1 FROM prices.flight_price_obs o
                      WHERE (o.route_id, o.cabin, o.filter, o.depart_date, o.observed_at)
                          = (l.route_id, l.cabin, l.filter, l.depart_date, l.observed_at)
                        AND o.source = 'mock')
         AND NOT EXISTS (SELECT 1 FROM prices.flight_price_obs o
                          WHERE (o.route_id, o.cabin, o.filter, o.depart_date)
                              = (l.route_id, l.cabin, l.filter, l.depart_date)
                            AND o.source <> 'mock')`;
    expect(mock?.n).toBe(first.latest);
    expect(afterFirst?.latest).toBe(first.latest + 1);
    // the scraped row: not mock by the same rule
    const [real] = await owner`
      SELECT count(*)::int AS n FROM prices.flight_price_latest l
       WHERE l.route_id = ${tokyoRouteId} AND l.depart_date = ${realDate}
         AND EXISTS (SELECT 1 FROM prices.flight_price_obs o
                      WHERE (o.route_id, o.cabin, o.filter, o.depart_date)
                          = (l.route_id, l.cabin, l.filter, l.depart_date)
                        AND o.source = 'mock')`;
    expect(real?.n).toBe(0);
  });

  it("is idempotent: a second run leaves the same rows and the same prices", async () => {
    const before = await owner`
      SELECT route_id, depart_date::text AS d, price_minor::text AS p
        FROM prices.flight_price_latest ORDER BY route_id, depart_date`;
    const second = await seedMockPrices(db, { today });
    expect(second).toEqual(first);
    expect(await counts()).toEqual(afterFirst);
    const after = await owner`
      SELECT route_id, depart_date::text AS d, price_minor::text AS p
        FROM prices.flight_price_latest ORDER BY route_id, depart_date`;
    expect(after).toEqual(before);
  });

  it("has a plausible, deterministic shape in integer PHP minor units", () => {
    for (const name of ["Tokyo", "Hong Kong", "Melbourne", "Coron", "Siargao"]) {
      const p = mockPriceMinor(name, "2027-03-05");
      expect(Number.isSafeInteger(p)).toBe(true);
      expect(p % 100).toBe(0);
      expect(mockPriceMinor(name, "2027-03-05")).toBe(p);
    }
    const mean = (dates: string[]) =>
      dates.reduce((a, d) => a + mockPriceMinor("Tokyo", d), 0) / dates.length;
    const month = (m: string) =>
      Array.from({ length: 28 }, (_, i) => `${m}-${String(i + 1).padStart(2, "0")}`);
    expect(mean(month("2026-12"))).toBeGreaterThan(mean(month("2027-06")) * 1.2);
    // 2027-03-05 is a Friday; weekend departures are dearer than weekdays across a month
    const weekendMean = (m: string[]) => {
      const w = m.filter((d) => [0, 5, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()));
      return mean(w);
    };
    const weekdayMean = (m: string[]) => {
      const w = m.filter((d) => ![0, 5, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()));
      return mean(w);
    };
    expect(weekendMean(month("2027-03"))).toBeGreaterThan(weekdayMean(month("2027-03")));
  });

  it("writes 12 placeholder scores per destination, leaving a real score alone", async () => {
    expect(first.scores).toBe(5 * 12 - 1);
    const rows = await owner`
      SELECT d.name, to_char(w.month, 'YYYY-MM-DD') AS month, w.score::text AS score,
             w.history_days, w.reasons, w.flight_index
        FROM prices.window_score w JOIN prices.destination d ON d.id = w.destination_id
       WHERE w.history_days = 0 ORDER BY d.name, w.month`;
    expect(rows).toHaveLength(5 * 12 - 1);
    for (const r of rows) {
      expect(r.reasons).toEqual([{ text: MOCK_SCORE_TEXT, kind: "price" }]);
    }
    const [real] = await owner`
      SELECT score::text AS score, history_days, reasons FROM prices.window_score
       WHERE destination_id = ${siargaoId} AND month = ${monthOfToday}`;
    expect(real).toEqual({
      score: "good",
      history_days: 90,
      reasons: [{ text: "Real reason", kind: "price" }],
    });
    const tokyo = rows.filter((r) => r.name === "Tokyo");
    expect(tokyo.map((r) => r.month)).toEqual(mockScores("Tokyo", today).map((s) => s.month));
    // cheaper month, higher score
    const rank = { avoid: 0, ok: 1, good: 2 } as const;
    const byIndex = [...tokyo].sort((a, b) => Number(b.flight_index) - Number(a.flight_index));
    const ranks = byIndex.map((r) => rank[r.score as keyof typeof rank]);
    expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
    expect(new Set(tokyo.map((r) => r.score)).size).toBeGreaterThan(1);
  });

  const hasUv = existsSync(new URL("../../../apps/analytics/.venv", import.meta.url));
  it.skipIf(!hasUv)(
    "keeps the mock rows through the analytics nightly run",
    async () => {
      const before = await counts();
      await run("uv", ["run", "python", "-m", "whenture_analytics", "nightly"], {
        cwd: new URL("../../../apps/analytics/", import.meta.url),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          ANALYTICS_DATABASE_URL: inject("db").analyticsUrl,
        },
      });
      expect(await counts()).toEqual(before);
      const [stats] = await owner`SELECT count(*)::int AS n FROM prices.route_month_stats`;
      expect(stats?.n).toBeGreaterThan(0);
    },
    120_000,
  );
});
