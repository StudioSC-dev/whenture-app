import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkColdStart,
  checkHandler,
  checkIdleMemory,
  checkQuery,
  countSeqScans,
  DEFAULT_LIMITS,
  type Fetcher,
  LIMIT_ENV,
  median,
  parseServerTiming,
  percentile,
  type RouteRun,
  readLimits,
  rssMbFromStatus,
  runRoute,
  SEQ_SCAN_RELATION,
} from "../scripts/budget-checks.ts";
import { apiDir, repoRoot } from "./helpers.ts";

/*
 * Unit scenarios for the budget run (API brief section 7, STU-702). No database, no process:
 * the checks get fixed numbers, EXPLAIN fixtures and a fake fetch.
 */

/** An `EXPLAIN (ANALYZE, FORMAT JSON)` result with the given execution time and plan. */
function explain(executionMs: number, plan: Record<string, unknown>): unknown {
  return [{ Plan: plan, "Planning Time": 0.1, "Execution Time": executionMs }];
}

const indexOnlyPlan = {
  "Node Type": "Sort",
  Plans: [
    {
      "Node Type": "Nested Loop",
      "Parent Relationship": "Outer",
      Plans: [
        {
          "Node Type": "Limit",
          "Subplan Name": "CTE route",
          Plans: [{ "Node Type": "Seq Scan", "Relation Name": "watch_route" }],
        },
        {
          "Node Type": "Index Scan",
          "Relation Name": "flight_price_latest",
          "Index Name": "flight_price_latest_route_id_cabin_filter_depart_date_pk",
        },
      ],
    },
  ],
};

/** The same plan with the index scan swapped for a seq scan three levels down. */
const seqScanPlan = {
  "Node Type": "Sort",
  Plans: [
    {
      "Node Type": "Nested Loop",
      Plans: [
        { "Node Type": "CTE Scan", Plans: [] },
        {
          "Node Type": "Materialize",
          Plans: [{ "Node Type": "Seq Scan", "Relation Name": "flight_price_latest" }],
        },
      ],
    },
  ],
};

const YEAR_BODY = {
  from: "2027-01",
  months: [
    "2027-01",
    "2027-02",
    "2027-03",
    "2027-04",
    "2027-05",
    "2027-06",
    "2027-07",
    "2027-08",
    "2027-09",
    "2027-10",
    "2027-11",
    "2027-12",
  ],
  destinations: [
    {
      id: "00000000-0000-7000-b000-000000000001",
      name: "Perf Destination 01",
      country: "ZZ",
      isLocal: false,
      months: [{ month: "2027-01", score: "good", earlyEstimate: false, reasons: [] }],
    },
  ],
};

function yearBody(score: string | null) {
  const [destination] = YEAR_BODY.destinations;
  if (!destination) throw new Error("fixture");
  return JSON.stringify({
    ...YEAR_BODY,
    destinations: [{ ...destination, months: [{ ...destination.months[0], score }] }],
  });
}

const quote = {
  priceMinor: 2_300_000,
  currency: "PHP",
  nights: 10,
  observedAt: "2026-11-01T06:00:00.000Z",
};

function monthBody(priced: boolean) {
  return JSON.stringify({
    destinationId: "00000000-0000-7000-b000-000000000001",
    origin: "MNL",
    month: "2027-02",
    cabin: "economy",
    days: [
      { date: "2027-02-01", preferred: null, cheapest: priced ? quote : null },
      { date: "2027-02-02", preferred: null, cheapest: null },
    ],
  });
}

function routeRun(overrides: Partial<RouteRun> = {}): RouteRun {
  return {
    firstStatus: 200,
    firstBody: yearBody("good"),
    statuses: Array.from({ length: 100 }, () => 200),
    serverMs: Array.from({ length: 100 }, (_, i) => 1 + i / 100),
    clientMs: Array.from({ length: 100 }, (_, i) => 2 + i / 100),
    ...overrides,
  };
}

describe("budget checks", () => {
  it("budget-verdicts", () => {
    // Month view query: median under and over, and its plan check.
    const month = (ms: number) =>
      checkQuery({
        budget: "month view query",
        explains: [1, 2, 3, 4, 5].map(() => explain(ms, indexOnlyPlan)),
        limitMs: DEFAULT_LIMITS.monthQueryMs,
        noSeqScanOn: SEQ_SCAN_RELATION,
      });
    expect(month(0.5).ok).toBe(true);
    expect(month(6).ok).toBe(false);
    expect(month(5).ok).toBe(false); // "under", so the limit itself fails

    // Year view query.
    const year = (ms: number) =>
      checkQuery({
        budget: "year view query",
        explains: [explain(ms, indexOnlyPlan)],
        limitMs: DEFAULT_LIMITS.yearQueryMs,
      });
    expect(year(2).ok).toBe(true);
    expect(year(7.5).ok).toBe(false);

    // Handler time, each route with its own limit: p95 under and over.
    const p95Of = (ms: number) => Array.from({ length: 100 }, (_, i) => (i < 90 ? 2 : ms)); // p95 is `ms`
    const yearRun = (ms: number) => routeRun({ serverMs: p95Of(ms) });
    const monthRun = (ms: number) => routeRun({ firstBody: monthBody(true), serverMs: p95Of(ms) });
    const yearLimit = DEFAULT_LIMITS.yearHandlerP95Ms;
    const monthLimit = DEFAULT_LIMITS.monthHandlerP95Ms;
    expect(yearLimit).toBe(25);
    expect(monthLimit).toBe(10);
    expect(checkHandler({ route: "year", run: yearRun(19), limitMs: yearLimit }).ok).toBe(true);
    expect(checkHandler({ route: "year", run: yearRun(26), limitMs: yearLimit }).ok).toBe(false);
    expect(checkHandler({ route: "month", run: monthRun(9), limitMs: monthLimit }).ok).toBe(true);
    expect(checkHandler({ route: "month", run: monthRun(12), limitMs: monthLimit }).ok).toBe(false);

    // Idle memory.
    expect(DEFAULT_LIMITS.idleRssMb).toBe(128);
    expect(checkIdleMemory({ rssMb: 101.9, limitMb: 128 }).ok).toBe(true);
    expect(checkIdleMemory({ rssMb: 130.5, limitMb: 128 }).ok).toBe(false);
    expect(rssMbFromStatus("Name:\tnode\nVmRSS:\t   81920 kB\nVmData:\t 1 kB\n")).toBe(80);

    // Cold start: best of the runs.
    expect(checkColdStart({ runsMs: [420, 180, 350], limitMs: 300 }).ok).toBe(true);
    expect(checkColdStart({ runsMs: [420, 310, 350], limitMs: 300 }).ok).toBe(false);
    expect(checkColdStart({ runsMs: [], limitMs: 300 }).ok).toBe(false);

    // Every line names the verdict, the measured value and the limit.
    expect(month(0.5).line).toMatch(/^PASS month view query: 0\.50 ms .*limit under 5\.00 ms/);
    expect(checkIdleMemory({ rssMb: 130.5, limitMb: 128 }).line).toBe(
      "FAIL idle memory: RSS 130.5 MB 2 s after the first request (limit under 128 MB)",
    );

    // A lowered limit comes only from the budget variables.
    expect(readLimits({})).toEqual(DEFAULT_LIMITS);
    expect(readLimits({ [LIMIT_ENV.monthQueryMs]: "0.01" }).monthQueryMs).toBe(0.01);
    const handlerOverride = readLimits({ BUDGET_YEAR_HANDLER_P95_MS: "1" });
    expect(handlerOverride.yearHandlerP95Ms).toBe(1);
    expect(handlerOverride.monthHandlerP95Ms).toBe(10);
    expect(Object.values(LIMIT_ENV).sort()).toEqual([
      "BUDGET_BOOKINGS_QUERY_MS",
      "BUDGET_COLD_START_MS",
      "BUDGET_COST_QUERY_MS",
      "BUDGET_IDLE_RSS_MB",
      "BUDGET_ITINERARY_QUERY_MS",
      "BUDGET_MONTH_HANDLER_P95_MS",
      "BUDGET_MONTH_QUERY_MS",
      "BUDGET_TRIP_HANDLER_P95_MS",
      "BUDGET_TRIP_LIST_HANDLER_P95_MS",
      "BUDGET_TRIP_LIST_QUERY_MS",
      "BUDGET_TRIP_WRITE_HANDLER_P95_MS",
      "BUDGET_YEAR_HANDLER_P95_MS",
      "BUDGET_YEAR_QUERY_MS",
    ]);
    expect(() => readLimits({ [LIMIT_ENV.coldStartMs]: "fast" })).toThrow(/BUDGET_COLD_START_MS/);
    expect(() => readLimits({ [LIMIT_ENV.idleRssMb]: "0" })).toThrow(/BUDGET_IDLE_RSS_MB/);
  });

  it("seq-scan-detected", () => {
    expect(countSeqScans(explain(0.1, seqScanPlan), SEQ_SCAN_RELATION)).toBe(1);
    expect(countSeqScans(explain(0.1, indexOnlyPlan), SEQ_SCAN_RELATION)).toBe(0);

    const check = (plan: Record<string, unknown>) =>
      checkQuery({
        budget: "month view query",
        explains: [explain(0.1, indexOnlyPlan), explain(0.1, plan)],
        limitMs: 5,
        noSeqScanOn: SEQ_SCAN_RELATION,
      });
    const failing = check(seqScanPlan);
    expect(failing.ok).toBe(false);
    expect(failing.line).toContain("sequential scan of flight_price_latest");
    // A seq scan of the small route table is fine; only flight_price_latest counts.
    expect(check(indexOnlyPlan).ok).toBe(true);
  });

  it("handler-run-validity", () => {
    const check = (route: "year" | "month", run: RouteRun) =>
      checkHandler({ route, run, limitMs: 10 });

    const statuses = Array.from({ length: 100 }, (_, i) => (i === 57 ? 500 : 200));
    const non200 = check("year", routeRun({ statuses }));
    expect(non200.ok).toBe(false);
    expect(non200.line).toContain("1 of 100 measured responses were not 200");

    const unscored = check("year", routeRun({ firstBody: yearBody(null) }));
    expect(unscored.ok).toBe(false);
    expect(unscored.line).toContain("no scored month");

    const unpriced = check("month", routeRun({ firstBody: monthBody(false) }));
    expect(unpriced.ok).toBe(false);
    expect(unpriced.line).toContain("no priced day");

    const invalid = check("month", routeRun({ firstBody: JSON.stringify({ days: "none" }) }));
    expect(invalid.ok).toBe(false);
    expect(invalid.line).toContain("does not parse with MonthResponse");
    const invalidYear = check("year", routeRun({ firstBody: monthBody(true) }));
    expect(invalidYear.ok).toBe(false);
    expect(invalidYear.line).toContain("does not parse with YearResponse");

    const untimed = check(
      "month",
      routeRun({ firstBody: monthBody(true), serverMs: [1, Number.NaN] }),
    );
    expect(untimed.ok).toBe(false);

    expect(check("year", routeRun()).ok).toBe(true);
    expect(check("month", routeRun({ firstBody: monthBody(true) })).ok).toBe(true);
  });

  it("percentile-and-median", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => 100 - i); // 100..1, unsorted
    expect(percentile(hundred, 95)).toBe(95);
    expect(percentile(hundred, 50)).toBe(50);
    expect(percentile(hundred, 100)).toBe(100);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([0.42])).toBe(0.42);
    expect(() => median([])).toThrow();
    expect(() => percentile([1], 0)).toThrow();
  });

  it("handler-run-is-sequential", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const fake: Fetcher = async () => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const n = calls;
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "server-timing" ? `db;dur=99, app;dur=${n}.25` : null,
        },
        text: async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          inFlight--;
          return n === 1 ? "first" : "later";
        },
      };
    };
    const run = await runRoute({
      fetch: fake,
      url: "http://x/",
      headers: {},
      warmup: 3,
      measured: 5,
    });
    expect(calls).toBe(8);
    expect(maxInFlight).toBe(1);
    expect(run.firstBody).toBe("first");
    expect(run.statuses).toEqual([200, 200, 200, 200, 200]);
    // Warm-up requests 1 to 3 are not measured; the value comes from app;dur, not db;dur.
    expect(run.serverMs).toEqual([4.25, 5.25, 6.25, 7.25, 8.25]);
    expect(run.clientMs).toHaveLength(5);

    expect(parseServerTiming("app;dur=3.40")).toBe(3.4);
    expect(parseServerTiming(null)).toBeNaN();
    expect(parseServerTiming("db;dur=2")).toBeNaN();
  });

  it("budgets-separate-from-test", () => {
    const turbo = JSON.parse(readFileSync(join(repoRoot, "turbo.json"), "utf8")) as {
      tasks: Record<string, { dependsOn?: string[] }>;
    };
    expect(turbo.tasks.budgets).toBeDefined();
    expect(turbo.tasks.test?.dependsOn ?? []).not.toContain("budgets");

    const pkg = JSON.parse(readFileSync(join(apiDir, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.budgets).toContain("scripts/budgets.ts");
    expect(pkg.scripts.test).not.toContain("budgets");
    expect(pkg.scripts.check).not.toContain("budgets");

    const root = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(root.scripts.test).not.toContain("budgets");
  });

  it("code-stack-names-server-timing", () => {
    const doc = readFileSync(join(repoRoot, "docs", "whenture-code-stack.md"), "utf8");
    const section = (n: number) => {
      const start = doc.indexOf(`\n## ${n}. `);
      expect(start).toBeGreaterThan(-1);
      const end = doc.indexOf("\n## ", start + 1);
      return doc.slice(start, end === -1 ? undefined : end);
    };
    for (const n of [5, 14]) {
      const text = section(n);
      expect(text, `section ${n}`).toContain("Server-Timing");
      expect(text, `section ${n}`).toMatch(/sequential/i);
      expect(text, `section ${n}`).not.toMatch(/autocannon/i);
    }
  });
});
