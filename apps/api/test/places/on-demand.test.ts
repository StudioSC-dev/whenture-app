import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, get, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { serve } from "@hono/node-server";
import { createDb } from "@whenture/db";
import type { Places } from "@whenture/ports";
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
import { DEV_AUDIENCE, DEV_ISSUER, signDevToken, writeDevKeys } from "../../dev/issuer.ts";
import {
  CALL_TIMEOUT_MS,
  createPlaceLookupRunner,
  type PlaceLookupRunnerOptions,
  POLL_WAIT_MS,
} from "../../src/features/places/runner.ts";
import type { PlaceLookups } from "../../src/types.ts";
import { API_ENV_NAMES, apiDir, captureLog, envWithout, insertUser, ownerSql } from "../helpers.ts";
import {
  dataQueries,
  freshRef,
  type Harness,
  harness,
  newId,
  newKey,
  stopAdd,
  type TestUser,
  tokyoKyoto,
} from "../trips/harness.ts";
import {
  clearLookups,
  HeldPlaces,
  type Intercept,
  interceptDb,
  type LookupRow,
  lookupRows,
  SpyPlaces,
} from "./spy.ts";

/* STU-936: place lookups run when a request needs them, and an idle process sends nothing. */

const HOUR_MS = 3_600_000;

/** The app with no runner: the users, the owner connection, and requests that start nothing. */
let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

/** Closes what a test opened, newest first. */
const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  await clearLookups(h.owner);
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

/** An API process: an app and its place lookup runner on one pool, with the users of `h`. */
async function startProcess(
  places: Places,
  options: {
    max?: number;
    intercept?: Intercept;
    /** Around the requests' own statements and commits; `intercept` is around the runner's. */
    requests?: Intercept;
    /** A real logger for the runner; default one that keeps the errors in `errors`. */
    log?: PlaceLookupRunnerOptions["log"];
    /** Receives each start a request asks for, to pass on when the test chooses. */
    onStart?: (start: () => void) => void;
  } = {},
) {
  const max = options.max ?? 4;
  const queries: string[] = [];
  const db = createDb(inject("db").apiUrl, { role: "api", max, onQuery: (q) => queries.push(q) });
  // The driver arms its own timers as it connects, so every connection opens before a fake clock.
  await Promise.all(Array.from({ length: max }, () => db.$client`SELECT pg_sleep(0.05)`));
  const errors: unknown[][] = [];
  const runner = createPlaceLookupRunner({
    db: interceptDb(db, options.intercept ?? {}),
    places,
    log: options.log ?? {
      error: (...args: unknown[]) => errors.push(args),
      warn: () => undefined,
    },
  });
  /** The searches polls have begun to wait for. */
  const waits: string[] = [];
  const lookups: PlaceLookups = {
    start: () => (options.onStart ?? ((start) => start()))(() => runner.start()),
    attempted: (searchId, signal) => {
      const wait = runner.attempted(searchId, signal);
      waits.push(searchId);
      return wait;
    },
  };
  const process = harness({
    db: options.requests === undefined ? db : interceptDb(db, options.requests),
    lookups,
    identity: h.identity,
  });
  cleanups.push(async () => {
    // It rejects again in a test that fails the requeue.
    await Promise.allSettled([runner.stop()]);
    await process.close();
    await db.$client.end({ timeout: 5 });
  });
  queries.length = 0;
  return {
    app: process.app,
    runner,
    queries,
    errors,
    waits,
    claims: () => queries.filter((q) => q.includes("attempts + 1")).length,
    /** Resolves when the run in progress, if any, has ended: a wait that does not time out. */
    idle: async () => {
      let began: number;
      do {
        began = performance.now();
        await runner.attempted("no search", new AbortController().signal);
      } while (performance.now() - began >= POLL_WAIT_MS - 50);
    },
    call: process.call,
    search: (id: string, query: string, key = newKey()) =>
      process.call(alice, "POST", "/v1/place-searches", { id, query }, { key }),
    poll: (id: string) => process.call(alice, "GET", `/v1/place-searches/${id}`),
    apply: (tripId: string, changes: unknown[]) => process.apply(alice, tripId, changes),
  };
}

const onFakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

const isClaim = (text: string) => text.includes("attempts + 1");
const isStore = (text: string) => text.includes("status = 'done'");

type Fields = {
  status?: string;
  attempts?: number;
  /** Minutes since the running attempt started. */
  startedAgo?: number;
  /** Hours since the row was created. */
  createdAgo?: number;
};

/** Commits a search of alice's without a request. */
async function putSearch(query: string, fields: Fields = {}, id = newId()): Promise<string> {
  await h.owner`
    INSERT INTO app.place_lookup (id, kind, user_id, query, status, attempts, started_at, created_at)
    VALUES (${id}, 'search', ${alice.id}, ${query}, ${fields.status ?? "queued"}, ${fields.attempts ?? 0},
            now() - ${fields.startedAgo ?? null}::float8 * interval '1 minute',
            now() - ${fields.createdAgo ?? 0}::float8 * interval '1 hour')`;
  return id;
}

/** Commits a details lookup for a new place without a request. */
async function putDetails(fields: Fields = {}): Promise<{ id: string; ref: string }> {
  const id = newId();
  const ref = freshRef();
  const [place] = await h.owner<{ id: string }[]>`
    INSERT INTO app.place (name, kind, lat, lng) VALUES ('Senso-ji', 'sight', 35.7, 139.8) RETURNING id`;
  await h.owner`
    INSERT INTO app.place_provider_ref (provider, provider_id, place_id)
    VALUES ('osm', ${ref.slice("osm:".length)}, ${place?.id ?? ""})`;
  await h.owner`
    INSERT INTO app.place_lookup (id, kind, place_id, provider_ref, status, attempts, started_at, created_at)
    VALUES (${id}, 'details', ${place?.id ?? ""}, ${ref}, ${fields.status ?? "queued"}, ${fields.attempts ?? 0},
            now() - ${fields.startedAgo ?? null}::float8 * interval '1 minute',
            now() - ${fields.createdAgo ?? 0}::float8 * interval '1 hour')`;
  return { id, ref };
}

async function rowOf(id: string): Promise<LookupRow | undefined> {
  return (await lookupRows(h.owner)).find((row) => row.id === id);
}

/** Status and attempts of one lookup; undefined when it is gone. */
async function stateOf(id: string): Promise<[string, number] | undefined> {
  const row = await rowOf(id);
  return row && [row.status, row.attempts];
}

async function openingHoursOf(ref: string): Promise<unknown> {
  const [row] = await h.owner<{ hours: unknown }[]>`
    SELECT p.details->>'openingHours' AS hours
      FROM app.place_provider_ref r JOIN app.place p ON p.id = r.place_id
     WHERE r.provider = 'osm' AND r.provider_id = ${ref.slice("osm:".length)}`;
  return row?.hours;
}

/** A local stand-in for the provider. Each search waits for `gate`, then finds one place. */
async function startProvider(gate: Promise<void>) {
  const urls: string[] = [];
  const server = createServer((req, res: ServerResponse) => {
    urls.push(req.url ?? "");
    void gate.then(() => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify([
          {
            osm_type: "node",
            osm_id: 111,
            lat: "35.6",
            lon: "139.7",
            category: "tourism",
            type: "attraction",
            name: "Hachiman",
          },
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, urls };
}

/**
 * The real `main.ts` process on its own database login, with the stand-in as its provider.
 * Killed, frozen or not, when the test ends.
 */
async function startMain(providerUrl: string) {
  const dir = await mkdtemp(join(tmpdir(), "whenture-on-demand-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const keys = await writeDevKeys(dir);
  const login = `api_${newId().replaceAll("-", "")}`;
  await h.owner.unsafe(`CREATE ROLE ${login} LOGIN PASSWORD '${login}' IN ROLE whenture_api`);
  cleanups.push(() => h.owner.unsafe(`DROP ROLE ${login}`));
  const url = new URL(inject("db").apiUrl);
  url.username = login;
  url.password = login;
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: apiDir,
    env: {
      ...envWithout(...API_ENV_NAMES),
      API_DATABASE_URL: url.toString(),
      API_PORT: "0",
      API_HOST: "127.0.0.1",
      OIDC_ISSUER: DEV_ISSUER,
      OIDC_AUDIENCE: DEV_AUDIENCE,
      OIDC_JWKS_FILE: keys.jwksPath,
      PLACES_PROVIDER: "osm",
      NOMINATIM_BASE_URL: providerUrl,
      OVERPASS_BASE_URL: providerUrl,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  cleanups.push(async () => {
    child.kill("SIGCONT");
    child.kill("SIGKILL");
    await exited;
  });
  const lines: string[] = [];
  const port = await new Promise<number>((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      lines.push(line);
      const entry = JSON.parse(line) as { msg?: string; port?: number };
      if (entry.msg === "listening") resolve(entry.port ?? 0);
    });
    child.once("exit", () => reject(new Error("main.ts exited before listening")));
  });
  return { child, exited, lines, dir, login, base: `http://127.0.0.1:${port}` };
}

it("a search finishes on a host that sleeps between requests", async () => {
  const firstRead = deferred();
  const provider = await startProvider(firstRead.promise);
  const { child, dir, login, base } = await startMain(provider.url);
  const subject = `sub-${newId()}`;
  await insertUser(h.owner, { issuer: DEV_ISSUER, subject });
  const token = await signDevToken({ dir, subject });
  /** Wakes the process for one request and freezes it when the response arrives. */
  const request = async (path: string, init: RequestInit = {}) => {
    child.kill("SIGCONT");
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    });
    const body = (await response.json()) as Record<string, unknown>;
    child.kill("SIGSTOP");
    return { status: response.status, body };
  };
  try {
    const id = newId();
    const accepted = await request("/v1/place-searches", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": newKey() },
      body: JSON.stringify({ id, query: "hachiman" }),
    });
    expect(accepted.status).toBe(202);

    const poll = request(`/v1/place-searches/${id}`);
    // The provider answers only once the poll has read the unfinished row, so it has to wait.
    await until(async () => {
      const [read] = await h.owner`
        SELECT 1 FROM pg_stat_activity
         WHERE usename = ${login} AND state = 'idle' AND query LIKE '%SELECT status, results%'`;
      return read !== undefined;
    });
    firstRead.resolve();
    const { status, body } = await poll;
    expect(status).toBe(200);
    expect(body).toMatchObject({
      id,
      status: "done",
      candidates: [{ providerRef: "osm:node/111" }],
    });
    expect(provider.urls).toHaveLength(1);
  } finally {
    child.kill("SIGCONT");
    child.kill("SIGKILL");
  }
});

describe("a poll waits for its own search, for at most 2 seconds", () => {
  it("answers running after 2,000 ms, holding no connection while it waits", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places, { max: 1 });
    onFakeClock();
    const id = newId();
    expect((await api.search(id, "hachiman")).status).toBe(202);
    await until(() => places.calls.length === 1);

    let answered = false;
    const poll = api.poll(id).then((reply) => {
      answered = true;
      return reply;
    });
    await until(() => api.waits.length === 1);
    await vi.advanceTimersByTimeAsync(POLL_WAIT_MS - 1);
    expect((await api.call(alice, "GET", "/v1/trips")).status).toBe(200);
    await settle();
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const reply = await poll;
    expect(reply.body).toEqual({ id, status: "running" });
    expect(reply.headers.get("Retry-After")).toBe("1");
    expect(POLL_WAIT_MS).toBe(2_000);
    expect(places.calls).toHaveLength(1);
  });

  it("two polls return done while a second search is still with the provider", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    onFakeClock();
    const first = newId();
    const second = newId();
    await api.search(first, "first");
    await until(() => places.calls.length === 1);
    await api.search(second, "second");
    const polls = [api.poll(first), api.poll(first)];
    await until(() => api.waits.length === 2);
    places.calls[0]?.answer();
    await until(() => places.calls.length === 2);
    for (const reply of await Promise.all(polls)) {
      expect(reply.body).toMatchObject({ id: first, status: "done" });
    }
    expect(places.calls.map((call) => call.what)).toEqual(["search first", "search second"]);
    expect(await stateOf(second)).toEqual(["running", 1]);
  });

  it("a timed-out attempt ends the poll while the next attempt is still with the provider", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    onFakeClock();
    const id = newId();
    await api.search(id, "hachiman");
    await until(() => places.calls.length === 1);
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS - 1_000);
    const poll = api.poll(id);
    await until(() => api.waits.length === 1);
    // One second on, the call times out and half of the poll's wait is left.
    await vi.advanceTimersByTimeAsync(1_000);
    const reply = await poll;
    // The retry may or may not have claimed the row before the poll read it again.
    expect(["queued", "running"]).toContain(reply.body.status);
    expect(reply.headers.get("Retry-After")).toBe("1");
    await until(() => places.calls.length === 2);
    expect(await stateOf(id)).toEqual(["running", 2]);
  });

  it("a poll whose client disconnects ends only its own wait", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    const server = serve({ fetch: api.app.fetch, hostname: "127.0.0.1", port: 0 });
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    await until(() => server.address() !== null);
    const { port } = server.address() as AddressInfo;
    onFakeClock();
    const id = newId();
    await api.search(id, "hachiman");
    await until(() => places.calls.length === 1);
    const reads = () => api.queries.filter((q) => q.includes("SELECT status, results")).length;

    const stays = api.poll(id);
    await until(() => api.waits.length === 1);
    const timers = vi.getTimerCount();
    const leaves = get({
      host: "127.0.0.1",
      port,
      path: `/v1/place-searches/${id}`,
      headers: { Authorization: `Bearer ${alice.token}` },
      agent: false,
    });
    leaves.on("error", () => undefined);
    await until(() => api.waits.length === 2);
    expect(vi.getTimerCount()).toBe(timers + 1);
    expect(reads()).toBe(2);
    leaves.destroy();
    await until(() => vi.getTimerCount() === timers);
    await settle();
    expect(reads()).toBe(2);
    expect(await stateOf(id)).toEqual(["running", 1]);

    places.calls[0]?.answer();
    expect((await stays).body).toMatchObject({ id, status: "done" });
    await api.idle();
    expect(reads()).toBe(3);
    expect(places.calls).toHaveLength(1);
  });

  it("does not wait for another process's search, and a finished search is one read", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    const elsewhere = await putSearch("elsewhere", {
      status: "running",
      attempts: 1,
      startedAgo: 0,
    });
    const finished = await putSearch("finished", { status: "done", attempts: 1 });
    onFakeClock();
    const reply = await api.poll(elsewhere);
    expect(reply.body).toEqual({ id: elsewhere, status: "running" });
    expect(reply.headers.get("Retry-After")).toBe("1");
    expect(vi.getTimerCount()).toBe(0);

    api.queries.length = 0;
    expect((await api.poll(finished)).body).toMatchObject({ id: finished, status: "done" });
    await settle();
    expect(api.queries).toHaveLength(2);
    expect(api.queries[0]).toContain("user_identity");
    expect(api.queries[1]).toContain("SELECT status, results");
    expect(places.calls).toEqual([]);
  });
});

describe("an idle API sends nothing", () => {
  /** One hour with no request: no statement, no provider call, and no timer left to bring one. */
  async function expectQuietHour(
    api: Awaited<ReturnType<typeof startProcess>>,
    places: HeldPlaces,
  ): Promise<void> {
    await api.idle();
    await settle();
    api.queries.length = 0;
    const calls = places.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    await settle();
    expect(api.queries).toEqual([]);
    expect(places.calls).toHaveLength(calls);
  }

  it("after start() with an empty queue", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    onFakeClock();
    api.runner.start();
    await api.idle();
    expect(api.claims()).toBe(1);
    await expectQuietHour(api, places);
  });

  it("after a finished search", async () => {
    const places = new HeldPlaces();
    places.release();
    const api = await startProcess(places);
    onFakeClock();
    const id = newId();
    await api.search(id, "hachiman");
    await api.idle();
    expect(await stateOf(id)).toEqual(["done", 1]);
    await expectQuietHour(api, places);
  });

  it("after a search that failed after three timeouts", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    onFakeClock();
    const id = newId();
    await api.search(id, "hachiman");
    for (const attempt of [1, 2, 3]) {
      await until(() => places.calls.length === attempt);
      await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
    }
    await api.idle();
    expect(await rowOf(id)).toMatchObject({ status: "failed", attempts: 3, error: "unavailable" });
    await expectQuietHour(api, places);
  });

  it.each([
    ["claim", isClaim, ["queued", 0]],
    ["store", isStore, ["running", 1]],
  ] as const)("after a failed %s", async (_statement, matches, state) => {
    const places = new HeldPlaces();
    places.release();
    const api = await startProcess(places, {
      intercept: {
        before: (text) => {
          if (matches(text)) throw new Error("connection lost");
        },
      },
    });
    onFakeClock();
    const id = newId();
    await api.search(id, "hachiman");
    await api.idle();
    expect(api.errors).toHaveLength(1);
    expect(await stateOf(id)).toEqual(state);
    await expectQuietHour(api, places);
  });

  it("the real process finishes a search left queued, then leaves its connections alone", async () => {
    const id = await putSearch("hachiman");
    const provider = await startProvider(Promise.resolve());
    const { base, login } = await startMain(provider.url);
    await until(async () => (await stateOf(id))?.[0] === "done");
    expect(provider.urls).toHaveLength(1);

    /** The newest statement on the process's own connections, and whether it is 1 second old. */
    const newest = async () => {
      const [row] = await h.owner<{ at: string | null; quiet: boolean | null }[]>`
        SELECT max(query_start)::text AS at,
               max(query_start) < clock_timestamp() - interval '1 second' AS quiet
          FROM pg_stat_activity WHERE usename = ${login}`;
      return row;
    };
    await until(async () => (await newest())?.quiet === true);
    const at = (await newest())?.at;
    expect(at).toBeTypeOf("string");
    const end = performance.now() + 3_000;
    while (performance.now() < end) {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await newest())?.at).toBe(at);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
});

describe("a restart in the middle of a search", () => {
  it("stop answers a waiting poll queued and claims nothing more; another process finishes it", async () => {
    const places = new HeldPlaces();
    const stopping = await startProcess(places);
    const id = newId();
    await stopping.search(id, "hachiman");
    await until(() => places.calls.length === 1);
    const waiting = stopping.poll(id);
    await until(() => stopping.waits.length === 1);
    await stopping.runner.stop();
    const reply = await waiting;
    expect(reply.body).toEqual({ id, status: "queued" });
    expect(reply.headers.get("Retry-After")).toBe("1");
    expect(await stateOf(id)).toEqual(["queued", 0]);

    // On the fake clock, a poll that waited for anything here would never be answered.
    onFakeClock();
    const claims = stopping.claims();
    const later = newId();
    expect((await stopping.search(later, "later")).status).toBe(202);
    expect((await stopping.poll(id)).body).toEqual({ id, status: "queued" });
    stopping.runner.start();
    await settle();
    expect(stopping.claims()).toBe(claims);
    expect(places.calls).toHaveLength(1);
    expect(await stateOf(id)).toEqual(["queued", 0]);
    expect(await stateOf(later)).toEqual(["queued", 0]);
    vi.useRealTimers();

    const next = new HeldPlaces();
    next.release();
    const restarted = await startProcess(next);
    expect((await restarted.poll(id)).body).toMatchObject({ id, status: "done" });
    expect(await stateOf(id)).toEqual(["done", 1]);
  });

  it.each([
    { startedAgo: 1, attempts: 1, answer: { status: "running" }, state: ["running", 1], calls: 0 },
    { startedAgo: 3, attempts: 1, answer: { status: "done" }, state: ["done", 2], calls: 1 },
    {
      startedAgo: 3,
      attempts: 3,
      answer: { status: "failed", reason: "unavailable" },
      state: ["failed", 3],
      calls: 0,
    },
  ])(
    "a search a dead process started $startedAgo min ago at attempt $attempts reads $answer.status",
    async ({ startedAgo, attempts, answer, state, calls }) => {
      const places = new HeldPlaces();
      places.release();
      const api = await startProcess(places);
      const id = await putSearch("hachiman", { status: "running", attempts, startedAgo });
      expect((await api.poll(id)).body).toMatchObject({ id, ...answer });
      expect(await stateOf(id)).toEqual(state);
      expect(places.calls).toHaveLength(calls);
    },
  );

  it("sending the POST again finishes a search left queued, with no poll", async () => {
    const id = newId();
    const key = newKey();
    const body = { id, query: "hachiman" };
    // The app with no runner stands for a process that stopped right after it answered.
    const first = await h.call(alice, "POST", "/v1/place-searches", body, { key });
    expect(first.status).toBe(202);
    expect(await stateOf(id)).toEqual(["queued", 0]);

    const places = new HeldPlaces();
    places.release();
    const api = await startProcess(places);
    const again = await api.search(id, "hachiman", key);
    expect(again.status).toBe(202);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    await api.idle();
    expect(await stateOf(id)).toEqual(["done", 1]);
  });
});

describe("a lookup starts only after its own write has committed", () => {
  /** A process that holds every commit of a request open until `commit` resolves. */
  async function heldCommit() {
    const places = new HeldPlaces();
    places.release();
    const written = deferred();
    const commit = deferred();
    let starts = 0;
    const api = await startProcess(places, {
      requests: {
        commit: async () => {
          written.resolve();
          await commit.promise;
        },
      },
      onStart: (start) => {
        starts += 1;
        start();
      },
    });
    return {
      ...api,
      /** Sends the write and checks that its run starts after the commit and not before. */
      async expectStartAfterCommit(write: () => Promise<{ status: number }>, status: number) {
        const reply = write();
        await written.promise;
        await settle();
        expect(starts).toBe(0);
        expect(api.queries.filter(isClaim)).toEqual([]);
        commit.resolve();
        expect((await reply).status).toBe(status);
        expect(starts).toBe(1);
        await api.idle();
        expect((await lookupRows(h.owner)).map((row) => row.status)).toEqual(["done"]);
      },
    };
  }

  it("a new search", async () => {
    const api = await heldCommit();
    await api.expectStartAfterCommit(() => api.search(newId(), "hachiman"), 202);
  });

  it("a replayed search", async () => {
    const id = newId();
    const key = newKey();
    const body = { id, query: "hachiman" };
    await h.call(alice, "POST", "/v1/place-searches", body, { key });
    const api = await heldCommit();
    await api.expectStartAfterCommit(() => api.search(id, "hachiman", key), 202);
  });

  it("a saved place", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const place = { source: "saved", providerRef: freshRef(), name: "X", lat: 35.7, lng: 139.8 };
    const api = await heldCommit();
    await api.expectStartAfterCommit(() => api.apply(tripId, [stopAdd({ place })]), 200);
  });
});

describe("a database error ends the pass", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });

  afterEach(async () => {
    await settle();
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toEqual([]);
  });

  const NAME = "Marker Shrine";
  const PHONE = "+81-3-5550-0199";
  const NEAR = { lat: 35.987654, lng: 139.876543 };

  /** Alice searches with the marker values, in an app with no runner. */
  async function markedSearch(): Promise<string> {
    const id = newId();
    const body = { id, query: `${NAME} ${PHONE}`, near: NEAR };
    expect((await h.call(alice, "POST", "/v1/place-searches", body)).status).toBe(202);
    return id;
  }

  /**
   * Until the test ends, Postgres refuses each lookup change `when` matches. The refusal names
   * the whole row, as a constraint's detail would.
   */
  async function refuse(when: string): Promise<void> {
    cleanups.push(() => h.owner`DROP FUNCTION IF EXISTS app.refuse_lookup CASCADE`);
    await h.owner.unsafe(`
      CREATE FUNCTION app.refuse_lookup() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'refused %', OLD USING DETAIL = OLD::text; END $$;
      CREATE TRIGGER refuse_lookup BEFORE UPDATE ON app.place_lookup
        FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION app.refuse_lookup()`);
  }

  /** The error was logged, by its Postgres code, and no marker with it. */
  function expectSafe(text: string, message: string): void {
    expect(text).toContain(message);
    expect(text).toContain("P0001");
    for (const value of [NAME, PHONE, String(NEAR.lat), String(NEAR.lng)]) {
      expect(text).not.toContain(value);
    }
  }

  const REQUEUED = "NEW.attempts < OLD.attempts";

  it.each([
    ["claim", "NEW.attempts > OLD.attempts", "place lookup database error"],
    ["save", "NEW.status = 'done'", "place lookup database error"],
    ["tidy-up", "OLD.status = 'running' AND NEW.status = 'queued'", "maintenance error"],
    ["requeue", REQUEUED, "place lookup requeue failed"],
  ])("a failed %s logs no name, phone number or coordinates", async (what, when, message) => {
    const places = new HeldPlaces();
    const captured = captureLog();
    const api = await startProcess(places, { log: captured.log });
    const id = await markedSearch();
    if (what === "tidy-up") {
      await h.owner`UPDATE app.place_lookup
                       SET status = 'running', attempts = 1, started_at = now() - interval '3 minutes'
                     WHERE id = ${id}`;
    }
    await refuse(when);
    const poll = api.poll(id);
    if (what === "requeue") {
      await until(() => places.calls.length === 1);
      await expect(api.runner.stop()).rejects.toThrow();
    }
    places.release();
    expect((await poll).status).toBe(200);
    await api.idle();
    expectSafe(captured.text(), message);
  });

  it("a shutdown that cannot requeue a search logs none of them either", async () => {
    const provider = await startProvider(new Promise(() => undefined));
    await markedSearch();
    await refuse(REQUEUED);
    const { child, exited, lines } = await startMain(provider.url);
    await until(() => provider.urls.length === 1);
    child.kill("SIGTERM");
    await exited;
    expect(child.exitCode).toBe(1);
    expectSafe(lines.filter((line) => line.includes("shutdown failed")).join(), "shutdown failed");
    expectSafe(lines.join(), "place lookup requeue failed");
  });

  /** Throws before the first statement that matches, once. */
  function failOnce(matches: (text: string) => boolean): Intercept {
    let failed = false;
    return {
      before: (text) => {
        if (failed || !matches(text)) return;
        failed = true;
        throw new Error("connection lost");
      },
    };
  }

  it("a failed claim: both searches stay queued until the next poll", async () => {
    const places = new HeldPlaces();
    places.release();
    let attempted = 0;
    const once = failOnce(isClaim);
    const api = await startProcess(places, {
      intercept: {
        before: (text) => {
          if (isClaim(text)) attempted += 1;
          return once.before?.(text);
        },
      },
    });
    const second = await putSearch("second");
    const first = newId();
    expect((await api.search(first, "first")).status).toBe(202);
    await api.idle();
    await settle();
    expect(await stateOf(first)).toEqual(["queued", 0]);
    expect(await stateOf(second)).toEqual(["queued", 0]);
    expect(api.errors).toHaveLength(1);
    expect(attempted).toBe(1);

    expect((await api.poll(first)).body).toMatchObject({ id: first, status: "done" });
    await api.idle();
    expect(await stateOf(first)).toEqual(["done", 1]);
    expect(await stateOf(second)).toEqual(["done", 1]);
  });

  it("a failed store: the search stays running and the next is not claimed", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places, { intercept: failOnce(isStore) });
    const first = newId();
    await api.search(first, "first");
    await until(() => places.calls.length === 1);
    const second = await putSearch("second");
    places.release();
    await api.idle();
    await settle();
    expect(await stateOf(first)).toEqual(["running", 1]);
    expect(await stateOf(second)).toEqual(["queued", 0]);
    expect(api.errors).toHaveLength(1);

    await h.owner`UPDATE app.place_lookup SET started_at = now() - interval '3 minutes'
                   WHERE id = ${first}`;
    expect((await api.poll(first)).body).toMatchObject({ id: first, status: "done" });
    expect(await stateOf(first)).toEqual(["done", 2]);
  });

  it("a claim that fails after another start leaves nothing queued", async () => {
    const places = new HeldPlaces();
    places.release();
    const claiming = deferred();
    const lose = deferred();
    const once = failOnce(isClaim);
    const api = await startProcess(places, {
      intercept: {
        before: async (text) => {
          if (!isClaim(text)) return;
          claiming.resolve();
          await lose.promise;
          await once.before?.(text);
        },
      },
    });
    const queued = await putSearch("queued");
    const first = newId();
    const second = newId();
    await api.search(first, "first");
    await claiming.promise;
    expect((await api.search(second, "second")).status).toBe(202);
    lose.resolve();
    await api.idle();
    for (const id of [queued, first, second]) expect(await stateOf(id)).toEqual(["done", 1]);
    expect(api.errors).toHaveLength(1);
  });

  describe("with a log that throws", () => {
    const log = {
      error: () => {
        throw new Error("log failed");
      },
      warn: () => undefined,
    };

    it("the run still ends: a waiting poll is answered and the next one starts a run", async () => {
      const places = new HeldPlaces();
      places.release();
      const api = await startProcess(places, { log, intercept: failOnce(isClaim) });
      const id = await putSearch("hachiman");
      onFakeClock();
      expect((await api.poll(id)).body).toEqual({ id, status: "queued" });
      expect((await api.poll(id)).body).toMatchObject({ id, status: "done" });
    });

    it("a start that arrived meanwhile still gets its pass", async () => {
      const places = new HeldPlaces();
      places.release();
      const claiming = deferred();
      const lose = deferred();
      const once = failOnce(isClaim);
      const api = await startProcess(places, {
        log,
        intercept: {
          before: async (text) => {
            if (!isClaim(text)) return;
            claiming.resolve();
            await lose.promise;
            await once.before?.(text);
          },
        },
      });
      const first = newId();
      const second = newId();
      await api.search(first, "first");
      await claiming.promise;
      await api.search(second, "second");
      lose.resolve();
      await api.idle();
      for (const id of [first, second]) expect(await stateOf(id)).toEqual(["done", 1]);
    });

    it("stop still reports a failed requeue", async () => {
      const places = new HeldPlaces();
      const requeue = failOnce((text) => text.includes("attempts - 1"));
      const api = await startProcess(places, { log, intercept: requeue });
      await api.search(newId(), "hachiman");
      await until(() => places.calls.length === 1);
      await expect(api.runner.stop()).rejects.toThrow("connection lost");
    });
  });

  it.each([
    ["an ordinary error", new Error("boom")],
    ["a rejection without a reason", undefined],
  ])(
    "%s from the provider adapter is not one: the next search still finishes",
    async (_, reason) => {
      const places = new HeldPlaces();
      const api = await startProcess(places);
      const first = newId();
      await api.search(first, "first");
      await until(() => places.calls.length === 1);
      const second = await putSearch("second");
      places.calls[0]?.fail(reason);
      await until(() => places.calls.length === 2);
      places.release();
      await api.idle();
      expect(await stateOf(first)).toEqual(["running", 1]);
      expect(await stateOf(second)).toEqual(["done", 1]);
      expect(api.errors).toHaveLength(1);
    },
  );
});

describe("two processes don't get in each other's way", () => {
  it("six searches at once each go to the provider once", async () => {
    const places = [new SpyPlaces(), new SpyPlaces()] as const;
    const apis = [await startProcess(places[0]), await startProcess(places[1])] as const;
    const ids = Array.from({ length: 6 }, () => newId());
    const replies = await Promise.all(
      ids.map((id, i) => apis[i % 2 === 0 ? 0 : 1].search(id, `search ${i}`)),
    );
    expect(replies.map((reply) => reply.status)).toEqual(ids.map(() => 202));
    await Promise.all(apis.map((api) => api.idle()));
    const queries = places.flatMap((spy) =>
      spy.calls.map((call) => (call.method === "search" ? call.query : call.id)),
    );
    expect(queries.sort()).toEqual(ids.map((_, i) => `search ${i}`));
    for (const id of ids) expect(await stateOf(id)).toEqual(["done", 1]);
  });

  it("tidying up skips rows another transaction has locked, and takes them on the next run", async () => {
    const places = new HeldPlaces();
    places.release();
    const api = await startProcess(places);
    const stale = await putSearch("stale", { status: "running", attempts: 1, startedAgo: 3 });
    const old = await putSearch("old", { status: "done", attempts: 1, createdAgo: 25 });
    const other = ownerSql(inject("db").ownerUrl);
    cleanups.push(() => other.end());
    const locked = deferred();
    const unlock = deferred();
    const holding = other.begin(async (tx) => {
      await tx`SELECT id FROM app.place_lookup WHERE id IN (${stale}, ${old}) FOR UPDATE`;
      locked.resolve();
      await unlock.promise;
    });
    const fresh = newId();
    try {
      await locked.promise;
      await api.search(fresh, "fresh");
      await until(async () => (await stateOf(fresh))?.[0] === "done", 5_000);
      await api.idle();
      expect(await stateOf(stale)).toEqual(["running", 1]);
      expect(await stateOf(old)).toEqual(["done", 1]);
    } finally {
      unlock.resolve();
      await holding;
    }
    await api.search(newId(), "another");
    await api.idle();
    expect(await stateOf(stale)).toEqual(["done", 2]);
    expect(await stateOf(old)).toBeUndefined();
  });
});

describe("a burst finishes and nothing is missed", () => {
  it("lookups committed during a call finish in order, one provider call at a time", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    await api.search(newId(), "held");
    await until(() => places.calls.length === 1);
    const [low, high] = [newId(), newId()];
    const older = await putDetails({ createdAgo: 3 });
    const newer = await putDetails({ createdAgo: 2 });
    await putSearch("last", { createdAgo: 0.5 });
    await putSearch("first", { createdAgo: 1 });
    // Two searches created at the same moment: the id decides.
    await putSearch("tie high", {}, high);
    await putSearch("tie low", {}, low);
    await h.owner`UPDATE app.place_lookup SET created_at = now() - interval '45 minutes'
                   WHERE id IN (${low}, ${high})`;
    places.release();
    await api.idle();
    expect(places.calls.map((call) => call.what)).toEqual([
      "search held",
      "search first",
      "search tie low",
      "search tie high",
      "search last",
      `details ${older.ref}`,
      `details ${newer.ref}`,
    ]);
    expect(places.mostOpen).toBe(1);
    const rows = await lookupRows(h.owner);
    expect(rows.map((row) => row.status)).toEqual(Array.from({ length: 7 }, () => "done"));
  });

  it("a search stored while the last claim is being answered finishes with no further request", async () => {
    const places = new HeldPlaces();
    places.release();
    const empty = deferred();
    const answer = deferred();
    const api = await startProcess(places, {
      intercept: {
        after: async (text, rows) => {
          if (!isClaim(text) || rows.length > 0) return;
          empty.resolve();
          await answer.promise;
        },
      },
    });
    await api.search(newId(), "first");
    await empty.promise;
    const late = newId();
    expect((await api.search(late, "late")).status).toBe(202);
    expect(await stateOf(late)).toEqual(["queued", 0]);
    answer.resolve();
    await api.idle();
    expect(await stateOf(late)).toEqual(["done", 1]);
  });

  it("a start is not lost, however close it comes to the end of the run", async () => {
    const places = new HeldPlaces();
    places.release();
    let holdAnswer = false;
    let holdStart = false;
    let heldStart: () => void = () => undefined;
    let empty = deferred();
    let answer = deferred();
    const api = await startProcess(places, {
      onStart: (start) => {
        if (holdStart) heldStart = start;
        else start();
      },
      intercept: {
        after: async (text, rows) => {
          if (!holdAnswer || !isClaim(text) || rows.length > 0) return;
          holdAnswer = false;
          empty.resolve();
          await answer.promise;
        },
      },
    });
    // The late search's start comes 0 to 20 microtasks after the last claim is answered, which
    // covers the whole way from that answer to the end of the run.
    for (let steps = 0; steps <= 20; steps += 1) {
      empty = deferred();
      answer = deferred();
      holdAnswer = true;
      await api.search(newId(), "first");
      await empty.promise;
      const late = newId();
      holdStart = true;
      await api.search(late, "late");
      holdStart = false;
      answer.resolve();
      for (let i = 0; i < steps; i += 1) await null;
      heldStart();
      await api.idle();
      expect(await stateOf(late), `${steps} microtasks`).toEqual(["done", 1]);
    }
  });

  it("a search that turns stale after the tidy-up finishes once it is polled during the run", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    const stale = await putSearch("stale", { status: "running", attempts: 1, startedAgo: 1 });
    await api.search(newId(), "held");
    await until(() => places.calls.length === 1);
    await h.owner`UPDATE app.place_lookup SET started_at = now() - interval '3 minutes'
                   WHERE id = ${stale}`;
    const poll = api.poll(stale);
    await until(() => api.waits.length === 1);
    places.release();
    await poll;
    await api.idle();
    expect(await stateOf(stale)).toEqual(["done", 2]);
  });
});

describe("saved places and old rows", () => {
  it("saving a place answers while its details call is open, and needs no search", async () => {
    const places = new HeldPlaces();
    const api = await startProcess(places);
    const tripId = await h.createTrip(alice, tokyoKyoto());
    onFakeClock();
    const ref = freshRef();
    const place = { source: "saved", providerRef: ref, name: "Senso-ji", lat: 35.7, lng: 139.8 };
    await api.apply(tripId, [stopAdd({ place })]);
    await until(() => places.calls.length === 1);
    expect(places.calls[0]?.what).toBe(`details ${ref}`);
    expect(api.waits).toEqual([]);
    expect(await openingHoursOf(ref)).toBeNull();
    places.release();
    await api.idle();
    expect(await openingHoursOf(ref)).toBe("Mo-Su 06:00-17:00");
  });

  it("other trip changes and trip reads send nothing to place_lookup", async () => {
    const api = await startProcess(new HeldPlaces());
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const custom = { source: "custom", name: "Grandma's house" };
    await api.apply(tripId, [stopAdd(), stopAdd({ place: custom }), stopAdd({ place: null })]);
    expect((await api.call(alice, "GET", `/v1/trips/${tripId}`)).status).toBe(200);
    expect((await api.call(alice, "GET", "/v1/trips")).status).toBe(200);
    await settle();
    expect(dataQueries(api.queries).length).toBeGreaterThan(0);
    expect(api.queries.filter((q) => q.includes("place_lookup"))).toEqual([]);
  });

  it("a run deletes rows over 24 hours old, except details still to fetch", async () => {
    const places = new HeldPlaces();
    places.release();
    const api = await startProcess(places);
    const createdAgo = 25;
    const finishedSearch = await putSearch("finished", { status: "done", attempts: 1, createdAgo });
    const finishedDetails = await putDetails({ status: "done", attempts: 1, createdAgo });
    const queuedSearch = await putSearch("queued", { createdAgo });
    const queuedDetails = await putDetails({ createdAgo });
    const claimed = { status: "running", attempts: 1, startedAgo: 1, createdAgo };
    const claimedDetails = await putDetails(claimed);
    const fresh = newId();
    await api.search(fresh, "fresh");
    await api.idle();
    expect(await stateOf(finishedSearch)).toBeUndefined();
    expect(await stateOf(finishedDetails.id)).toBeUndefined();
    expect(await stateOf(queuedSearch)).toBeUndefined();
    expect(await stateOf(queuedDetails.id)).toEqual(["done", 1]);
    expect(await openingHoursOf(queuedDetails.ref)).toBe("Mo-Su 06:00-17:00");
    expect(await stateOf(claimedDetails.id)).toEqual(["running", 1]);
    expect(await stateOf(fresh)).toEqual(["done", 1]);
    expect(places.calls.map((call) => call.what)).toEqual([
      "search fresh",
      `details ${queuedDetails.ref}`,
    ]);
  });

  it("a poll of a queued search 25 hours old is 404 and calls no provider", async () => {
    const places = new HeldPlaces();
    places.release();
    const api = await startProcess(places);
    const id = await putSearch("old", { createdAgo: 25 });
    const reply = await api.poll(id);
    expect(reply.status).toBe(404);
    expect(reply.body.code).toBe("not_found");
    expect(places.calls).toEqual([]);
  });
});
