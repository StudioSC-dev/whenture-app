import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tripBookings, tripCostByCategory, tripItinerary } from "@whenture/db";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, LIMIT_ENV, readLimits, summarize } from "../scripts/budget-checks.ts";
import { run as runBudgets } from "../scripts/budgets.ts";
import {
  measureBookingsBudget,
  measureTripBudgets,
  PERF_USER_ID,
  TRIP_BUDGETS,
  TRIP_ID,
} from "../scripts/trip-budgets.ts";
import { apiDir, repoRoot } from "./helpers.ts";
import {
  bitmapPlan,
  bookingsPlan,
  check,
  dialect,
  fakeDb,
  mixedPlan,
  nonLeadingPlan,
  scan,
  seqPlan,
  tripPlan,
} from "./trip-budgets-fixtures.ts";

/*
 * Scenarios for the two trip-screen budgets (STU-758). No database: the checks get EXPLAIN
 * fixtures, and the measuring function gets a fake `db.execute` that records what it was sent.
 */

describe("trip budgets", () => {
  it("trip budgets use the exported builders and honor independent limits", async () => {
    // The harness table holds the exported builders themselves.
    expect(TRIP_BUDGETS.map((b) => b.build)).toEqual([tripItinerary, tripCostByCategory]);
    expect(DEFAULT_LIMITS.itineraryQueryMs).toBe(5);
    expect(DEFAULT_LIMITS.costQueryMs).toBe(5);
    expect(LIMIT_ENV.itineraryQueryMs).toBe("BUDGET_ITINERARY_QUERY_MS");
    expect(LIMIT_ENV.costQueryMs).toBe("BUDGET_COST_QUERY_MS");

    // Each override moves only its own limit.
    const itineraryOnly = readLimits({ BUDGET_ITINERARY_QUERY_MS: "2" });
    expect([itineraryOnly.itineraryQueryMs, itineraryOnly.costQueryMs]).toEqual([2, 5]);
    const costOnly = readLimits({ BUDGET_COST_QUERY_MS: "3" });
    expect([costOnly.itineraryQueryMs, costOnly.costQueryMs]).toEqual([5, 3]);
    expect(() => readLimits({ BUDGET_COST_QUERY_MS: "0" })).toThrow(/BUDGET_COST_QUERY_MS/);

    // The EXPLAIN runs the exported builder's own SQL, for the same trip, for both queries.
    const { db, sent } = fakeDb({ stop: 1, cost_item: 1 });
    await measureTripBudgets(db, DEFAULT_LIMITS);
    const explains = sent.filter((s) => s.text.startsWith("EXPLAIN (ANALYZE, FORMAT JSON)"));
    expect(explains).toHaveLength(12); // 2 queries x (1 warm-up + 5 measured)
    for (const [i, builder] of [tripItinerary, tripCostByCategory].entries()) {
      const expected = builder(TRIP_ID).toSQL();
      const runs = explains.slice(i * 6, i * 6 + 6);
      for (const run of runs) {
        expect(run.text).toBe(`EXPLAIN (ANALYZE, FORMAT JSON) (${expected.sql})`);
        expect(run.params).toEqual(expected.params);
        expect(run.params).toContain(TRIP_ID);
      }
    }

    // With a passing plan: below the limit passes, equal and above fail, per query on its own.
    for (const table of ["stop", "cost_item"] as const) {
      const key = table === "stop" ? "itineraryQueryMs" : "costQueryMs";
      const limit = DEFAULT_LIMITS[key];
      expect(check(table, tripPlan(table), limit - 0.01, limit).ok).toBe(true);
      expect(check(table, tripPlan(table), limit, limit).ok).toBe(false);
      expect(check(table, tripPlan(table), limit + 1, limit).ok).toBe(false);
    }

    // The measuring function applies each query's own effective limit to its own median.
    const at = (stop: number, cost: number, limits = DEFAULT_LIMITS) =>
      measureTripBudgets(fakeDb({ stop, cost_item: cost }).db, limits);
    expect((await at(4.9, 4.9)).map((r) => r.ok)).toEqual([true, true]);
    expect((await at(5, 4.9)).map((r) => r.ok)).toEqual([false, true]);
    expect((await at(4.9, 5)).map((r) => r.ok)).toEqual([true, false]);
    const lowered = readLimits({ BUDGET_ITINERARY_QUERY_MS: "2" });
    expect((await at(3, 3, lowered)).map((r) => r.ok)).toEqual([false, true]);
    const loweredCost = readLimits({ BUDGET_COST_QUERY_MS: "2" });
    expect((await at(3, 3, loweredCost)).map((r) => r.ok)).toEqual([true, false]);
  });

  it("query budget fails without a trip index or on a sequential scan", () => {
    for (const table of ["stop", "cost_item"] as const) {
      expect(check(table, tripPlan(table)).ok, `${table} trip index`).toBe(true);
      expect(check(table, bitmapPlan(table)).ok, `${table} bitmap on trip index`).toBe(true);

      const seq = check(table, seqPlan(table));
      expect(seq.ok, `${table} seq scan`).toBe(false);
      expect(seq.line).toContain(`sequential scan of ${table}`);
      expect(seq.line).toContain("does not use an index");

      // A qualifying trip index scan next to a seq scan of the same table still fails.
      const mixed = check(table, mixedPlan(table));
      expect(mixed.ok, `${table} trip index plus seq scan`).toBe(false);
      expect(mixed.line).toContain(`sequential scan of ${table}`);

      // An index with trip_id only in a later column does not count.
      const later = check(table, nonLeadingPlan(table));
      expect(later.ok, `${table} non-leading index`).toBe(false);
      expect(later.line).toContain("starts with trip_id");

      // A fast query on a plan that fails the check is still a failure.
      expect(check(table, seqPlan(table), 0.001).ok).toBe(false);
    }
    // A seq scan of some other table is fine.
    expect(
      check("stop", { "Node Type": "Append", Plans: [tripPlan("stop"), scan("Seq Scan", "trip")] })
        .ok,
    ).toBe(true);
  });

  // Spawns real Node processes, so it gets its own timeout.
  it("trip budgets report both results and fail independently", async () => {
    const run = async (stop: number, cost: number) => {
      const results = await measureTripBudgets(
        fakeDb({ stop, cost_item: cost }).db,
        DEFAULT_LIMITS,
      );
      return summarize(results);
    };

    const pass = await run(1, 1);
    expect(pass.exitCode).toBe(0);
    expect(
      pass.lines.filter((l) => l.startsWith("PASS trip ") && l.includes(" query:")),
    ).toHaveLength(2);
    expect(pass.lines.at(-1)).toBe("budgets: all 2 passed");

    const onlyItinerary = await run(6, 1);
    expect(onlyItinerary.exitCode).toBe(1);
    expect(onlyItinerary.lines[0]).toMatch(/^FAIL trip itinerary query: /);
    expect(onlyItinerary.lines[1]).toMatch(/^PASS trip cost by category query: /);

    const onlyCost = await run(1, 6);
    expect(onlyCost.exitCode).toBe(1);
    expect(onlyCost.lines[0]).toMatch(/^PASS trip itinerary query: /);
    expect(onlyCost.lines[1]).toMatch(/^FAIL trip cost by category query: /);
    expect(onlyCost.lines.at(-1)).toBe("budgets: 1 of 2 failed");

    // Lines name the verdict, the measured median and the limit, like the existing budgets.
    expect(pass.lines[0]).toMatch(
      /^PASS trip itinerary query: 1\.00 ms median execution of 5 runs \(limit under 5\.00 ms\)/,
    );

    // `run`, the path CI takes, measures both trip budgets and reports every budget.
    const printed: string[] = [];
    const runWith = async (stop: number, cost: number) => {
      printed.length = 0;
      const fake = fakeDb({ stop, cost_item: cost });
      const code = await runBudgets({
        limits: DEFAULT_LIMITS,
        db: fake.db,
        serverBudgets: async () => [{ ok: true, line: "PASS fake server budget" }],
        print: (line) => printed.push(line),
      });
      return { code, sent: fake.sent };
    };
    const passing = await runWith(1, 1);
    expect(passing.code).toBe(0);
    // month, year, two trip queries, the trip list and bookings queries, the server budget, verdict
    expect(printed).toHaveLength(8);
    expect(printed.at(-1)).toBe("budgets: all 7 passed");
    for (const builder of [tripItinerary, tripCostByCategory]) {
      const expected = `EXPLAIN (ANALYZE, FORMAT JSON) (${builder(TRIP_ID).toSQL().sql})`;
      expect(passing.sent.some((s) => s.text === expected)).toBe(true);
    }
    expect(printed.filter((l) => /trip (itinerary|cost by category) query/.test(l))).toHaveLength(
      2,
    );
    expect((await runWith(6, 1)).code).toBe(1);
    expect(printed.find((l) => l.startsWith("FAIL"))).toMatch(/^FAIL trip itinerary query/);
    expect((await runWith(1, 6)).code).toBe(1);
    expect(printed.find((l) => l.startsWith("FAIL"))).toMatch(/^FAIL trip cost by category query/);

    // The real process: the test-only entry calls `run` and `runAndExit` with fake executors.
    const cliStatus = (q5: number, q6: number) => {
      const child = spawnSync(process.execPath, ["test/fake-budgets-entry.ts"], {
        cwd: apiDir,
        encoding: "utf8",
        env: { PATH: process.env.PATH, FAKE_Q5_MS: String(q5), FAKE_Q6_MS: String(q6) },
      });
      return { status: child.status, out: child.stdout };
    };
    const allPass = cliStatus(1, 1);
    expect(allPass.status).toBe(0);
    expect(allPass.out).toContain("budgets: all 7 passed");
    const q5Fails = cliStatus(6, 1);
    expect(q5Fails.status).toBe(1);
    expect(q5Fails.out).toMatch(/FAIL trip itinerary query[\s\S]*PASS trip cost by category query/);
    const q6Fails = cliStatus(1, 6);
    expect(q6Fails.status).toBe(1);
    expect(q6Fails.out).toMatch(/PASS trip itinerary query[\s\S]*FAIL trip cost by category query/);

    // CI runs that entry point from a step of the budgets job, and the package script is it.
    const workflow = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const lines = workflow.split("\n");
    const start = lines.indexOf("  budgets:");
    expect(start).toBeGreaterThan(-1);
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /^ {2}\S/.test(line) || /^\S/.test(line));
    const job = (end === -1 ? rest : rest.slice(0, end)).join("\n");
    expect(job).toMatch(/^\s+run: pnpm --filter @whenture\/api budgets$/m);
    const pkg = JSON.parse(readFileSync(join(apiDir, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.budgets).toMatch(/node scripts\/budgets\.ts$/);
  }, 120_000);

  it("bookings query budget", async () => {
    expect(DEFAULT_LIMITS.bookingsQueryMs).toBe(5);
    expect(LIMIT_ENV.bookingsQueryMs).toBe("BUDGET_BOOKINGS_QUERY_MS");
    const lowered = readLimits({ BUDGET_BOOKINGS_QUERY_MS: "2" });
    expect([lowered.bookingsQueryMs, lowered.itineraryQueryMs]).toEqual([2, 5]);

    // It measures the route's whole statement, for the seeded trip and its member.
    const { db, sent } = fakeDb({ stop: 1, cost_item: 1 });
    expect((await measureBookingsBudget(db, DEFAULT_LIMITS)).ok).toBe(true);
    const expected = dialect.sqlToQuery(tripBookings(TRIP_ID, PERF_USER_ID));
    const explains = sent.filter((s) => s.text.startsWith("EXPLAIN (ANALYZE, FORMAT JSON)"));
    expect(explains).toHaveLength(6);
    for (const statement of explains) {
      expect(statement.text).toBe(`EXPLAIN (ANALYZE, FORMAT JSON) ${expected.sql}`);
      expect(statement.params).toEqual(expected.params);
      expect(new Set(statement.params)).toEqual(new Set([TRIP_ID, PERF_USER_ID]));
    }

    // The median decides, and the limit itself fails.
    const at = (ms: number, plans?: Parameters<typeof fakeDb>[1], limits = DEFAULT_LIMITS) =>
      measureBookingsBudget(fakeDb({ stop: 1, cost_item: 1, booking: ms }, plans).db, limits);
    const pass = await at(4.99);
    expect(pass).toMatchObject({ ok: true });
    expect(pass.line).toMatch(
      /^PASS trip bookings query: 4\.99 ms median execution of 5 runs \(limit under 5\.00 ms\), trip_id index booking_trip_type_idx, no seq scan$/,
    );
    expect((await at(5)).ok).toBe(false);
    expect((await at(3, undefined, lowered)).ok).toBe(false);

    // A fast query fails when any one of its five measured plans is a bad one.
    const scanned = {
      "Node Type": "Append",
      Plans: [scan("Seq Scan", "booking"), scan("Index Scan", "booking", "booking_trip_type_idx")],
    };
    const otherIndex = {
      "Node Type": "Nested Loop",
      Plans: [
        scan("Index Scan", "booking", "booking_pkey"),
        // Another table's trip_id index does not count.
        scan("Index Scan", "stop", "stop_trip_day_idx"),
      ],
    };
    for (let bad = 1; bad <= 5; bad++) {
      const one = (plan: Record<string, unknown>) => (run: number) =>
        run === bad ? plan : bookingsPlan();
      const seq = await at(1, one(scanned));
      expect(seq.ok, `run ${bad}`).toBe(false);
      expect(seq.line).toContain("sequential scan of booking");
      const other = await at(1, one(otherIndex));
      expect(other.ok, `run ${bad}`).toBe(false);
      expect(other.line).toContain("does not use an index on booking that starts with trip_id");
    }

    // The whole run reports it as one line, and it fails the run on its own.
    const printed: string[] = [];
    const code = await runBudgets({
      limits: DEFAULT_LIMITS,
      db: fakeDb({ stop: 1, cost_item: 1, booking: 6 }).db,
      serverBudgets: async () => [],
      print: (line) => printed.push(line),
    });
    expect(code).toBe(1);
    expect(printed.filter((l) => l.includes("bookings"))).toHaveLength(1);
    expect(printed.filter((l) => l.startsWith("FAIL"))).toEqual([
      expect.stringMatching(/^FAIL trip bookings query: /),
    ]);

    const stack = readFileSync(join(repoRoot, "docs", "whenture-code-stack.md"), "utf8");
    const budgets = stack.slice(stack.indexOf("**Budgets enforced in CI:**"));
    expect(budgets).toContain("tripBookings");
    expect(budgets).toContain("BUDGET_BOOKINGS_QUERY_MS");
  });

  it("performance docs show per-currency costs and list both trip budgets", () => {
    const queries = readFileSync(join(repoRoot, "docs", "reference", "perf-queries.sql"), "utf8");
    const q6 = queries.slice(queries.indexOf("--- Q6"));
    expect(q6).toMatch(/SELECT category, currency, sum\(amount_minor\)/);
    expect(q6).toMatch(/GROUP BY category, currency/);
    expect(q6).toMatch(/deleted_at IS NULL/);

    const stack = readFileSync(join(repoRoot, "docs", "whenture-code-stack.md"), "utf8");
    const budgets = stack.slice(stack.indexOf("**Budgets enforced in CI:**"));
    expect(budgets).toContain("tripItinerary");
    expect(budgets).toContain("tripCostByCategory");
    expect(budgets).toContain("BUDGET_ITINERARY_QUERY_MS");
    expect(budgets).toContain("BUDGET_COST_QUERY_MS");
  });
});
