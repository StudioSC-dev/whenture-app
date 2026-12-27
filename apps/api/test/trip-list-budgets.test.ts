import { spawnSync } from "node:child_process";
import { ItineraryResponse, TripListResponse, TripWriteResponse } from "@whenture/contracts";
import { tripsForUser } from "@whenture/db";
import { describe, expect, it } from "vitest";
import {
  type BudgetResult,
  checkHandler,
  checkTripListQuery,
  DEFAULT_LIMITS,
  type Fetcher,
  LIMIT_ENV,
  type Route,
  readLimits,
  runRoute,
} from "../scripts/budget-checks.ts";
import { run as runBudgets } from "../scripts/budgets.ts";
import { measureTripListBudget, PERF_USER_ID, TRIP_LIST_LIMIT } from "../scripts/trip-budgets.ts";
import { apiDir } from "./helpers.ts";
import { explain, fakeDb, scan } from "./trip-budgets-fixtures.ts";

/* AC15: profiles, contract and speed budgets (the speed budget half). No database, no process. */

const LEADING = {
  trip_member_pkey: "trip_id",
  trip_member_user_trip_idx: "user_id",
  trip_pkey: "id",
};

const userIndex = scan("Index Scan", "trip_member", "trip_member_user_trip_idx");
const tripByPkey = scan("Index Scan", "trip", "trip_pkey");
const goodPlan = { "Node Type": "Nested Loop", Plans: [userIndex, tripByPkey] };

function listCheck(plan: Record<string, unknown>, medianMs = 0.1, limitMs = 5) {
  return checkTripListQuery({
    budget: "trip list query",
    explains: [1, 2, 3, 4, 5].map(() => explain(medianMs, plan)),
    limitMs,
    leadingColumns: LEADING,
  });
}

const TRIP = "00000000-0000-7000-a000-000000000500";
const STOP_A = "00000000-0000-7000-a000-000000000601";
const STOP_B = "00000000-0000-7000-a000-000000000602";

/** A first response of each new route that parses with its contract schema and has data. */
const BODIES: Record<"trip list" | "trip" | "trip write", unknown> = {
  "trip list": TripListResponse.parse({
    trips: [
      {
        id: TRIP,
        title: "Trip",
        status: "planning",
        startDate: null,
        endDate: null,
        homeCurrency: "PHP",
        role: "admin",
        version: 1,
      },
    ],
    nextCursor: null,
  }),
  trip: ItineraryResponse.parse({
    trip: {
      id: TRIP,
      title: "Trip",
      status: "planning",
      startDate: "2027-02-17",
      endDate: "2027-02-17",
      homeCurrency: "PHP",
      paceOverride: null,
      role: "admin",
      version: 1,
    },
    cities: [],
    days: [],
    stops: [STOP_A, STOP_B].map((id, i) => ({
      id,
      date: "2027-02-17",
      sortKey: `a${i}`,
      title: "Stop",
      kind: "sight",
      durationMin: 60,
      fixedStartLocal: null,
      tz: "Asia/Tokyo",
      note: null,
      bookingId: null,
      version: 1,
      place: null,
      costInput: null,
      details: null,
    })),
    legs: [
      {
        fromStopId: STOP_A,
        toStopId: STOP_B,
        kind: "manual",
        mode: "walk",
        minutes: 5,
        meters: null,
      },
    ],
  }),
  "trip write": TripWriteResponse.parse({ tripId: TRIP, tripVersion: 2 }),
};

/** A fetch double answering every request with `body` and `Server-Timing: app;dur=<ms>`. */
function timedFetch(body: unknown, serverMs: number): Fetcher {
  return async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json", "Server-Timing": `app;dur=${serverMs}` },
    });
}

async function handlerResult(
  route: "trip list" | "trip" | "trip write",
  serverMs: number,
  limitMs: number,
) {
  const routeRun = await runRoute({
    fetch: timedFetch(BODIES[route], serverMs),
    url: "http://budget.test/v1/trips",
    headers: {},
    warmup: 2,
    measured: 20,
    ...(route === "trip write" ? { post: { body: "{}", key: (i: number) => `k-${i}` } } : {}),
  });
  return checkHandler({ route: route satisfies Route, run: routeRun, limitMs });
}

const NEW_HANDLERS = [
  ["trip list", "tripListHandlerP95Ms", "handler time, trip list"],
  ["trip", "tripHandlerP95Ms", "handler time, trip itinerary"],
  ["trip write", "tripWriteHandlerP95Ms", "handler time, trip write"],
] as const;

async function runWith(serverBudgets: BudgetResult[], tripListMs = 1) {
  const printed: string[] = [];
  const code = await runBudgets({
    limits: DEFAULT_LIMITS,
    db: fakeDb({ stop: 1, cost_item: 1, trip_member: tripListMs }).db,
    serverBudgets: async () => serverBudgets,
    print: (line) => printed.push(line),
  });
  return { code, printed };
}

describe("profiles, contract and speed budgets", () => {
  it("the new limits have their defaults and variables; the existing ones are unchanged", () => {
    expect(DEFAULT_LIMITS).toMatchObject({
      tripListQueryMs: 5,
      tripListHandlerP95Ms: 10,
      tripHandlerP95Ms: 10,
      tripWriteHandlerP95Ms: 20,
      // Existing values.
      monthQueryMs: 5,
      yearQueryMs: 5,
      itineraryQueryMs: 5,
      costQueryMs: 5,
      yearHandlerP95Ms: 25,
      monthHandlerP95Ms: 10,
      idleRssMb: 128,
      coldStartMs: 300,
    });
    expect(LIMIT_ENV).toMatchObject({
      tripListQueryMs: "BUDGET_TRIP_LIST_QUERY_MS",
      tripListHandlerP95Ms: "BUDGET_TRIP_LIST_HANDLER_P95_MS",
      tripHandlerP95Ms: "BUDGET_TRIP_HANDLER_P95_MS",
      tripWriteHandlerP95Ms: "BUDGET_TRIP_WRITE_HANDLER_P95_MS",
      coldStartMs: "BUDGET_COLD_START_MS",
      yearHandlerP95Ms: "BUDGET_YEAR_HANDLER_P95_MS",
    });
    // With every override unset, the handler budgets are 10, 10 and 20 ms.
    const unset = readLimits({});
    expect([
      unset.tripListHandlerP95Ms,
      unset.tripHandlerP95Ms,
      unset.tripWriteHandlerP95Ms,
    ]).toEqual([10, 10, 20]);
    const lowered = readLimits({ BUDGET_TRIP_WRITE_HANDLER_P95_MS: "3" });
    expect([lowered.tripWriteHandlerP95Ms, lowered.tripHandlerP95Ms]).toEqual([3, 10]);
  });

  it("the trip list plan rejects a seq scan of trip or trip_member and a non-user_id index, even under 5 ms", () => {
    const good = listCheck(goodPlan);
    expect(good.ok).toBe(true);
    expect(good.line).toMatch(
      /^PASS trip list query: .*user_id index trip_member_user_trip_idx, no seq scan/,
    );
    expect(listCheck(goodPlan, 5).ok).toBe(false);
    expect(listCheck(goodPlan, 4.99).ok).toBe(true);

    const seqTrip = listCheck(
      { "Node Type": "Nested Loop", Plans: [userIndex, scan("Seq Scan", "trip")] },
      0.01,
    );
    expect(seqTrip.ok).toBe(false);
    expect(seqTrip.line).toContain("sequential scan of trip in the plan");

    const seqMember = listCheck(
      { "Node Type": "Hash Join", Plans: [scan("Seq Scan", "trip_member"), tripByPkey] },
      0.01,
    );
    expect(seqMember.ok).toBe(false);
    expect(seqMember.line).toContain("sequential scan of trip_member in the plan");

    // trip_member read only through its primary key, which leads with trip_id.
    const wrongIndex = listCheck(
      {
        "Node Type": "Nested Loop",
        Plans: [scan("Index Scan", "trip_member", "trip_member_pkey"), tripByPkey],
      },
      0.01,
    );
    expect(wrongIndex.ok).toBe(false);
    expect(wrongIndex.line).toContain(
      "plan does not use an index on trip_member that starts with user_id",
    );
  });

  it("the trip list budget explains the exported builder for the perf user's first page", async () => {
    const { db, sent } = fakeDb({ stop: 1, cost_item: 1, trip_member: 1 });
    const result = await measureTripListBudget(db, DEFAULT_LIMITS);
    expect(result.ok).toBe(true);
    const expected = tripsForUser(PERF_USER_ID, null, TRIP_LIST_LIMIT).toSQL();
    const explains = sent.filter((s) => s.text.startsWith("EXPLAIN (ANALYZE, FORMAT JSON)"));
    expect(explains).toHaveLength(6);
    for (const statement of explains) {
      expect(statement.text).toBe(`EXPLAIN (ANALYZE, FORMAT JSON) (${expected.sql})`);
      expect(statement.params).toEqual(expected.params);
    }
    expect(
      (
        await measureTripListBudget(
          fakeDb({ stop: 1, cost_item: 1, trip_member: 5 }).db,
          DEFAULT_LIMITS,
        )
      ).ok,
    ).toBe(false);
  });

  it("the run prints the trip list query and the three new handler budgets, and each failing exits 1", async () => {
    const passing: BudgetResult[] = [];
    for (const [route, limit] of NEW_HANDLERS) {
      passing.push(await handlerResult(route, DEFAULT_LIMITS[limit] - 1, DEFAULT_LIMITS[limit]));
    }
    const all = await runWith(passing);
    expect(all.code).toBe(0);
    expect(all.printed.find((l) => l.startsWith("PASS trip list query:"))).toBeDefined();
    for (const [, , name] of NEW_HANDLERS) {
      expect(
        all.printed.find((l) => l.startsWith(`PASS ${name}:`)),
        name,
      ).toBeDefined();
    }

    // The trip list query alone failing.
    const slowList = await runWith(passing, 6);
    expect(slowList.code).toBe(1);
    expect(slowList.printed.filter((l) => l.startsWith("FAIL"))).toEqual([
      expect.stringMatching(/^FAIL trip list query:/),
    ]);

    // The real process exits 1 when only the trip list query is slow.
    const cli = (listMs: number) =>
      spawnSync(process.execPath, ["test/fake-budgets-entry.ts"], {
        cwd: apiDir,
        encoding: "utf8",
        env: { PATH: process.env.PATH, FAKE_TRIP_LIST_MS: String(listMs) },
      });
    expect(cli(1).status).toBe(0);
    const slowCli = cli(6);
    expect(slowCli.status).toBe(1);
    expect(slowCli.stdout).toMatch(/FAIL trip list query/);

    // Each new handler budget alone failing.
    for (const [i, [route, limit, name]] of NEW_HANDLERS.entries()) {
      const results = [...passing];
      results[i] = await handlerResult(route, DEFAULT_LIMITS[limit] + 1, DEFAULT_LIMITS[limit]);
      const failed = await runWith(results);
      expect(failed.code, name).toBe(1);
      expect(failed.printed.filter((l) => l.startsWith("FAIL"))).toEqual([
        expect.stringMatching(new RegExp(`^FAIL ${name}:`)),
      ]);
    }
  });
});
