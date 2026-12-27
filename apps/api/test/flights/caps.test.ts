import { createDb } from "@whenture/db";
import {
  type FlightLeg,
  type FlightSchedules,
  FlightSchedulesError,
  type FlightSchedulesErrorReason,
} from "@whenture/ports";
import { FakeFlightSchedules } from "@whenture/ports/fakes";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  CALL_SPACING_MS,
  createFlightLookupRunner,
  POLL_WAIT_MS,
} from "../../src/features/flights/runner.ts";
import { ownerSql } from "../helpers.ts";
import { harness, newId, type TestUser } from "../trips/harness.ts";

/* STU-951: the calls to the flight source are spaced and capped, for the whole app. */

const D = "2027-02-17";
const owner = ownerSql(inject("db").ownerUrl);
let alice: TestUser;

beforeAll(async () => {
  const h = harness();
  alice = await h.user();
  await h.close();
});

afterAll(async () => {
  await owner`DELETE FROM app.flight_lookup`;
  await owner`DELETE FROM app.flight_source_call`;
  await owner.end();
});

const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  await owner`DELETE FROM app.flight_lookup`;
  await owner`DELETE FROM app.flight_source_call`;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Records every call with its start time; answers from the fake, or fails as told. */
class CountingFlights implements FlightSchedules {
  readonly attribution = "Flight data by a counting source";
  readonly attributionUrl = null;
  readonly calls: { number: string; at: number }[] = [];
  readonly fake = new FakeFlightSchedules();
  failure: FlightSchedulesErrorReason | null = null;

  async legs(number: string, date: string): Promise<FlightLeg[]> {
    this.calls.push({ number, at: Date.now() });
    if (this.failure !== null) throw new FlightSchedulesError(this.failure);
    return await this.fake.legs(number, date);
  }
}

/** A runner on its own pool, as one API process has it. */
function startRunner(
  schedules: FlightSchedules,
  options: { softDaily?: number; hardWeekly?: number; spacingMs?: number } = {},
) {
  const db = createDb(inject("db").apiUrl, { role: "api", max: 2 });
  const runner = createFlightLookupRunner({
    db,
    schedules,
    log: { error: () => undefined, warn: () => undefined },
    softDaily: options.softDaily ?? 10,
    hardWeekly: options.hardWeekly ?? 35,
    callSpacingMs: options.spacingMs ?? 0,
  });
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      await runner.stop();
      await db.$client.end({ timeout: 5 });
    })();
    return stopped;
  };
  cleanups.push(stop);
  return {
    runner,
    stop,
    /** Starts a run and resolves when it has ended. */
    async run() {
      runner.start();
      let began: number;
      do {
        began = performance.now();
        await runner.attempted("no lookup", new AbortController().signal);
      } while (performance.now() - began >= POLL_WAIT_MS - 50);
    },
  };
}

/** Commits `count` queued lookups of alice's, oldest first. */
async function queue(count: number, number = "ZZ428"): Promise<string[]> {
  const ids = Array.from({ length: count }, () => newId());
  for (const id of ids) {
    await owner`
      INSERT INTO app.flight_lookup (id, user_id, flight_number, flight_date)
      VALUES (${id}, ${alice.id}, ${number}, ${D})`;
  }
  return ids;
}

/** Records `count` calls made `minutesAgo` minutes ago. */
async function putCalls(count: number, minutesAgo: number): Promise<void> {
  await owner`
    INSERT INTO app.flight_source_call (called_at)
    SELECT now() - ${minutesAgo}::float8 * interval '1 minute' FROM generate_series(1, ${count})`;
}

async function callRecords(): Promise<number> {
  const [row] = await owner<{ n: number }[]>`SELECT count(*)::int AS n FROM app.flight_source_call`;
  return row?.n ?? 0;
}

type Row = { status: string; error: string | null; calls: number; busy_today: boolean | null };

async function rowOf(id: string): Promise<Row | undefined> {
  const [row] = await owner<Row[]>`
    SELECT status, error, calls, busy_today FROM app.flight_lookup WHERE id = ${id}`;
  return row;
}

async function statuses(): Promise<Record<string, number>> {
  const rows = await owner<{ outcome: string; n: number }[]>`
    SELECT status || coalesce(':' || error, '') AS outcome, count(*)::int AS n
      FROM app.flight_lookup GROUP BY 1`;
  return Object.fromEntries(rows.map((row) => [row.outcome, row.n]));
}

const DAY = 24 * 60;

describe("caps", () => {
  it("the call that makes it 11 in 24 hours is still made, and that lookup and the next say busyToday", async () => {
    // Older than 24 hours: not counted by the soft cap.
    await putCalls(5, DAY + 1);
    await putCalls(9, 60);
    const source = new CountingFlights();
    const { run } = startRunner(source);
    const [tenth] = await queue(1);
    await run();
    expect(await rowOf(tenth ?? "")).toMatchObject({ status: "done", busy_today: false });
    const [eleventh, twelfth] = await queue(2);
    await run();
    expect(source.calls).toHaveLength(3);
    expect(await rowOf(eleventh ?? "")).toMatchObject({ status: "done", busy_today: true });
    expect(await rowOf(twelfth ?? "")).toMatchObject({ status: "done", busy_today: true });
    // It blocks nothing, and a finished lookup's flag does not change afterwards.
    await owner`DELETE FROM app.flight_source_call`;
    const [later] = await queue(1);
    await run();
    expect(await rowOf(later ?? "")).toMatchObject({ status: "done", busy_today: false });
    expect(await rowOf(eleventh ?? "")).toMatchObject({ busy_today: true });
    expect(await rowOf(tenth ?? "")).toMatchObject({ busy_today: false });
  });

  it("with 35 calls in the last 7 days no call is made and the lookup fails limit_reached", async () => {
    await putCalls(35, 6 * DAY);
    const source = new CountingFlights();
    const { run } = startRunner(source);
    const [id] = await queue(1);
    await run();
    expect(source.calls).toHaveLength(0);
    expect(await rowOf(id ?? "")).toMatchObject({
      status: "failed",
      error: "limit_reached",
      calls: 0,
    });
    expect(await callRecords()).toBe(35);
  });

  it("a call recorded 7 days and a minute ago no longer counts", async () => {
    await putCalls(34, 6 * DAY);
    await putCalls(1, 7 * DAY + 1);
    const source = new CountingFlights();
    const { run } = startRunner(source);
    const [counted, refused] = await queue(2);
    await run();
    expect(source.calls).toHaveLength(1);
    expect(await rowOf(counted ?? "")).toMatchObject({ status: "done", calls: 1 });
    expect(await rowOf(refused ?? "")).toMatchObject({ status: "failed", error: "limit_reached" });
    // The old record went at the start of the run; the 35 younger ones are left.
    expect(await callRecords()).toBe(35);
  });

  it("two runners on one database, 36 lookups at once: 35 calls, 35 call records, one limit_reached", async () => {
    // While the 35th call is being recorded, its insert waits half a second, so a runner that
    // counted without the shared lock would count 34 too and record a 36th.
    await owner.unsafe(`
      CREATE FUNCTION app.flight_cap_test_slow_35th() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT count(*) FROM app.flight_source_call) = 34 THEN PERFORM pg_sleep(0.5); END IF;
        RETURN NEW;
      END $$`);
    await owner.unsafe(`
      CREATE TRIGGER flight_cap_test_slow_35th BEFORE INSERT ON app.flight_source_call
      FOR EACH ROW EXECUTE FUNCTION app.flight_cap_test_slow_35th()`);
    try {
      await queue(36);
      const first = new CountingFlights();
      const second = new CountingFlights();
      const a = startRunner(first);
      const b = startRunner(second);
      await Promise.all([a.run(), b.run()]);
      expect(first.calls.length + second.calls.length).toBe(35);
      // Both runners did part of the work.
      expect(first.calls.length).toBeGreaterThan(0);
      expect(second.calls.length).toBeGreaterThan(0);
      expect(await callRecords()).toBe(35);
      expect(await statuses()).toEqual({ done: 35, "failed:limit_reached": 1 });
    } finally {
      await owner.unsafe("DROP TRIGGER flight_cap_test_slow_35th ON app.flight_source_call");
      await owner.unsafe("DROP FUNCTION app.flight_cap_test_slow_35th()");
    }
  }, 60_000);

  it("a second call counts, and one the cap refuses fails limit_reached", async () => {
    await putCalls(34, 60);
    const source = new CountingFlights();
    source.failure = "unavailable";
    const { run } = startRunner(source);
    const [id] = await queue(1);
    await run();
    expect(source.calls).toHaveLength(1);
    expect(await callRecords()).toBe(35);
    expect(await rowOf(id ?? "")).toMatchObject({
      status: "failed",
      error: "limit_reached",
      calls: 1,
    });
  });

  it("the counts survive a restart", async () => {
    await putCalls(33, 60);
    const before = new CountingFlights();
    const first = startRunner(before);
    await queue(2);
    await first.run();
    expect(before.calls).toHaveLength(2);
    await first.stop();

    const after = new CountingFlights();
    const second = startRunner(after);
    const [id] = await queue(1);
    await second.run();
    expect(after.calls).toHaveLength(0);
    expect(await rowOf(id ?? "")).toMatchObject({ status: "failed", error: "limit_reached" });
    expect(await callRecords()).toBe(35);
  });

  it("two calls are never started less than a second apart", async () => {
    expect(CALL_SPACING_MS).toBe(1_000);
    const gaps = (starts: number[]) =>
      starts
        .sort((x, y) => x - y)
        .slice(1)
        .map((at, i) => at - (starts[i] ?? 0));
    const recordedGaps = async () => {
      const rows = await owner<{ gap: number }[]>`
        SELECT extract(epoch FROM called_at - lag(called_at) OVER (ORDER BY called_at)) * 1000 AS gap
          FROM app.flight_source_call ORDER BY called_at`;
      return rows.slice(1).map((row) => Number(row.gap));
    };

    // One runner, two lookups queued together.
    const one = new CountingFlights();
    const single = startRunner(one, { spacingMs: CALL_SPACING_MS });
    await queue(2);
    await single.run();
    expect(one.calls).toHaveLength(2);
    for (const gap of gaps(one.calls.map((c) => c.at))) expect(gap).toBeGreaterThanOrEqual(1_000);
    for (const gap of await recordedGaps()) expect(gap).toBeGreaterThanOrEqual(1_000);
    await single.stop();

    // Two runners on one database, two lookups queued together.
    await owner`DELETE FROM app.flight_source_call`;
    await owner`DELETE FROM app.flight_lookup`;
    const left = new CountingFlights();
    const right = new CountingFlights();
    const a = startRunner(left, { spacingMs: CALL_SPACING_MS });
    const b = startRunner(right, { spacingMs: CALL_SPACING_MS });
    await queue(2);
    await Promise.all([a.run(), b.run()]);
    const starts = [...left.calls, ...right.calls].map((c) => c.at);
    expect(starts).toHaveLength(2);
    for (const gap of gaps(starts)) expect(gap).toBeGreaterThanOrEqual(1_000);
    for (const gap of await recordedGaps()) expect(gap).toBeGreaterThanOrEqual(1_000);
  }, 30_000);

  it("a call is recorded and committed before the source is entered", async () => {
    // What another connection sees at the moment each call reaches the source.
    const seenAtEntry: number[] = [];
    const source = new CountingFlights();
    const watching: FlightSchedules = {
      attribution: source.attribution,
      attributionUrl: source.attributionUrl,
      legs: async (number, date) => {
        seenAtEntry.push(await callRecords());
        return await source.legs(number, date);
      },
    };
    const { run } = startRunner(watching);
    await queue(2);
    await run();
    expect(seenAtEntry).toEqual([1, 2]);
  });

  it("busyToday is decided when the lookup finishes, not when its call starts", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const source = new CountingFlights();
    const holding: FlightSchedules = {
      attribution: source.attribution,
      attributionUrl: source.attributionUrl,
      legs: async (number, date) => {
        entered = true;
        await held;
        return await source.legs(number, date);
      },
    };
    // With a soft cap of 1, the lookup's own call alone is not over it.
    const { runner } = startRunner(holding, { softDaily: 1 });
    const [id] = await queue(1);
    runner.start();
    while (!entered) await new Promise((resolve) => setImmediate(resolve));
    expect(await callRecords()).toBe(1);
    // Another call is recorded while this one is held open: now 2 in 24 hours, over the cap.
    await putCalls(1, 0);
    release();
    while ((await rowOf(id ?? ""))?.status !== "done") {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await rowOf(id ?? "")).toMatchObject({ status: "done", busy_today: true });
  });

  it("both numbers come from configuration", async () => {
    const source = new CountingFlights();
    const { run } = startRunner(source, { softDaily: 2, hardWeekly: 3 });
    const ids = await queue(4);
    await run();
    expect(source.calls).toHaveLength(3);
    const rows = await Promise.all(ids.map((id) => rowOf(id)));
    expect(rows.map((row) => [row?.status, row?.error, row?.busy_today])).toEqual([
      ["done", null, false],
      ["done", null, false],
      ["done", null, true],
      ["failed", "limit_reached", true],
    ]);
    expect(await callRecords()).toBe(3);
  });
});
