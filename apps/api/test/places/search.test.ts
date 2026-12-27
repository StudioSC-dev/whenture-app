import { PlaceSearchResult } from "@whenture/contracts";
import { OSM_ATTRIBUTION, type Places, PlacesError, type PlacesErrorReason } from "@whenture/ports";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CALL_TIMEOUT_MS, createPlaceLookupRunner } from "../../src/features/places/runner.ts";
import { placesFor } from "../../src/main.ts";
import {
  type Harness,
  harness,
  newId,
  newKey,
  stopAdd,
  type TestUser,
  tokyoKyoto,
} from "../trips/harness.ts";
import { clearLookups, lookupRows, osmPlace, quietLog, runnerFor, SpyPlaces } from "./spy.ts";

/* AC12: queued place search, the search half. */

let h: Harness;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
  bob = await h.user();
});

afterAll(async () => {
  await h.close();
});

beforeEach(async () => {
  await clearLookups(h.owner);
});

/** Twelve shrines, so a search can find more than 10. */
const SHRINES = Array.from({ length: 12 }, (_, i) =>
  osmPlace(`osm:node/90000${i}`, { nameEn: `Hachiman Shrine ${i}`, lat: 35.6 + i / 100 }),
);

const search = (user: TestUser, body: unknown, key?: string) =>
  h.call(user, "POST", "/v1/place-searches", body, key === undefined ? {} : { key });
const poll = (user: TestUser, id: string) => h.call(user, "GET", `/v1/place-searches/${id}`);

/** A places port whose calls never answer, counting them. */
function silentPlaces(): Places & { calls: number } {
  const silent = {
    calls: 0,
    search: () => {
      silent.calls += 1;
      return new Promise<never>(() => undefined);
    },
    details: () => {
      silent.calls += 1;
      return new Promise<never>(() => undefined);
    },
  };
  return silent;
}

/** Polls until the check holds, failing after the deadline. */
async function until(check: () => Promise<boolean>, deadlineMs = 10_000): Promise<void> {
  const end = Date.now() + deadlineMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met before the deadline");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function rowText(id: string): Promise<string> {
  const [row] = await h.owner<{ t: string }[]>`
    SELECT l::text AS t FROM app.place_lookup l WHERE id = ${id}`;
  return row?.t ?? "";
}

describe("queued place search", () => {
  it("POST queues the search without calling the port; one tick searches once; GET returns done", async () => {
    const spy = new SpyPlaces([...SHRINES]);
    const id = newId();
    const near = { lat: 35.65, lng: 139.7 };
    const reply = await search(alice, { id, query: "  hachiman  ", near });
    expect(reply.status).toBe(202);
    expect(reply.body).toEqual({ id, status: "queued" });
    expect(spy.calls).toEqual([]);

    const queued = await poll(alice, id);
    expect(queued.status).toBe(200);
    expect(queued.body).toEqual({ id, status: "queued" });
    expect(queued.headers.get("Retry-After")).toBe("1");
    expect((await poll(bob, id)).status).toBe(404);

    const runner = runnerFor(h, spy);
    expect(await runner.tick()).toBe(true);
    expect(spy.calls).toEqual([{ method: "search", query: "hachiman", near }]);
    const done = await poll(alice, id);
    expect(done.status).toBe(200);
    expect(done.headers.get("Retry-After")).toBeNull();
    const result = PlaceSearchResult.parse(done.body);
    if (result.status !== "done") throw new Error(`expected done, got ${result.status}`);
    expect(result.candidates).toHaveLength(10);
    for (const candidate of result.candidates ?? []) {
      expect(candidate.attribution).toBe(OSM_ATTRIBUTION);
      expect(candidate.providerRef).toMatch(/^osm:node\/90000\d+$/);
    }
    expect(await runner.tick()).toBe(false);
    expect(spy.calls).toHaveLength(1);
  });

  it("the same search id with a fresh key is 409 and leaves the first lookup alone", async () => {
    const id = newId();
    expect((await search(alice, { id, query: "Senso-ji" })).status).toBe(202);
    const before = await rowText(id);
    const again = await search(alice, { id, query: "Skytree" }, newKey());
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("conflict");
    expect(await rowText(id)).toBe(before);
    expect(await lookupRows(h.owner)).toHaveLength(1);
  });

  it("a blank query is 400 and writes no row", async () => {
    for (const query of ["", "   "]) {
      const reply = await search(alice, { id: newId(), query });
      expect(reply.status).toBe(400);
      expect(reply.body.code).toBe("invalid_request");
    }
    expect(await lookupRows(h.owner)).toEqual([]);
  });

  it.each<PlacesErrorReason>(["rate_limited", "unavailable", "bad_request"])(
    "a port failing with %s gives failed with that reason",
    async (reason) => {
      const spy = new SpyPlaces([...SHRINES]);
      spy.fake.failWith(reason);
      const id = newId();
      await search(alice, { id, query: "hachiman" });
      await runnerFor(h, spy).tick();
      const reply = await poll(alice, id);
      expect(reply.body).toEqual({ id, status: "failed", reason });
      expect(reply.headers.get("Retry-After")).toBeNull();
    },
  );

  it("a running search answers running with Retry-After: 1", async () => {
    const spy = new SpyPlaces([...SHRINES]);
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    const held = spy.hold();
    const tick = runnerFor(h, spy).tick();
    await held.entered;
    const running = await poll(alice, id);
    expect(running.body).toEqual({ id, status: "running" });
    expect(running.headers.get("Retry-After")).toBe("1");
    held.release();
    await tick;
    expect((await poll(alice, id)).body.status).toBe("done");
  });

  it("a row running over 2 minutes is claimed again; after 3 attempts it fails unavailable; old rows go", async () => {
    const spy = new SpyPlaces([...SHRINES]);
    const runner = runnerFor(h, spy);
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    // A runner that claimed it and died.
    await h.owner`UPDATE app.place_lookup
                     SET status = 'running', attempts = 1, started_at = now() - interval '3 minutes'
                   WHERE id = ${id}`;
    // Not yet stale: left alone.
    const fresh = newId();
    await search(alice, { id: fresh, query: "hachiman" });
    await h.owner`UPDATE app.place_lookup SET status = 'running', attempts = 1, started_at = now()
                   WHERE id = ${fresh}`;
    await runner.maintain();
    const [requeued] = (await lookupRows(h.owner)).filter((r) => r.id === id);
    expect(requeued).toMatchObject({ status: "queued", attempts: 1 });
    expect((await lookupRows(h.owner)).find((r) => r.id === fresh)?.status).toBe("running");
    expect(await runner.tick()).toBe(true);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "done",
      attempts: 2,
    });

    const third = newId();
    await search(alice, { id: third, query: "hachiman" });
    await h.owner`UPDATE app.place_lookup
                     SET status = 'running', attempts = 3, started_at = now() - interval '3 minutes'
                   WHERE id = ${third}`;
    await runner.maintain();
    expect((await poll(alice, third)).body).toEqual({
      id: third,
      status: "failed",
      reason: "unavailable",
    });

    const old = newId();
    await search(alice, { id: old, query: "hachiman" });
    await h.owner`UPDATE app.place_lookup SET created_at = now() - interval '25 hours' WHERE id = ${old}`;
    await runner.maintain();
    expect((await lookupRows(h.owner)).map((r) => r.id)).not.toContain(old);
    expect((await poll(alice, old)).status).toBe(404);
  });

  it("a failure storing a found result leaves the row running; past 2 minutes maintenance queues it for a successful retry", async () => {
    const spy = new SpyPlaces([...SHRINES]);
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    // The claim is the runner's first statement and storing the result its second: fail that one once.
    let statements = 0;
    const flaky = new Proxy(h.db, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop);
        if (prop !== "execute" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: unknown[]) => {
          statements += 1;
          if (statements === 2) return Promise.reject(new Error("connection lost"));
          return Reflect.apply(value, target, args);
        };
      },
    });
    const runner = createPlaceLookupRunner({ db: flaky, places: spy, log: quietLog });
    expect(await runner.tick()).toBe(false);
    expect(spy.calls).toHaveLength(1);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "running",
      attempts: 1,
    });
    await runner.maintain();
    expect((await lookupRows(h.owner)).find((r) => r.id === id)?.status).toBe("running");

    await h.owner`UPDATE app.place_lookup SET started_at = started_at - interval '2 minutes 1 second'
                   WHERE id = ${id}`;
    await runner.maintain();
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "queued",
      attempts: 1,
    });
    expect(await runner.tick()).toBe(true);
    expect(spy.calls).toHaveLength(2);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "done",
      attempts: 2,
    });
    expect((await poll(alice, id)).body.status).toBe("done");
  });

  it("a failed search with an unrecognised stored error reads as failed unavailable", async () => {
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    await h.owner`UPDATE app.place_lookup
                     SET status = 'failed', error = 'something_new', finished_at = now()
                   WHERE id = ${id}`;
    const reply = await poll(alice, id);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ id, status: "failed", reason: "unavailable" });
  });

  it("two runners claiming at once never take the same row", async () => {
    const ids = Array.from({ length: 6 }, () => newId());
    for (const [i, id] of ids.entries()) await search(alice, { id, query: `Hachiman Shrine ${i}` });
    const one = new SpyPlaces([...SHRINES]);
    const two = new SpyPlaces([...SHRINES]);
    const r1 = runnerFor(h, one);
    const r2 = runnerFor(h, two);
    // Both hold their first claim at the same time.
    const held1 = one.hold();
    const held2 = two.hold();
    const t1 = r1.tick();
    const t2 = r2.tick();
    await Promise.all([held1.entered, held2.entered]);
    expect(one.calls[0]).not.toEqual(two.calls[0]);
    held1.release();
    held2.release();
    await Promise.all([t1, t2]);
    // Drain the rest from both at once.
    let more = true;
    while (more) {
      const [a, b] = await Promise.all([r1.tick(), r2.tick()]);
      more = a || b;
    }
    const queries = [...one.calls, ...two.calls].map((c) =>
      c.method === "search" ? c.query : c.id,
    );
    expect(queries).toHaveLength(6);
    expect(new Set(queries).size).toBe(6);
    const rows = await lookupRows(h.owner);
    expect(rows.map((r) => [r.status, r.attempts])).toEqual(ids.map(() => ["done", 1]));
  });
  it("started with a provider that never answers, each call times out as a failed attempt until both lookups fail", async () => {
    const silent = silentPlaces();
    const first = newId();
    const second = newId();
    await search(alice, { id: first, query: "hachiman" });
    await search(alice, { id: second, query: "inari" });
    const runner = createPlaceLookupRunner({
      db: h.db,
      places: silent,
      log: quietLog,
      callTimeoutMs: 100,
    });
    runner.start();
    try {
      await until(async () => (await lookupRows(h.owner)).every((row) => row.status === "failed"));
    } finally {
      await runner.stop();
    }
    for (const row of await lookupRows(h.owner)) {
      expect(row).toMatchObject({ status: "failed", error: "unavailable", attempts: 3 });
    }
    expect(silent.calls).toBe(6);
    expect((await poll(alice, first)).body).toEqual({
      id: first,
      status: "failed",
      reason: "unavailable",
    });
  });
});

/* STU-867 AC1 and AC2: a timed-out or shut-down provider call is aborted and leaves no trace. */

const NOMINATIM_URL = "https://search.places.test";
const OVERPASS_URL = "https://details.places.test/api/interpreter";
const noWait = { async wait() {} };

type Stall = "headers" | "body";

/**
 * A fetch double that ignores its signal, the worst case. The first call stalls (before the
 * response headers, or while the body is read) until `release`, then answers with `bodyFor("A")`;
 * every later call answers `bodyFor("B")` at once. `entered` resolves once the adapter is inside
 * the stall (the fetch call, or the body read), and `finished` once A has been fully produced.
 */
function stallingFetch(stall: Stall, bodyFor: (label: "A" | "B") => unknown) {
  const signals: (AbortSignal | undefined)[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let enter: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const json = (label: "A" | "B") =>
    new Response(JSON.stringify(bodyFor(label)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const fn = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signals.push(init?.signal ?? undefined);
    if (signals.length > 1) return json("B");
    if (stall === "headers") {
      enter();
      await gate;
      finish();
      return json("A");
    }
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          await gate;
          controller.enqueue(encoder.encode(JSON.stringify(bodyFor("A"))));
          controller.close();
          finish();
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    // The headers have arrived; the stall is the body read, entered when the adapter calls json().
    const read = response.json.bind(response);
    Object.defineProperty(response, "json", {
      value: () => {
        enter();
        return read();
      },
    });
    return response;
  };
  return { fetch: fn as typeof fetch, signals, release, entered, finished };
}

/** Runs one tick under fake timers and fires the call deadline once the first call is stalled. */
async function tickPastDeadline(runner: { tick(): Promise<boolean> }, entered: Promise<void>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = runner.tick();
    await entered;
    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
    return await first;
  } finally {
    vi.useRealTimers();
  }
}

/** Lets A finish, then yields once so the adapter's continuation would have run. */
async function releaseAndSettle(double: { release(): void; finished: Promise<void> }) {
  double.release();
  await double.finished;
  await new Promise((resolve) => setImmediate(resolve));
}

/** A fetch that never answers and ignores its signal. `entered` resolves on the first call. */
function hangingFetch() {
  const signals: (AbortSignal | undefined)[] = [];
  const entered = deferred();
  const fn = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signals.push(init?.signal ?? undefined);
    entered.resolve();
    return new Promise<Response>(() => undefined);
  };
  return { fetch: fn as typeof fetch, signals, entered: entered.promise };
}

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * The harness db, with `intercept` awaited before each statement. It sees the statement's text,
 * so a test can hold one statement (the claim, a requeue) at a gate or make it fail.
 */
function interceptedDb(intercept: (text: string) => Promise<void>): Harness["db"] {
  return new Proxy(h.db, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (prop !== "execute" || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        const chunks = (args[0] as { queryChunks?: unknown } | undefined)?.queryChunks;
        await intercept(JSON.stringify(chunks ?? ""));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

const isRequeue = (text: string) => text.includes("attempts - 1");
const isClaim = (text: string) => text.includes("SKIP LOCKED") && text.includes("attempts + 1");

const nominatimBody = (label: "A" | "B") => [
  {
    osm_type: "node",
    osm_id: label === "A" ? 111 : 222,
    lat: "35.6",
    lon: "139.7",
    category: "tourism",
    type: "attraction",
    name: "Hachiman",
  },
];

const overpassBody = (ref: string) => (label: "A" | "B") => ({
  elements: [
    {
      type: "node",
      id: Number(ref.slice("osm:node/".length)),
      lat: 35.6,
      lon: 139.7,
      tags: { tourism: "attraction", "name:en": `Version ${label}` },
    },
  ],
});

describe("aborted lookups leave no trace", () => {
  it.each<Stall>(["headers", "body"])(
    "aborted lookups leave no trace: Nominatim, first call stalled before %s",
    async (stall) => {
      const double = stallingFetch(stall, nominatimBody);
      const places = placesFor(
        { PLACES_PROVIDER: "osm", NOMINATIM_BASE_URL: NOMINATIM_URL, OVERPASS_BASE_URL: undefined },
        { fetch: double.fetch, rateLimiter: noWait },
      );
      const runner = createPlaceLookupRunner({ db: h.db, places, log: quietLog });
      const id = newId();
      await search(alice, { id, query: "hachiman" });

      expect(await tickPastDeadline(runner, double.entered)).toBe(true);
      expect(double.signals[0]?.aborted).toBe(true);
      expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
        status: "queued",
        attempts: 1,
      });

      expect(await runner.tick()).toBe(true);
      const done = PlaceSearchResult.parse((await poll(alice, id)).body);
      if (done.status !== "done") throw new Error(`expected done, got ${done.status}`);
      expect((done.candidates ?? []).map((c) => c.providerRef)).toEqual(["osm:node/222"]);

      await releaseAndSettle(double);
      expect((await places.search("hachiman")).map((c) => c.id)).toEqual(["osm:node/222"]);
      expect(double.signals).toHaveLength(2);
    },
  );

  it.each<Stall>(["headers", "body"])(
    "aborted lookups leave no trace: Overpass, first call stalled before %s",
    async (stall) => {
      // Small enough to survive a JSON number round trip.
      const ref = `osm:node/${800_000_000 + Math.floor(Math.random() * 100_000_000)}`;
      const tripId = await h.createTrip(alice, tokyoKyoto());
      await h.apply(alice, tripId, [
        stopAdd({
          place: {
            source: "saved",
            providerRef: ref,
            name: "Hachiman",
            lat: 35.6,
            lng: 139.7,
            kind: "sight",
            attribution: OSM_ATTRIBUTION,
          },
        }),
      ]);
      const double = stallingFetch(stall, overpassBody(ref));
      const places = placesFor(
        { PLACES_PROVIDER: "osm", NOMINATIM_BASE_URL: undefined, OVERPASS_BASE_URL: OVERPASS_URL },
        { fetch: double.fetch, rateLimiter: noWait },
      );
      const runner = createPlaceLookupRunner({ db: h.db, places, log: quietLog });

      expect(await tickPastDeadline(runner, double.entered)).toBe(true);
      expect(double.signals[0]?.aborted).toBe(true);
      expect((await lookupRows(h.owner))[0]).toMatchObject({ status: "queued", attempts: 1 });

      expect(await runner.tick()).toBe(true);
      expect((await lookupRows(h.owner))[0]).toMatchObject({ status: "done", attempts: 2 });

      await releaseAndSettle(double);
      expect((await places.details(ref))?.nameEn).toBe("Version B");
      expect(double.signals).toHaveLength(2);
    },
  );
});

describe("shutdown does not wait on a provider", () => {
  it("shutdown does not wait on a provider: stop aborts the call, and the pool closes only after the requeue", async () => {
    const double = hangingFetch();
    const places = placesFor(
      { PLACES_PROVIDER: "osm", NOMINATIM_BASE_URL: NOMINATIM_URL, OVERPASS_BASE_URL: undefined },
      { fetch: double.fetch, rateLimiter: noWait },
    );
    const requeueEntered = deferred();
    const requeueGate = deferred();
    const runner = createPlaceLookupRunner({
      db: interceptedDb(async (text) => {
        if (!isRequeue(text)) return;
        requeueEntered.resolve();
        await requeueGate.promise;
      }),
      places,
      log: quietLog,
    });
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    runner.start();
    await double.entered;

    const began = Date.now();
    const stopping = runner.stop();
    let stopped = false;
    // What main.ts does next: close the pool, here by reading the row at that moment.
    const poolClosing = stopping.then(async () => {
      stopped = true;
      return (await lookupRows(h.owner)).find((r) => r.id === id);
    });
    await requeueEntered.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(double.signals[0]?.aborted).toBe(true);
    expect(stopped).toBe(false);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)?.status).toBe("running");

    requeueGate.resolve();
    expect(await poolClosing).toMatchObject({ status: "queued", attempts: 0 });
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(double.signals).toHaveLength(1);
  });

  it("a failed requeue makes stop reject after the loops drain, so shutdown reports it", async () => {
    const double = hangingFetch();
    const places = placesFor(
      { PLACES_PROVIDER: "osm", NOMINATIM_BASE_URL: NOMINATIM_URL, OVERPASS_BASE_URL: undefined },
      { fetch: double.fetch, rateLimiter: noWait },
    );
    const logged: unknown[] = [];
    const runner = createPlaceLookupRunner({
      db: interceptedDb(async (text) => {
        if (isRequeue(text)) throw new Error("requeue failed");
      }),
      places,
      log: { error: (...args: unknown[]) => logged.push(args), warn: () => undefined },
    });
    await search(alice, { id: newId(), query: "hachiman" });
    runner.start();
    await double.entered;
    await expect(runner.stop()).rejects.toThrow("requeue failed");
    // Every caller sees the same outcome, later ones included.
    await expect(runner.stop()).rejects.toThrow("requeue failed");
  });

  it("concurrent stop callers share one stop and see the same failure", async () => {
    const double = hangingFetch();
    const places = placesFor(
      { PLACES_PROVIDER: "osm", NOMINATIM_BASE_URL: NOMINATIM_URL, OVERPASS_BASE_URL: undefined },
      { fetch: double.fetch, rateLimiter: noWait },
    );
    const requeueEntered = deferred();
    const requeueGate = deferred();
    const runner = createPlaceLookupRunner({
      db: interceptedDb(async (text) => {
        if (!isRequeue(text)) return;
        requeueEntered.resolve();
        await requeueGate.promise;
        throw new Error("requeue failed");
      }),
      places,
      log: quietLog,
    });
    await search(alice, { id: newId(), query: "hachiman" });
    runner.start();
    await double.entered;
    const first = runner.stop();
    const second = runner.stop();
    await requeueEntered.promise;
    requeueGate.resolve();
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
  });

  it("start while stop is still draining reopens no claims, and the provider is never called", async () => {
    let portCalls = 0;
    const places: Places = {
      search: async () => {
        portCalls += 1;
        return [];
      },
      details: async () => null,
    };
    const claimEntered = deferred();
    const claimGate = deferred();
    let claims = 0;
    const runner = createPlaceLookupRunner({
      db: interceptedDb(async (text) => {
        if (!isClaim(text)) return;
        claims += 1;
        if (claims > 1) return;
        claimEntered.resolve();
        await claimGate.promise;
      }),
      places,
      log: quietLog,
    });
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    // A direct tick holds its claim open while the runner is stopped and started again.
    const held = runner.tick();
    await claimEntered.promise;
    const stopping = runner.stop();
    runner.start();
    claimGate.resolve();
    await stopping;
    await held;
    expect(claims).toBe(1);
    expect(portCalls).toBe(0);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "queued",
      attempts: 0,
    });
  });

  it("stop while a claim is in flight calls the port for nothing, even one that answers at once, and queues the row again", async () => {
    let portCalls = 0;
    const places: Places = {
      search: async () => {
        portCalls += 1;
        return [];
      },
      details: async () => null,
    };
    const claimEntered = deferred();
    const claimGate = deferred();
    let gated = false;
    const runner = createPlaceLookupRunner({
      db: interceptedDb(async (text) => {
        if (!isClaim(text) || gated) return;
        gated = true;
        claimEntered.resolve();
        await claimGate.promise;
      }),
      places,
      log: quietLog,
    });
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    runner.start();
    await claimEntered.promise;
    const stopping = runner.stop();
    claimGate.resolve();
    await stopping;
    expect(portCalls).toBe(0);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "queued",
      attempts: 0,
    });
  });

  it("a port that rejects when its signal aborts does not turn a timeout into a failure", async () => {
    const entered = deferred();
    const places: Places = {
      search: (_query, _near, signal) =>
        new Promise((_, reject) => {
          entered.resolve();
          signal?.addEventListener("abort", () =>
            reject(new PlacesError("unavailable", "aborted")),
          );
        }),
      details: async () => null,
    };
    const runner = createPlaceLookupRunner({ db: h.db, places, log: quietLog });
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    expect(await tickPastDeadline(runner, entered.promise)).toBe(true);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "queued",
      attempts: 1,
      error: null,
    });
  });

  it("a port that throws synchronously leaves no armed timer and no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const logged: unknown[] = [];
    const places: Places = {
      search: () => {
        throw new Error("boom");
      },
      details: async () => null,
    };
    const runner = createPlaceLookupRunner({
      db: h.db,
      places,
      log: { error: (...args: unknown[]) => logged.push(args), warn: () => undefined },
    });
    await search(alice, { id: newId(), query: "hachiman" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await runner.tick()).toBe(true);
      // The deadline timer is gone before any time passes.
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandled);
    }
    expect(logged).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });

  it("stop waits for every in-flight tick, and a tick after stop claims nothing", async () => {
    const double = hangingFetch();
    const places = placesFor(
      { PLACES_PROVIDER: "osm", NOMINATIM_BASE_URL: NOMINATIM_URL, OVERPASS_BASE_URL: undefined },
      { fetch: double.fetch, rateLimiter: noWait },
    );
    const firstHeld = deferred();
    const otherDone = deferred();
    let held = false;
    const runner = createPlaceLookupRunner({
      db: interceptedDb(async (text) => {
        if (!isRequeue(text)) return;
        if (!held) {
          held = true;
          await firstHeld.promise;
          return;
        }
        otherDone.resolve();
      }),
      places,
      log: quietLog,
    });
    const ids = [newId(), newId()];
    await search(alice, { id: ids[0] as string, query: "one" });
    await search(alice, { id: ids[1] as string, query: "two" });
    const ticks = [runner.tick(), runner.tick()];
    // Both claims are in their port calls once two fetches have started.
    while (double.signals.length < 2) await new Promise((resolve) => setImmediate(resolve));

    const stopping = runner.stop();
    let stopped = false;
    stopping.then(() => {
      stopped = true;
    });
    // The first tick's requeue is held, so the one that finishes is the other tick.
    await otherDone.promise;
    await Promise.race(ticks);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    firstHeld.resolve();
    await stopping;
    // Right after stop resolves, with no other wait: both rows are already queued again.
    expect((await lookupRows(h.owner)).map((r) => [r.status, r.attempts])).toEqual([
      ["queued", 0],
      ["queued", 0],
    ]);
    await Promise.all(ticks);

    const callsBefore = double.signals.length;
    expect(await runner.tick()).toBe(false);
    expect(double.signals).toHaveLength(callsBefore);
    expect((await lookupRows(h.owner)).map((r) => [r.status, r.attempts])).toEqual([
      ["queued", 0],
      ["queued", 0],
    ]);
  });

  it("stop before start is harmless, and a stopped runner stays stopped", async () => {
    const spy = new SpyPlaces([...SHRINES]);
    const runner = createPlaceLookupRunner({ db: h.db, places: spy, log: quietLog });
    await runner.stop();
    await runner.stop();
    const id = newId();
    await search(alice, { id, query: "hachiman" });
    runner.start();
    expect(await runner.tick()).toBe(false);
    await runner.stop();
    expect(spy.calls).toEqual([]);
    expect((await lookupRows(h.owner)).find((r) => r.id === id)).toMatchObject({
      status: "queued",
      attempts: 0,
    });
  });
});
