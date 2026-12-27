import { DEFAULT_LIMITS } from "../scripts/budget-checks.ts";
import { run, runAndExit } from "../scripts/budgets.ts";
import { fakeDb } from "./trip-budgets-fixtures.ts";

/*
 * Test-only entry point: the same `run` and `runAndExit` the CLI uses, with fake executors that
 * return fixture plans and timings (median EXPLAIN time of each trip query from FAKE_Q5_MS,
 * FAKE_Q6_MS, FAKE_TRIP_LIST_MS and FAKE_BOOKINGS_MS), so a test can check the real process exit status without a
 * database.
 */

const ms = (name: string) => Number(process.env[name] ?? "1");

void runAndExit(() =>
  run({
    limits: DEFAULT_LIMITS,
    db: fakeDb({
      stop: ms("FAKE_Q5_MS"),
      cost_item: ms("FAKE_Q6_MS"),
      trip_member: ms("FAKE_TRIP_LIST_MS"),
      booking: ms("FAKE_BOOKINGS_MS"),
    }).db,
    serverBudgets: async () => [{ ok: true, line: "PASS fake server budget" }],
  }),
);
