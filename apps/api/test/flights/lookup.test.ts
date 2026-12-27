import { createHash } from "node:crypto";
import { createDb } from "@whenture/db";
import {
  type FlightLeg,
  type FlightSchedules,
  FlightSchedulesError,
  type FlightSchedulesErrorReason,
  type FlightSide,
} from "@whenture/ports";
import { FakeFlightSchedules } from "@whenture/ports/fakes";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vitest";
import type { Profile } from "../../src/app.ts";
import {
  CALL_TIMEOUT_MS,
  createFlightLookupRunner,
  POLL_WAIT_MS,
} from "../../src/features/flights/runner.ts";
import type { FlightLookups } from "../../src/features/flights/types.ts";
import { APP_ORIGIN, buildApp, captureLog, runApi } from "../helpers.ts";
import { type Intercept, interceptDb } from "../places/spy.ts";
import { type Harness, harness, newId, newKey, type TestUser } from "../trips/harness.ts";

/* STU-951: a flight's schedule by its number and date, looked up outside every request. */

const HOUR_MS = 3_600_000;
const D = "2027-02-17";
const SPY_ATTRIBUTION = "Flight data by a spy source";
const SPY_ATTRIBUTION_URL = "https://spy.example/flights";

let h: Harness;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
  bob = await h.user();
});

afterAll(async () => {
  await h.owner`DELETE FROM app.flight_lookup`;
  await h.owner`DELETE FROM app.flight_source_call`;
  await h.close();
});

/** Closes what a test opened, newest first. */
const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  await h.owner`DELETE FROM app.flight_lookup`;
  await h.owner`DELETE FROM app.flight_source_call`;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Waits for the check without `setTimeout`, so it also works on the fake clock. */
async function until(check: () => unknown, deadlineMs = 10_000): Promise<void> {
  const end = Date.now() + deadlineMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`not met before the deadline: ${check}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Gives work that should not happen the time to happen: 50 ms of real time. */
async function settle(): Promise<void> {
  const end = performance.now() + 50;
  while (performance.now() < end) await new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const onFakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

/** One call the spy received; open until the test settles it, unless the spy answers at once. */
type SpyCall = {
  number: string;
  date: string;
  /** `Date.now()` when the call started. */
  at: number;
  signal: AbortSignal | undefined;
  answer(legs?: FlightLeg[]): void;
  fail(reason: FlightSchedulesErrorReason): void;
};

/**
 * A flight schedules port for the scenarios: the fake's flights, or the answers a test sets, or a
 * failure. Records every call. While `holding`, each call stays open until the test settles it.
 */
class SpyFlights implements FlightSchedules {
  readonly attribution: string;
  /** Changed by a test to see which address a lookup keeps. */
  attributionUrl: string | null = SPY_ATTRIBUTION_URL;
  readonly calls: SpyCall[] = [];
  readonly fake = new FakeFlightSchedules();
  readonly answers = new Map<string, FlightLeg[]>();
  failure: FlightSchedulesErrorReason | null = null;
  holding = false;

  constructor(attribution = SPY_ATTRIBUTION) {
    this.attribution = attribution;
  }

  async legs(number: string, date: string, signal?: AbortSignal): Promise<FlightLeg[]> {
    const auto = async () => {
      if (this.failure !== null) throw new FlightSchedulesError(this.failure);
      return this.answers.get(number) ?? (await this.fake.legs(number, date));
    };
    return await new Promise<FlightLeg[]>((resolve, reject) => {
      const call: SpyCall = {
        number,
        date,
        at: Date.now(),
        signal,
        answer: (legs) => (legs === undefined ? auto().then(resolve, reject) : resolve(legs)),
        fail: (reason) => reject(new FlightSchedulesError(reason)),
      };
      signal?.addEventListener("abort", () => reject(new FlightSchedulesError("unavailable")));
      this.calls.push(call);
      if (!this.holding) call.answer();
    });
  }
}

type Fields = {
  user?: TestUser;
  number?: string;
  date?: string;
  status?: string;
  calls?: number;
  /** Minutes since the running call started. */
  startedAgo?: number;
  /** Minutes since the lookup was created. */
  createdAgo?: number;
};

/** Commits a lookup without a request. */
async function putLookup(fields: Fields = {}, id = newId()): Promise<string> {
  await h.owner`
    INSERT INTO app.flight_lookup (id, user_id, flight_number, flight_date, status, calls, started_at, created_at)
    VALUES (${id}, ${(fields.user ?? alice).id}, ${fields.number ?? "ZZ428"}, ${fields.date ?? D},
            ${fields.status ?? "queued"}, ${fields.calls ?? 0},
            now() - ${fields.startedAgo ?? null}::float8 * interval '1 minute',
            now() - ${fields.createdAgo ?? 0}::float8 * interval '1 minute')`;
  return id;
}

/** Records calls made `minutesAgo` minutes ago. */
async function putCalls(count: number, minutesAgo = 1): Promise<void> {
  await h.owner`
    INSERT INTO app.flight_source_call (called_at)
    SELECT now() - ${minutesAgo}::float8 * interval '1 minute' FROM generate_series(1, ${count})`;
}

type Row = {
  status: string;
  calls: number;
  error: string | null;
  legs: unknown;
  attribution: string | null;
  attribution_url: string | null;
  busy_today: boolean | null;
  flight_number: string;
};

async function rowOf(id: string): Promise<Row | undefined> {
  const [row] = await h.owner<Row[]>`
    SELECT status, calls, error, legs, attribution, attribution_url, busy_today, flight_number
      FROM app.flight_lookup WHERE id = ${id}`;
  return row;
}

async function lookupCount(): Promise<number> {
  const [row] = await h.owner<{ n: number }[]>`SELECT count(*)::int AS n FROM app.flight_lookup`;
  return row?.n ?? 0;
}

async function callRecords(): Promise<number> {
  const [row] = await h.owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM app.flight_source_call`;
  return row?.n ?? 0;
}

/** An API process: an app and its flight lookup runner on one pool, with the users of `h`. */
async function startProcess(
  schedules: FlightSchedules | null,
  options: {
    profile?: Profile;
    /** Around the requests' own statements and commits. */
    requests?: Intercept;
    /** Starts asked for by requests are kept, not run, until the test runs them. */
    deferStarts?: boolean;
    softDaily?: number;
    hardWeekly?: number;
  } = {},
) {
  const max = 4;
  const queries: string[] = [];
  const db = createDb(inject("db").apiUrl, { role: "api", max, onQuery: (q) => queries.push(q) });
  // The driver arms its own timers as it connects, so every connection opens before a fake clock.
  await Promise.all(Array.from({ length: max }, () => db.$client`SELECT pg_sleep(0.05)`));
  const log = captureLog();
  const runner = createFlightLookupRunner({
    db,
    schedules,
    log: log.log,
    softDaily: options.softDaily ?? 10,
    hardWeekly: options.hardWeekly ?? 35,
    callSpacingMs: 0,
  });
  const waits: string[] = [];
  const starts: (() => void)[] = [];
  const flights: FlightLookups = {
    start: () => {
      if (options.deferStarts) starts.push(() => runner.start());
      else runner.start();
    },
    attempted: (lookupId, signal) => {
      const wait = runner.attempted(lookupId, signal);
      waits.push(lookupId);
      return wait;
    },
  };
  const { app, logs: requestLog } = buildApp(
    {
      db: options.requests === undefined ? db : interceptDb(db, options.requests),
      identity: h.identity,
      ...(options.profile === undefined ? {} : { profile: options.profile }),
    },
    { flights },
  );
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      await runner.stop();
      await db.$client.end({ timeout: 5 });
    })();
    return stopped;
  };
  cleanups.push(stop);

  const call = async (
    user: TestUser | null,
    method: string,
    path: string,
    body?: unknown,
    callOptions: { key?: string | null; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...callOptions.headers };
    if (user !== null) headers.Authorization = `Bearer ${user.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const key =
      callOptions.key === undefined ? (method === "POST" ? newKey() : null) : callOptions.key;
    if (key !== null) headers["Idempotency-Key"] = key;
    const res = await app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const parsed = (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
    return { status: res.status, headers: res.headers, body: parsed };
  };

  queries.length = 0;
  return {
    app,
    runner,
    queries,
    waits,
    starts,
    log,
    requestLog,
    stop,
    call,
    /** Resolves when the run in progress, if any, has ended: a wait that does not time out. */
    idle: async () => {
      let began: number;
      do {
        began = performance.now();
        await runner.attempted("no lookup", new AbortController().signal);
      } while (performance.now() - began >= POLL_WAIT_MS - 50);
    },
    lookup: (
      id: string,
      flightNumber = "ZZ428",
      date = D,
      key = newKey(),
      user: TestUser = alice,
    ) => call(user, "POST", "/v1/flight-lookups", { id, flightNumber, date }, { key }),
    poll: (id: string, user: TestUser = alice, headers: Record<string, string> = {}) =>
      call(user, "GET", `/v1/flight-lookups/${id}`, undefined, { headers }),
  };
}

type Api = Awaited<ReturnType<typeof startProcess>>;

/** Looks `number` up on `date` and waits until the runner has finished with it. */
async function lookedUp(api: Api, number: string, date = D): Promise<string> {
  const id = newId();
  expect((await api.lookup(id, number, date)).status).toBe(202);
  await api.idle();
  return id;
}

const side = (fields: Partial<FlightSide> = {}): FlightSide => ({
  airport: null,
  airportName: null,
  date: null,
  time: null,
  tz: null,
  terminal: null,
  ...fields,
});

/** A complete side at `airport` on `date` at `time`. */
const at = (airport: string, date: string | null, time: string | null): FlightSide =>
  side({ airport, airportName: `${airport} airport`, date, time, tz: "Asia/Tokyo", terminal: "1" });

describe("queued, then answered", () => {
  it("POST queues the lookup without calling the port; one run calls it once; GET returns done with the legs, the attribution, the attributionUrl and busyToday", async () => {
    // Once with a port whose address is https, once with one whose address is null.
    for (const attributionUrl of [SPY_ATTRIBUTION_URL, null]) {
      await h.owner`DELETE FROM app.flight_lookup`;
      await h.owner`DELETE FROM app.flight_source_call`;
      const spy = new SpyFlights();
      spy.attributionUrl = attributionUrl;
      const api = await startProcess(spy, { deferStarts: true });
      const id = newId();
      const reply = await api.lookup(id, "ZZ428");
      expect(reply.status).toBe(202);
      expect(reply.body).toEqual({ id, status: "queued" });
      expect(spy.calls).toHaveLength(0);
      expect(await rowOf(id)).toMatchObject({ status: "queued", calls: 0 });
      expect(api.starts).toHaveLength(1);

      expect(await api.runner.tick()).toBe(true);
      expect(spy.calls.map((c) => [c.number, c.date])).toEqual([["ZZ428", D]]);
      expect(await api.runner.tick()).toBe(false);
      expect(spy.calls).toHaveLength(1);
      expect(await callRecords()).toBe(1);

      const done = await api.poll(id);
      expect(done.status).toBe(200);
      expect(done.body).toEqual({
        id,
        status: "done",
        legs: await new FakeFlightSchedules().legs("ZZ428", D),
        attribution: SPY_ATTRIBUTION,
        attributionUrl,
        busyToday: false,
      });
      expect(done.headers.get("Retry-After")).toBeNull();
      expect(spy.calls).toHaveLength(1);
      // Stored as the port gave it, null included, and served from the row.
      expect((await rowOf(id))?.attribution_url).toBe(attributionUrl);
      expect(done.body).toHaveProperty("attributionUrl", attributionUrl);
    }
  });

  it("the POST has answered while the source is held open, and the result arrives through the poll", async () => {
    const spy = new SpyFlights();
    spy.holding = true;
    const api = await startProcess(spy);
    onFakeClock();
    const id = newId();
    const reply = await api.lookup(id, "ZZ500");
    expect(reply.status).toBe(202);
    await until(() => spy.calls.length === 1);
    expect(reply.body).toEqual({ id, status: "queued" });

    const waiting = api.poll(id);
    await until(() => api.waits.length === 1);
    await vi.advanceTimersByTimeAsync(POLL_WAIT_MS);
    const running = await waiting;
    expect(running.body).toEqual({ id, status: "running" });

    const answered = api.poll(id);
    await until(() => api.waits.length === 2);
    spy.calls[0]?.answer();
    const done = await answered;
    expect(done.body).toMatchObject({ id, status: "done", attribution: SPY_ATTRIBUTION });
    expect((done.body.legs as FlightLeg[]).map((leg) => leg.arrival.airport)).toEqual([
      "HKG",
      "NRT",
    ]);
    expect(spy.calls).toHaveLength(1);
  });

  it("an uncommitted lookup cannot reach the source", async () => {
    const spy = new SpyFlights();
    const written = deferred();
    const commit = deferred();
    const api = await startProcess(spy, {
      deferStarts: true,
      requests: {
        commit: async () => {
          written.resolve();
          await commit.promise;
        },
      },
    });
    const id = newId();
    const reply = api.lookup(id, "ZZ428");
    await written.promise;
    // The POST's transaction holds its row: a run finds nothing to call.
    expect(await api.runner.tick()).toBe(false);
    api.runner.start();
    await api.idle();
    await settle();
    expect(spy.calls).toHaveLength(0);
    expect(await callRecords()).toBe(0);
    expect(api.starts).toHaveLength(0);
    commit.resolve();
    expect((await reply).status).toBe(202);
    expect(api.starts).toHaveLength(1);
    api.starts[0]?.();
    await api.idle();
    expect(spy.calls).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ status: "done", calls: 1 });
  });

  it("a poll of an unfinished lookup waits at most 2 seconds and answers with Retry-After: 1", async () => {
    // A queued lookup with no run behind it answers at once, with Retry-After: 1.
    const quiet = await startProcess(null, { deferStarts: true });
    const queued = newId();
    await quiet.lookup(queued);
    const reply2 = await quiet.call(alice, "GET", `/v1/flight-lookups/${queued}`);
    expect(reply2.body).toEqual({ id: queued, status: "queued" });
    expect(reply2.headers.get("Retry-After")).toBe("1");
    await h.owner`DELETE FROM app.flight_lookup WHERE id = ${queued}`;

    const spy = new SpyFlights();
    spy.holding = true;
    const api = await startProcess(spy);
    onFakeClock();
    const id = newId();
    await api.lookup(id);
    await until(() => spy.calls.length === 1);
    let answered = false;
    const poll = api.poll(id).then((reply) => {
      answered = true;
      return reply;
    });
    await until(() => api.waits.length === 1);
    await vi.advanceTimersByTimeAsync(POLL_WAIT_MS - 1);
    await settle();
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const reply = await poll;
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ id, status: "running" });
    expect(reply.headers.get("Retry-After")).toBe("1");
    expect(POLL_WAIT_MS).toBe(2_000);
  });

  it("a poll is never a 304", async () => {
    const spy = new SpyFlights();
    spy.holding = true;
    const api = await startProcess(spy);
    onFakeClock();
    const id = newId();
    await api.lookup(id);
    await until(() => spy.calls.length === 1);
    const expectNo304 = async (status: string) => {
      const first = api.poll(id);
      if (status === "running") {
        await until(() => api.waits.length > 0);
        await vi.advanceTimersByTimeAsync(POLL_WAIT_MS);
      }
      const plain = await first;
      expect(plain.status).toBe(200);
      expect(plain.body.status).toBe(status);
      expect(plain.headers.get("ETag")).toBeNull();
      expect(plain.headers.get("Cache-Control")).toBe("private, no-store");
      api.waits.length = 0;
      const conditional = api.poll(id, alice, { "If-None-Match": "*" });
      if (status === "running") {
        await until(() => api.waits.length > 0);
        await vi.advanceTimersByTimeAsync(POLL_WAIT_MS);
      }
      const reply = await conditional;
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual(plain.body);
      expect(reply.headers.get("ETag")).toBeNull();
      api.waits.length = 0;
    };
    await expectNo304("running");
    spy.calls[0]?.answer();
    await api.idle();
    await expectNo304("done");
  });

  it("an idle API makes no call and leaves no timer", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    onFakeClock();
    const expectQuietHour = async () => {
      await api.idle();
      await settle();
      api.queries.length = 0;
      const calls = spy.calls.length;
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      await settle();
      expect(api.queries).toEqual([]);
      expect(spy.calls).toHaveLength(calls);
    };
    // A start with nothing queued.
    api.runner.start();
    await expectQuietHour();
    expect(spy.calls).toHaveLength(0);
    // After a done lookup.
    const id = await lookedUp(api, "ZZ428");
    expect((await rowOf(id))?.status).toBe("done");
    await expectQuietHour();
    // After a lookup that failed after two calls.
    spy.failure = "unavailable";
    const failed = await lookedUp(api, "ZZ500");
    expect(await rowOf(failed)).toMatchObject({ status: "failed", calls: 2 });
    await expectQuietHour();
    expect(spy.calls).toHaveLength(3);
  });
});

describe("once", () => {
  it("the same Idempotency-Key twice makes one row and one call, and the replay carries Idempotent-Replayed", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    const id = newId();
    const key = newKey();
    const first = await api.lookup(id, "ZZ428", D, key);
    expect(first.status).toBe(202);
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();
    await api.idle();
    const again = await api.lookup(id, "ZZ428", D, key);
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ id, status: "queued" });
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    // Only spaces and letter case differ: the same request once parsed.
    const spaced = await api.lookup(id, "  zz 4 28 ", D, key);
    expect(spaced.status).toBe(202);
    expect(spaced.headers.get("Idempotent-Replayed")).toBe("true");
    await api.idle();
    expect(await lookupCount()).toBe(1);
    expect(spy.calls).toHaveLength(1);
    expect(await callRecords()).toBe(1);
  });

  it("the same lookup id with a fresh key is 409", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    const id = await lookedUp(api, "ZZ428");
    expect(spy.calls).toHaveLength(1);
    const reply = await api.lookup(id, "ZZ428");
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe("conflict");
    // Another traveler's attempt at the same id is refused the same way.
    expect((await api.lookup(id, "ZZ500", D, newKey(), bob)).status).toBe(409);
    await api.idle();
    expect(spy.calls).toHaveLength(1);
    expect(await lookupCount()).toBe(1);
  });

  it("a key used for another flight is 422", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    const key = newKey();
    const id = newId();
    expect((await api.lookup(id, "ZZ428", D, key)).status).toBe(202);
    await api.idle();
    const other = await api.lookup(newId(), "ZZ500", D, key);
    expect(other.status).toBe(422);
    expect(other.body.code).toBe("idempotency_key_reused");
    expect((await api.lookup(id, "ZZ500", D, key)).status).toBe(422);
    expect((await api.lookup(id, "ZZ428", "2027-02-18", key)).status).toBe(422);
    await api.idle();
    expect(spy.calls).toHaveLength(1);
    expect(await lookupCount()).toBe(1);
  });

  it("a key older than 24 hours is fresh again", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    const key = newKey();
    const id = newId();
    expect((await api.lookup(id, "ZZ428", D, key)).status).toBe(202);
    await api.idle();
    await h.owner`
      UPDATE app.idempotency_key SET created_at = now() - interval '25 hours'
       WHERE user_id = ${alice.id} AND key = ${key}`;
    // The key no longer replays; the first lookup's row is still there, so the id is used.
    const reply = await api.lookup(id, "ZZ428", D, key);
    expect(reply.status).toBe(409);
    expect(reply.headers.get("Idempotent-Replayed")).toBeNull();
    await api.idle();
    expect(spy.calls).toHaveLength(1);
  });
});

describe("the caller's own, in both profiles", () => {
  it("another traveler's lookup is 404", async () => {
    const api = await startProcess(new SpyFlights());
    const id = await lookedUp(api, "ZZ428");
    const reply = await api.poll(id, bob);
    expect(reply.status).toBe(404);
    expect(reply.body.code).toBe("not_found");
    // A 404 is for its caller only, like every poll.
    expect(reply.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await api.poll(id, alice)).body.status).toBe("done");
    // An id nobody used is the same 404.
    const unknown = await api.poll(newId(), bob);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("neither a bearer nor a session cookie gives 401", async () => {
    for (const profile of ["home", "cloud"] as const) {
      const spy = new SpyFlights();
      const api = await startProcess(spy, { profile });
      const id = newId();
      const post = await api.call(null, "POST", "/v1/flight-lookups", {
        id,
        flightNumber: "ZZ428",
        date: D,
      });
      expect(post.status, profile).toBe(401);
      expect(post.body.code).toBe("unauthenticated");
      const poll = await api.call(null, "GET", `/v1/flight-lookups/${id}`);
      expect(poll.status, profile).toBe(401);
      expect(await lookupCount()).toBe(0);
      expect(spy.calls).toHaveLength(0);
    }
  });

  it("a cloud session queues and polls its own lookup, and a POST from another origin is refused", async () => {
    const value = `F${newId().replaceAll("-", "")}`.padEnd(43, "F");
    await h.owner`
      INSERT INTO app.auth_session (identity_id, token_hash, expires_at)
      SELECT id, ${createHash("sha256").update(value).digest("hex")}, now() + interval '1 day'
        FROM app.user_identity WHERE user_id = ${alice.id}`;
    const spy = new SpyFlights();
    const api = await startProcess(spy, { profile: "cloud" });
    const cookie = { Cookie: `__Host-session=${value}` };
    const id = newId();
    const body = { id, flightNumber: "ZZ428", date: D };
    const refused = await api.call(null, "POST", "/v1/flight-lookups", body, {
      headers: { ...cookie, Origin: "https://elsewhere.example.test" },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("forbidden");
    expect(await lookupCount()).toBe(0);

    const queued = await api.call(null, "POST", "/v1/flight-lookups", body, {
      headers: { ...cookie, Origin: APP_ORIGIN },
    });
    expect(queued.status).toBe(202);
    await api.idle();
    const reply = await api.call(null, "GET", `/v1/flight-lookups/${id}`, undefined, {
      headers: cookie,
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ id, status: "done", attribution: SPY_ATTRIBUTION });
    expect(reply.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await rowOf(id))?.status).toBe("done");
    // The session's lookup is its traveler's: another traveler's bearer gets a 404.
    expect((await api.poll(id, bob)).status).toBe(404);
    expect(spy.calls).toHaveLength(1);
    await h.owner`DELETE FROM app.auth_session WHERE identity_id IN
                  (SELECT id FROM app.user_identity WHERE user_id = ${alice.id})`;
  });
});

describe("the request", () => {
  it("a flight number is trimmed, joined and capitalised, and a request that fails its checks is 400 with no row and no call", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy, { deferStarts: true });
    const stored = newId();
    expect((await api.lookup(stored, "zz 746")).status).toBe(202);
    expect((await rowOf(stored))?.flight_number).toBe("ZZ746");
    for (const number of ["5J 5054", "CPA906"]) {
      const id = newId();
      expect((await api.lookup(id, number)).status, number).toBe(202);
      expect((await rowOf(id))?.flight_number).toBe(number.replace(" ", ""));
    }
    const before = await lookupCount();

    const refused: [string, () => ReturnType<Api["call"]>][] = [
      ["an empty text", () => api.lookup(newId(), "")],
      ["746", () => api.lookup(newId(), "746")],
      ["ZZ", () => api.lookup(newId(), "ZZ")],
      ["ZZ74600", () => api.lookup(newId(), "ZZ74600")],
      ["twenty letters", () => api.lookup(newId(), "ABCDEFGHIJKLMNOPQRST")],
      ["a dotless i, 5\u0131 5054", () => api.lookup(newId(), "5\u0131 5054")],
      ["the date 2027-02-30", () => api.lookup(newId(), "ZZ428", "2027-02-30")],
      [
        "an id that is not a UUID v7",
        () => api.lookup("0195f3a0-0000-4000-8000-0000000000aa", "ZZ428"),
      ],
      [
        "a missing Idempotency-Key",
        () =>
          api.call(
            alice,
            "POST",
            "/v1/flight-lookups",
            {
              id: newId(),
              flightNumber: "ZZ428",
              date: D,
            },
            { key: null },
          ),
      ],
      [
        "a malformed Idempotency-Key",
        () =>
          api.call(
            alice,
            "POST",
            "/v1/flight-lookups",
            {
              id: newId(),
              flightNumber: "ZZ428",
              date: D,
            },
            { key: "has spaces in it" },
          ),
      ],
    ];
    for (const [name, send] of refused) {
      const reply = await send();
      expect(reply.status, name).toBe(400);
      expect(["invalid_request", "idempotency_key_required"], name).toContain(reply.body.code);
    }
    expect(await lookupCount()).toBe(before);
    for (const start of api.starts) start();
    await api.idle();
    // Only the three accepted lookups went to the source.
    expect(spy.calls.map((c) => c.number).sort()).toEqual(["5J5054", "CPA906", "ZZ746"]);
  });
});

describe("calls and failures", () => {
  it("not found fails at once with one call", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    const id = await lookedUp(api, "ZZ404");
    expect(await rowOf(id)).toMatchObject({ status: "failed", error: "not_found", calls: 1 });
    expect((await api.poll(id)).body).toEqual({
      id,
      status: "failed",
      reason: "not_found",
      busyToday: false,
    });
    expect(spy.calls).toHaveLength(1);
    expect(await callRecords()).toBe(1);
  });

  it("bad_request from the source fails at once with one call", async () => {
    const spy = new SpyFlights();
    spy.failure = "bad_request";
    const api = await startProcess(spy);
    const id = await lookedUp(api, "ZZ428");
    expect(await rowOf(id)).toMatchObject({ status: "failed", error: "bad_request", calls: 1 });
    expect((await api.poll(id)).body).toMatchObject({ status: "failed", reason: "bad_request" });
    expect(spy.calls).toHaveLength(1);
  });

  it("a source that is down is called twice, then the lookup fails unavailable", async () => {
    const spy = new SpyFlights();
    spy.failure = "unavailable";
    const api = await startProcess(spy);
    const id = await lookedUp(api, "ZZ428");
    expect(await rowOf(id)).toMatchObject({ status: "failed", error: "unavailable", calls: 2 });
    expect((await api.poll(id)).body).toMatchObject({ status: "failed", reason: "unavailable" });
    expect(spy.calls).toHaveLength(2);
    expect(await callRecords()).toBe(2);
  });

  it("a second call can succeed", async () => {
    const spy = new SpyFlights();
    spy.holding = true;
    const api = await startProcess(spy);
    onFakeClock();
    const id = newId();
    await api.lookup(id, "ZZ428");
    await until(() => spy.calls.length === 1);
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
    await until(() => spy.calls.length === 2);
    expect(spy.calls[0]?.signal?.aborted).toBe(true);
    spy.calls[1]?.answer();
    await api.idle();
    expect(await rowOf(id)).toMatchObject({ status: "done", calls: 2 });
    expect((await api.poll(id)).body).toMatchObject({
      status: "done",
      attribution: SPY_ATTRIBUTION,
    });
    expect(await callRecords()).toBe(2);
  });

  it("a call over 15 seconds is cut off and counts as unavailable", async () => {
    const spy = new SpyFlights();
    spy.holding = true;
    const api = await startProcess(spy);
    onFakeClock();
    const id = newId();
    await api.lookup(id, "ZZ428");
    await until(() => spy.calls.length === 1);
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS - 1);
    await settle();
    expect(spy.calls[0]?.signal?.aborted).toBe(false);
    expect(spy.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    // Cut off: unavailable, so the lookup gets its second call.
    await until(() => spy.calls.length === 2);
    expect(spy.calls[0]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
    await api.idle();
    expect(spy.calls[1]?.signal?.aborted).toBe(true);
    expect(await rowOf(id)).toMatchObject({ status: "failed", error: "unavailable", calls: 2 });
    // An answer after the cut-off changes nothing.
    spy.calls[0]?.answer();
    spy.calls[1]?.answer();
    await settle();
    expect((await rowOf(id))?.status).toBe("failed");
    expect(CALL_TIMEOUT_MS).toBe(15_000);
  });

  it("a run left unfinished for over 2 minutes is taken up again, and fails unavailable after its second call", async () => {
    const stale = await putLookup({ status: "running", calls: 1, startedAgo: 2.5 });
    const fresh = await putLookup({ status: "running", calls: 1, startedAgo: 1.5 });
    const spy = new SpyFlights();
    spy.failure = "unavailable";
    const api = await startProcess(spy);
    api.runner.start();
    await api.idle();
    expect(spy.calls).toHaveLength(1);
    expect(await rowOf(stale)).toMatchObject({ status: "failed", error: "unavailable", calls: 2 });
    // Under 2 minutes it is left alone.
    expect(await rowOf(fresh)).toMatchObject({ status: "running", calls: 1 });
    // A stale lookup that has had its two calls fails with no third.
    const spent = await putLookup({ status: "running", calls: 2, startedAgo: 3 });
    api.runner.start();
    await api.idle();
    expect(await rowOf(spent)).toMatchObject({ status: "failed", error: "unavailable", calls: 2 });
    expect(spy.calls).toHaveLength(1);
  });

  it("a restart keeps a recorded call", async () => {
    const first = new SpyFlights();
    first.holding = true;
    const before = await startProcess(first);
    const id = newId();
    await before.lookup(id, "ZZ428");
    await until(() => first.calls.length === 1);
    // The process stops before the answer: the call stays recorded and counted.
    await before.stop();
    expect(first.calls[0]?.signal?.aborted).toBe(true);
    expect(await rowOf(id)).toMatchObject({ status: "running", calls: 1 });
    expect(await callRecords()).toBe(1);

    // The next process takes it up once it is stale, for one more call and no more.
    await h.owner`UPDATE app.flight_lookup SET started_at = now() - interval '3 minutes' WHERE id = ${id}`;
    const second = new SpyFlights();
    second.failure = "unavailable";
    const after = await startProcess(second);
    after.runner.start();
    await after.idle();
    expect(second.calls).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ status: "failed", error: "unavailable", calls: 2 });
    expect(await callRecords()).toBe(2);
  });

  it("an earlier call's answer cannot change the lookup", async () => {
    const answer = (terminal: string): FlightLeg[] => [
      { departure: at("MNL", D, "09:40"), arrival: { ...at("NRT", D, "14:45"), terminal } },
    ];
    const slow = new SpyFlights();
    slow.holding = true;
    const quick = new SpyFlights();
    quick.holding = true;
    const a = await startProcess(slow);
    const b = await startProcess(quick);

    // The first call's answer arrives while the second call is running.
    const id = newId();
    await a.lookup(id, "ZZ500");
    await until(() => slow.calls.length === 1);
    await h.owner`UPDATE app.flight_lookup SET started_at = now() - interval '3 minutes' WHERE id = ${id}`;
    b.runner.start();
    await until(() => quick.calls.length === 1);
    expect(await rowOf(id)).toMatchObject({ status: "running", calls: 2 });
    slow.calls[0]?.answer(answer("first"));
    await a.idle();
    expect(await rowOf(id)).toMatchObject({ status: "running", calls: 2, legs: null });
    quick.calls[0]?.answer(answer("second"));
    await b.idle();
    const row = await rowOf(id);
    expect(row?.status).toBe("done");
    expect((row?.legs as FlightLeg[] | undefined)?.[0]?.arrival.terminal).toBe("second");

    // And again after the lookup has finished.
    const later = newId();
    await a.lookup(later, "ZZ500");
    await until(() => slow.calls.length === 2);
    await h.owner`UPDATE app.flight_lookup SET started_at = now() - interval '3 minutes' WHERE id = ${later}`;
    b.runner.start();
    await until(() => quick.calls.length === 2);
    quick.calls[1]?.answer(answer("second"));
    await b.idle();
    expect((await rowOf(later))?.status).toBe("done");
    slow.calls[1]?.answer(answer("first"));
    await a.idle();
    const kept = await rowOf(later);
    expect(kept).toMatchObject({ status: "done", calls: 2 });
    expect((kept?.legs as FlightLeg[] | undefined)?.[0]?.arrival.terminal).toBe("second");
    // A failure from the earlier call changes nothing either.
    expect((await a.poll(later)).body).toMatchObject({ status: "done" });
  });

  it("an earlier call cannot write into a new lookup that reuses its id", async () => {
    const answer = (terminal: string): FlightLeg[] => [
      { departure: at("MNL", D, "09:40"), arrival: { ...at("NRT", D, "14:45"), terminal } },
    ];
    const slow = new SpyFlights();
    slow.holding = true;
    const quick = new SpyFlights();
    quick.holding = true;
    const a = await startProcess(slow);
    const b = await startProcess(quick);

    // Alice's lookup has its first call in flight when its row is deleted as too old.
    const id = newId();
    await a.lookup(id, "ZZ500");
    await until(() => slow.calls.length === 1);
    await h.owner`UPDATE app.flight_lookup SET created_at = now() - interval '8 days' WHERE id = ${id}`;
    await b.runner.maintain();
    expect(await rowOf(id)).toBeUndefined();

    // Bob queues a new lookup with the same id, and its first call is recorded.
    expect((await b.lookup(id, "ZZ428", D, newKey(), bob)).status).toBe(202);
    await until(() => quick.calls.length === 1);
    expect(await rowOf(id)).toMatchObject({ status: "running", calls: 1, flight_number: "ZZ428" });

    // The old call's answer arrives: same id, same status, same call count, another row.
    slow.calls[0]?.answer(answer("first"));
    await a.idle();
    expect(await rowOf(id)).toMatchObject({ status: "running", calls: 1, legs: null });
    quick.calls[0]?.answer(answer("second"));
    await b.idle();
    const row = await rowOf(id);
    expect(row?.status).toBe("done");
    expect((row?.legs as FlightLeg[] | undefined)?.[0]?.arrival.terminal).toBe("second");
    expect((await b.poll(id, bob)).body).toMatchObject({ status: "done" });
    expect((await b.poll(id, alice)).status).toBe(404);
  });

  it("rate_limited from the source reads limit_reached, with one call", async () => {
    const spy = new SpyFlights();
    spy.failure = "rate_limited";
    const api = await startProcess(spy);
    const id = await lookedUp(api, "ZZ428");
    expect(await rowOf(id)).toMatchObject({ status: "failed", error: "limit_reached", calls: 1 });
    expect((await api.poll(id)).body).toMatchObject({ status: "failed", reason: "limit_reached" });
    expect(spy.calls).toHaveLength(1);
    expect(await callRecords()).toBe(1);
  });

  it("with FLIGHTS_PROVIDER none every lookup fails unavailable, with no call and no call record", async () => {
    const api = await startProcess(null);
    for (const number of ["ZZ428", "ZZ500", "ZZ404"]) {
      const id = await lookedUp(api, number);
      expect(await rowOf(id)).toMatchObject({ status: "failed", error: "unavailable", calls: 0 });
      expect((await api.poll(id)).body).toEqual({
        id,
        status: "failed",
        reason: "unavailable",
        busyToday: false,
      });
    }
    expect(await callRecords()).toBe(0);
  });
});

describe("legs", () => {
  /** A lookup of `number` on D whose source answers `legs`. */
  async function legsFor(
    legs: FlightLeg[],
  ): Promise<{ id: string; body: Record<string, unknown> }> {
    const spy = new SpyFlights();
    spy.answers.set("ZZ777", legs);
    const api = await startProcess(spy);
    const id = await lookedUp(api, "ZZ777");
    return { id, body: (await api.poll(id)).body };
  }

  it("an answer with the arrival side only comes back with every departure field null", async () => {
    const api = await startProcess(new SpyFlights());
    const id = await lookedUp(api, "ZZ900");
    const reply = await api.poll(id);
    expect(reply.body.legs).toEqual([
      {
        departure: side(),
        arrival: {
          airport: "HKG",
          airportName: "Hong Kong Chek Lap Kok",
          date: D,
          time: "13:15",
          tz: "Asia/Hong_Kong",
          terminal: "1",
        },
      },
    ]);
  });

  it("two legs come back in order of departure", async () => {
    const fake = await new FakeFlightSchedules().legs("ZZ500", D);
    const { body } = await legsFor([...fake].reverse());
    expect(body.legs).toEqual(fake);
  });

  it("a leg departing on another date is dropped, a leg with no departure date is kept, and more than four give the first four in order", async () => {
    const leg = (from: string, date: string | null, time: string | null): FlightLeg => ({
      departure: at(from, date, time),
      arrival: at("NRT", D, "23:00"),
    });
    const { id, body } = await legsFor([
      leg("AAA", "2027-02-16", "08:00"),
      leg("BBB", null, "07:00"),
      leg("CCC", D, "12:00"),
      leg("DDD", D, null),
      leg("EEE", D, "06:00"),
      leg("FFF", "2027-02-18", "05:00"),
      leg("GGG", D, "10:00"),
    ]);
    expect((body.legs as FlightLeg[]).map((l) => l.departure.airport)).toEqual([
      "EEE",
      "BBB",
      "GGG",
      "CCC",
    ]);
    // The four are what is stored, in that order: the poll serves the stored array as it is.
    const stored = (await rowOf(id))?.legs as FlightLeg[];
    expect(stored.map((l) => l.departure.airport)).toEqual(["EEE", "BBB", "GGG", "CCC"]);
    expect(body.legs).toEqual(stored);
    // Without its time, DDD would come last of the five.
    const { body: five } = await legsFor([leg("DDD", D, null), leg("EEE", D, "06:00")]);
    expect((five.legs as FlightLeg[]).map((l) => l.departure.airport)).toEqual(["EEE", "DDD"]);
  });

  it("a leg left with nothing usable after the checks is dropped, and a lookup left with no leg is not_found", async () => {
    const lower: FlightLeg = {
      departure: side({ airport: "mnl", airportName: "Manila", tz: "Asia/Manila", terminal: "3" }),
      arrival: side({ airportName: "Tokyo", terminal: "2" }),
    };
    const { id, body } = await legsFor([lower]);
    expect(body).toMatchObject({ status: "failed", reason: "not_found" });
    expect(await rowOf(id)).toMatchObject({ status: "failed", error: "not_found", calls: 1 });
    // Beside a usable leg, it is only dropped.
    const kept = at("HKG", D, "10:00");
    const { body: one } = await legsFor([
      lower,
      { departure: kept, arrival: at("NRT", D, "15:00") },
    ]);
    expect((one.legs as FlightLeg[]).map((l) => l.departure.airport)).toEqual(["HKG"]);
  });

  it("a field the booking form would refuse comes back null and the rest of the leg stays", async () => {
    const good = (): FlightLeg => ({
      departure: at("MNL", D, "09:40"),
      arrival: at("NRT", D, "14:45"),
    });
    const cases: [
      string,
      (leg: FlightLeg) => FlightLeg,
      "departure" | "arrival",
      keyof FlightSide,
    ][] = [
      [
        "a name of 201 characters",
        (l) => ({ ...l, arrival: { ...l.arrival, airportName: "N".repeat(201) } }),
        "arrival",
        "airportName",
      ],
      [
        "a terminal holding a NUL",
        (l) => ({ ...l, arrival: { ...l.arrival, terminal: "2\u0000" } }),
        "arrival",
        "terminal",
      ],
      [
        "a name holding a NUL",
        (l) => ({ ...l, departure: { ...l.departure, airportName: "Man\u0000ila" } }),
        "departure",
        "airportName",
      ],
      [
        "a zone IanaZone refuses",
        (l) => ({ ...l, arrival: { ...l.arrival, tz: "Mars/Olympus_Mons" } }),
        "arrival",
        "tz",
      ],
      [
        "a date that does not exist",
        // On the departure side: a leg is kept or dropped by its date only after the check.
        (l) => ({ ...l, departure: { ...l.departure, date: "2027-02-30" } }),
        "departure",
        "date",
      ],
      [
        "a time that does not exist",
        (l) => ({ ...l, arrival: { ...l.arrival, time: "24:10" } }),
        "arrival",
        "time",
      ],
    ];
    for (const [name, change, end, field] of cases) {
      const sent = change(good());
      const { body } = await legsFor([sent]);
      expect(body.status, name).toBe("done");
      const [leg] = body.legs as FlightLeg[];
      expect(leg?.[end][field], name).toBeNull();
      const expected = good();
      expect(leg, name).toEqual({ ...expected, [end]: { ...expected[end], [field]: null } });
    }
  });
});

describe("what is kept", () => {
  it("a finished lookup keeps its attribution, attributionUrl and busyToday", async () => {
    await putCalls(10, 60);
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    const done = await lookedUp(api, "ZZ428");
    // A source with no address for its line: the lookup keeps null.
    spy.attributionUrl = null;
    const unlinked = await lookedUp(api, "ZZ900");
    spy.failure = "not_found";
    const failed = await lookedUp(api, "ZZ500");
    const answers = {
      done: (await api.poll(done)).body,
      unlinked: (await api.poll(unlinked)).body,
      failed: (await api.poll(failed)).body,
    };
    expect(answers.done).toMatchObject({
      status: "done",
      attribution: SPY_ATTRIBUTION,
      attributionUrl: SPY_ATTRIBUTION_URL,
      busyToday: true,
    });
    expect(answers.unlinked).toMatchObject({
      status: "done",
      attribution: SPY_ATTRIBUTION,
      attributionUrl: null,
    });
    expect(answers.failed).not.toHaveProperty("attributionUrl");
    expect(answers.failed).toMatchObject({
      status: "failed",
      reason: "not_found",
      busyToday: true,
    });

    // A restart with another provider relabels nothing.
    await api.stop();
    const other = await startProcess(new FakeFlightSchedules());
    other.runner.start();
    await other.idle();
    expect((await other.poll(done)).body).toEqual(answers.done);
    expect((await other.poll(unlinked)).body).toEqual(answers.unlinked);
    expect((await other.poll(failed)).body).toEqual(answers.failed);
    // Nor do the call records going: older than 7 days, then deleted.
    await h.owner`UPDATE app.flight_source_call SET called_at = now() - interval '8 days'`;
    other.runner.start();
    await other.idle();
    expect(await callRecords()).toBe(0);
    expect((await other.poll(done)).body).toEqual(answers.done);
    expect((await other.poll(unlinked)).body).toEqual(answers.unlinked);
    expect((await other.poll(failed)).body).toEqual(answers.failed);
  });

  it("a stored result the poll cannot read answers failed unavailable, logged by id only", async () => {
    const api = await startProcess(new SpyFlights());
    const id = await lookedUp(api, "ZZ500");
    const good = await api.poll(id);
    expect(good.body).toMatchObject({ status: "done" });
    const legs = (good.body.legs as FlightLeg[]).slice(0, 1);
    const bad: [string, () => Promise<unknown>][] = [
      [
        "a leg that is not one",
        () => h.owner`UPDATE app.flight_lookup SET legs = '[{"departure": 1}]' WHERE id = ${id}`,
      ],
      [
        "five legs",
        () =>
          h.owner`UPDATE app.flight_lookup SET legs = ${JSON.stringify([...legs, ...legs, ...legs, ...legs, ...legs])}::text::jsonb WHERE id = ${id}`,
      ],
      [
        "a name the booking form refuses",
        () =>
          h.owner`UPDATE app.flight_lookup SET legs = ${JSON.stringify([{ ...legs[0], arrival: { ...legs[0]?.arrival, airportName: "N".repeat(201) } }])}::text::jsonb WHERE id = ${id}`,
      ],
      ["no legs", () => h.owner`UPDATE app.flight_lookup SET legs = NULL WHERE id = ${id}`],
      [
        "a legs version it does not know",
        () =>
          h.owner`UPDATE app.flight_lookup SET legs = ${JSON.stringify(legs)}::text::jsonb, legs_version = 2 WHERE id = ${id}`,
      ],
      [
        "an address that is not https",
        () =>
          h.owner`UPDATE app.flight_lookup SET legs = ${JSON.stringify(legs)}::text::jsonb, legs_version = 1, attribution_url = 'http://spy.example/' WHERE id = ${id}`,
      ],
      [
        "an https address with its scheme in capitals",
        () =>
          h.owner`UPDATE app.flight_lookup SET attribution_url = 'HTTPS://flights.example/' WHERE id = ${id}`,
      ],
    ];
    for (const [name, spoil] of bad) {
      await spoil();
      const reply = await api.poll(id);
      expect(reply.status, name).toBe(200);
      expect(reply.body, name).toEqual({
        id,
        status: "failed",
        reason: "unavailable",
        busyToday: false,
      });
    }
    const lines = api.requestLog
      .lines()
      .filter((line) => line.msg === "flight lookup stored result unreadable");
    expect(lines).toHaveLength(bad.length);
    for (const line of lines) {
      expect(line.lookupId).toBe(id);
      expect(JSON.stringify(line)).not.toMatch(/ZZ500|MNL|HKG|NRT|2027-02-17/);
    }
    // Put back as written, it is served again.
    await h.owner`UPDATE app.flight_lookup SET legs = ${JSON.stringify(good.body.legs)}::text::jsonb, attribution_url = ${SPY_ATTRIBUTION_URL} WHERE id = ${id}`;
    expect((await api.poll(id)).body).toEqual(good.body);
  });

  it("a done lookup older than 7 days is 404 before any cleanup", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy, { deferStarts: true });
    const id = newId();
    await api.lookup(id, "ZZ428");
    await api.runner.tick();
    expect((await api.poll(id)).body.status).toBe("done");
    await h.owner`UPDATE app.flight_lookup SET created_at = now() - interval '7 days 1 minute' WHERE id = ${id}`;
    const reply = await api.poll(id);
    expect(reply.status).toBe(404);
    expect(reply.headers.get("Cache-Control")).toBe("private, no-store");
    // Not yet deleted: the read itself refuses it.
    expect((await rowOf(id))?.status).toBe("done");
    // Just under 7 days it is still served.
    const young = newId();
    await api.lookup(young, "ZZ428");
    await api.runner.tick();
    await h.owner`UPDATE app.flight_lookup SET created_at = now() - interval '6 days 23 hours' WHERE id = ${young}`;
    expect((await api.poll(young)).body.status).toBe("done");
  });

  it("rows of both tables older than 7 days go at the start of a run and at startup, and younger ones stay", async () => {
    const WEEK = 7 * 24 * 60;
    const put = async () => {
      const oldDone = await putLookup({ status: "done", createdAgo: WEEK + 1 });
      const oldQueued = await putLookup({ status: "queued", createdAgo: WEEK + 1 });
      const young = await putLookup({ status: "done", createdAgo: WEEK - 10 });
      await putCalls(2, WEEK + 1);
      await putCalls(3, WEEK - 10);
      return { oldDone, oldQueued, young };
    };
    const runCase = async (run: () => Promise<void>) => {
      const ids = await put();
      expect(await callRecords()).toBe(5);
      await run();
      expect(await rowOf(ids.oldDone)).toBeUndefined();
      expect(await rowOf(ids.oldQueued)).toBeUndefined();
      expect((await rowOf(ids.young))?.status).toBe("done");
      expect(await callRecords()).toBe(3);
      await h.owner`DELETE FROM app.flight_lookup`;
      await h.owner`DELETE FROM app.flight_source_call`;
    };

    // The start of a run.
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    await runCase(async () => {
      api.runner.start();
      await api.idle();
    });
    // The old queued lookup was deleted, not called.
    expect(spy.calls).toHaveLength(0);

    // Startup: the real main.ts.
    await runCase(async () => {
      const started = await runApi(inject("db").apiUrl, { FLIGHTS_PROVIDER: "none" });
      try {
        await until(async () => (await callRecords()) === 3, 15_000);
        await until(async () => (await lookupCount()) === 1, 15_000);
      } finally {
        await started.stop();
      }
    });
  });

  it("a second traveler's lookup of the same flight, and the same traveler's second lookup, each call the source", async () => {
    const spy = new SpyFlights();
    const api = await startProcess(spy);
    const first = newId();
    const second = newId();
    const third = newId();
    await api.lookup(first, "ZZ428", D, newKey(), alice);
    await api.idle();
    await api.lookup(second, "ZZ428", D, newKey(), bob);
    await api.idle();
    await api.lookup(third, "ZZ428", D, newKey(), alice);
    await api.idle();
    expect(spy.calls.map((c) => [c.number, c.date])).toEqual([
      ["ZZ428", D],
      ["ZZ428", D],
      ["ZZ428", D],
    ]);
    expect(await callRecords()).toBe(3);
    for (const [id, user] of [
      [first, alice],
      [second, bob],
      [third, alice],
    ] as const) {
      expect(await rowOf(id)).toMatchObject({ status: "done", calls: 1 });
      expect((await api.poll(id, user)).body.status).toBe("done");
    }
  });
});
