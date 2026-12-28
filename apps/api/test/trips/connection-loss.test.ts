import { OpenAPIHono } from "@hono/zod-openapi";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { FeatureRoutes } from "../../src/features/flags.ts";
import type { ApiEnv } from "../../src/types.ts";
import {
  backendState,
  expectInternal,
  holdTable,
  messageTypes,
  onePool,
  recordUncaught,
  relay,
  type Tap,
  trackSockets,
  until,
  within,
} from "./connection-faults.ts";
import { type Harness, harness, newKey, type Reply, tripState } from "./harness.ts";

/*
 * Losing the database connection, through the routes, on a pool of ONE connection: a request the
 * loss interrupts gets a 500, the requests after it work, and no write runs twice. Every scenario
 * proves that its fault hit the intended point, and that nothing was uncaught.
 */

let h: Harness;

beforeAll(() => {
  h = harness();
});

afterAll(async () => {
  await h.close();
});

const apiUrl = () => inject("db").apiUrl;
const SETTLES_MS = 5_000;

type Pool = Awaited<ReturnType<typeof onePool>>;
type Network = Awaited<ReturnType<typeof relay>>;

const readList = (one: Pool) => within(one.app.call(one.user, "GET", "/v1/trips"), SETTLES_MS);
const readTrip = (one: Pool) =>
  within(one.app.call(one.user, "GET", `/v1/trips/${one.tripId}`), SETTLES_MS);

/**
 * A read whose statement carries no values, which no real route has. It matters here: postgres.js
 * lets a later statement join such a one on its connection, but not one that carries values.
 */
const LEG_COUNT = "/v1/test-reads/leg-count";
const legCount: FeatureRoutes["comments"] = (deps) => {
  const router = new OpenAPIHono<ApiEnv>();
  router.get(LEG_COUNT, async (c) => {
    const [row] = await deps.db.execute(sql`SELECT count(*)::int AS n FROM app.leg`);
    return c.json({ n: row?.n });
  });
  return router;
};

/** A reply as `{ status, body }`, so one assertion covers both, and a hang shows as one. */
const seen = (reply: Reply | "hung") =>
  reply === "hung" ? "hung" : { status: reply.status, body: reply.body };

/** Both reads' answers before the fault: each a 200 with what `onePool` seeded. */
async function expectedReads(one: Pool) {
  const list = seen(await readList(one));
  expect(list).toMatchObject({
    status: 200,
    body: { trips: [{ id: one.tripId, title: "Trip" }] },
  });
  const trip = seen(await readTrip(one));
  expect(trip).toMatchObject({
    status: 200,
    body: { stops: [{ id: one.first, title: "Before" }] },
  });
  return { list, trip };
}

/** Time for a stray write on the closed socket to surface, then nothing may have been uncaught. */
async function expectNothingUncaught(uncaught: ReturnType<typeof recordUncaught>) {
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(uncaught.seen).toEqual([]);
}

/** Runs `scenario` on a one-connection app behind a relay, and closes everything whatever happens. */
async function behindRelay(
  scenario: (
    one: Pool,
    network: Network,
    uncaught: ReturnType<typeof recordUncaught>,
  ) => Promise<void>,
  options: { tap?: Tap } & Parameters<typeof onePool>[1] = {},
) {
  const network = await relay(new URL(apiUrl()), options.tap);
  try {
    const one = await onePool(network.url, options);
    const uncaught = recordUncaught();
    try {
      await scenario(one, network, uncaught);
    } finally {
      uncaught.stop();
      await one.close();
    }
  } finally {
    await network.close();
  }
}

describe("a pool of one connection", () => {
  it("opens one connection, for reads of enum columns too", async () => {
    await behindRelay(async (one, network, uncaught) => {
      await expectedReads(one);
      expect(network.opened()).toBe(1);
      await expectNothingUncaught(uncaught);
    });
  });
});

describe("next request after terminate succeeds", () => {
  // The itinerary's case is in itinerary-snapshot.test.ts.
  it("the trip list: the interrupted read is a 500, and the first read after it is a 200", async () => {
    const one = await onePool(apiUrl());
    const uncaught = recordUncaught();
    let lock: Awaited<ReturnType<typeof holdTable>> | undefined;
    try {
      const expected = await expectedReads(one);
      const pid = await one.backend();
      lock = await holdTable(h.owner, "app.trip");
      const interrupted = one.app.call(one.user, "GET", "/v1/trips");
      await lock.waiting(pid);
      const [ended] = await h.owner<{ ok: boolean }[]>`SELECT pg_terminate_backend(${pid}) AS ok`;
      expect(ended?.ok).toBe(true);
      expectInternal(await within(interrupted, SETTLES_MS));
      await lock.release();

      expect(seen(await readList(one))).toEqual(expected.list);
      expect(await one.backend()).not.toBe(pid);
      await expectNothingUncaught(uncaught);
    } finally {
      await lock?.release();
      uncaught.stop();
      await one.close();
    }
  });
});

describe("a connection ended while idle costs nothing", () => {
  it("the first read after the pool's socket closed is a 200", async () => {
    const sockets = trackSockets();
    let fromServer = Buffer.alloc(0);
    try {
      await behindRelay(
        async (one, network, uncaught) => {
          const expected = await expectedReads(one);
          const pid = await one.backend();
          await until(
            "the backend is idle",
            async () => (await backendState(h.owner, pid)) === "idle",
          );
          const socket = sockets.of(network.client());
          const closed = new Promise<"closed">((resolve) => {
            socket.once("close", () => resolve("closed"));
          });
          fromServer = Buffer.alloc(0);
          const [ended] = await h.owner<{ ok: boolean }[]>`
            SELECT pg_terminate_backend(${pid}) AS ok`;
          expect(ended?.ok).toBe(true);
          expect(await within(closed, SETTLES_MS)).toBe("closed");
          // Idle when it ended: all the server sent was its goodbye, an error (E) and no answer.
          expect(messageTypes(fromServer)).toEqual(["E"]);
          expect(fromServer.toString("latin1")).toContain("57P01");

          expect(seen(await readTrip(one))).toEqual(expected.trip);
          expect(await one.backend()).not.toBe(pid);
          await expectNothingUncaught(uncaught);
        },
        {
          tap: {
            received(message) {
              fromServer = Buffer.concat([fromServer, message]);
              return undefined;
            },
          },
        },
      );
    } finally {
      sockets.restore();
    }
  });
});

describe("a request during a broken connection settles", () => {
  /*
   * Node reports a reset socket's "error" first and its "close" a phase of the event loop later.
   * A request started from the "error" reaches its first statement before the "close", with no
   * timing involved. `events` records the order: the driver's own "error" handling, then this
   * test's; the driver dispatching the request's statement ("submitted"); a connection taking a
   * statement ("assigned", with whose backend); the socket's "close". `unsafe` only builds a
   * statement: the driver dispatches it later, by calling the statement's `handler`, and sets its
   * `state` to the backend of the connection that takes it, even if it never sends it. Those two
   * are what is recorded.
   *
   * `active` is the path of the read that is running when the reset comes, or null for an idle
   * connection.
   */
  async function scenario(active: ((one: Pool) => string) | null) {
    const sockets = trackSockets();
    const events: string[] = [];
    let broken = false;
    try {
      await behindRelay(
        async (one, network, uncaught) => {
          const expected = await expectedReads(one);
          const pid = await one.backend();
          const lock = active === null ? null : await holdTable(h.owner, "app.leg");
          const submit = one.db.$client.unsafe;
          one.db.$client.unsafe = new Proxy(submit, {
            apply(target, self, args) {
              const statement = Reflect.apply(target, self, args);
              const dispatched = statement as unknown as {
                handler: (q: unknown) => void;
                state: { pid: number | null } | null;
              };
              let { state } = dispatched;
              Object.defineProperty(dispatched, "state", {
                get: () => state,
                set(backend: typeof state) {
                  state = backend;
                  if (!broken || backend === null) return;
                  events.push(`assigned to the ${backend.pid === pid ? "lost" : "new"} backend`);
                },
              });
              dispatched.handler = new Proxy(dispatched.handler, {
                apply(handler, owner, queries) {
                  if (broken) events.push("submitted");
                  return Reflect.apply(handler, owner, queries);
                },
              });
              return statement;
            },
          });
          try {
            let interrupted: Promise<Reply | "hung"> | undefined;
            if (active === null || lock === null) {
              await until(
                "the backend is idle",
                async () => (await backendState(h.owner, pid)) === "idle",
              );
            } else {
              const read = one.app.call(one.user, "GET", active(one));
              await lock.waiting(pid);
              interrupted = within(read, SETTLES_MS);
            }
            const socket = sockets.of(network.client());
            const later = new Promise<Reply | "hung">((resolve, reject) => {
              socket.once("error", (error) => {
                broken = true;
                events.push(`error ${(error as NodeJS.ErrnoException).code}`);
                readTrip(one).then(resolve, reject);
              });
            });
            socket.once("close", () => events.push("close"));
            network.reset();

            if (lock !== null) {
              expectInternal((await interrupted) ?? "hung");
              await lock.release();
            }
            const reply = await later;
            // The later request's statement went in after the error and before the close, and the
            // driver did not give it to the connection that was failing.
            expect(events.slice(0, events.indexOf("close") + 1)).toEqual([
              "error ECONNRESET",
              "submitted",
              "close",
            ]);
            if (reply !== "hung" && reply.status === 200) {
              expect(seen(reply)).toEqual(expected.trip);
            } else {
              expectInternal(reply);
            }
            for (let i = 0; i < 5; i++) {
              expect(seen(await readTrip(one))).toEqual(expected.trip);
              expect(seen(await readList(one))).toEqual(expected.list);
            }
            expect(events).not.toContain("assigned to the lost backend");
            // The probe works: it saw the follow-ups' statements taken by the new connection.
            expect(events).toContain("assigned to the new backend");
            expect(await one.backend()).not.toBe(pid);
            await expectNothingUncaught(uncaught);
          } finally {
            one.db.$client.unsafe = submit;
            await lock?.release();
          }
        },
        { testRoutes: legCount },
      );
    } finally {
      sockets.restore();
    }
  }

  it("(a) reset during an active database read: the itinerary", async () => {
    await scenario((one) => `/v1/trips/${one.tripId}`);
  });

  it("(a) reset during an active database read: a statement with no values", async () => {
    await scenario(() => LEG_COUNT);
  });

  it("(b) reset while idle", async () => {
    await scenario(null);
  });
});

describe("no write runs twice", () => {
  /** The trip's rows, and the stored answers: how many, and how many of those completed. */
  async function stored(one: Pool) {
    const [keys] = await h.owner<{ all: number; completed: number }[]>`
      SELECT count(*)::int AS all,
             (count(*) FILTER (WHERE status = 200 AND response IS NOT NULL))::int AS completed
        FROM app.idempotency_key
       WHERE user_id = ${one.user.id} AND key <> ALL(${seedKeys})`;
    return { trip: await tripState(h.owner, one.tripId), keys };
  }
  /** The keys the seed requests used. */
  let seedKeys: string[] = [];
  const rememberSeedKeys = async (one: Pool) => {
    const rows = await h.owner<{ key: string }[]>`
      SELECT key FROM app.idempotency_key WHERE user_id = ${one.user.id}`;
    seedKeys = rows.map((r) => r.key);
  };
  const change = [{ type: "trip.update", title: "Changed once" }];

  it("(a) cut before the change is forwarded: nothing is committed, and the retry applies it once", async () => {
    let state: "idle" | "armed" | "cut" = "idle";
    let forwarded = Buffer.alloc(0);
    let answered = Buffer.alloc(0);
    await behindRelay(
      async (one, _network, uncaught) => {
        await rememberSeedKeys(one);
        const before = await stored(one);
        const pid = await one.backend();
        const key = newKey();
        state = "armed";
        expectInternal(await within(one.app.change(one.user, one.tripId, change, key), SETTLES_MS));
        // The cut hit its point: the key's row went in and was answered, in an open transaction,
        // and Postgres got neither the change nor a commit.
        expect(state).toBe("cut");
        const statements = forwarded.toString("latin1");
        expect(statements).toMatch(/begin/i);
        expect(statements).toContain("INSERT INTO app.idempotency_key");
        expect(statements).not.toContain("UPDATE app.trip");
        expect(statements).not.toMatch(/commit/i);
        expect(answered.toString("latin1")).toContain("INSERT 0 1");
        expect(answered.toString("latin1")).not.toContain("COMMIT");
        await until("the backend is gone", async () => (await backendState(h.owner, pid)) === null);
        expect(await stored(one)).toEqual(before);

        const retry = await within(one.app.change(one.user, one.tripId, change, key), SETTLES_MS);
        if (retry === "hung") throw new Error("the retry hung");
        expect(retry.status).toBe(200);
        expect(retry.headers.get("Idempotent-Replayed")).toBeNull();
        const after = await stored(one);
        expect(after.trip.version).toBe(Number(before.trip.version) + 1);
        expect(after.keys).toEqual({ all: 1, completed: 1 });
        expect((await one.app.itinerary(one.user, one.tripId)).trip.title).toBe("Changed once");
        await expectNothingUncaught(uncaught);
      },
      {
        tap: {
          sent(message, client) {
            if (state !== "armed") return undefined;
            if (message.includes("UPDATE app.trip")) {
              state = "cut";
              client.resetAndDestroy();
              return false;
            }
            forwarded = Buffer.concat([forwarded, message]);
            return undefined;
          },
          received(message) {
            if (state === "armed") answered = Buffer.concat([answered, message]);
            return undefined;
          },
        },
      },
    );
  });

  it("(b) cut after Postgres committed, before its reply arrives: the retry replays the stored answer", async () => {
    let state: "idle" | "armed" | "committed" = "idle";
    let keptBack = Buffer.alloc(0);
    let committed = () => {};
    const commitReplied = new Promise<"committed">((resolve) => {
      committed = () => resolve("committed");
    });
    await behindRelay(
      async (one, network, uncaught) => {
        await rememberSeedKeys(one);
        const before = await stored(one);
        const key = newKey();
        state = "armed";
        const interrupted = one.app.change(one.user, one.tripId, change, key);
        let settled = false;
        void interrupted.then(() => {
          settled = true;
        });
        expect(await within(commitReplied, SETTLES_MS)).toBe("committed");
        // Postgres answered COMMIT, another session sees the change, and the client still waits.
        expect(messageTypes(keptBack)).toEqual(["C", "Z"]);
        const after = await stored(one);
        expect(after.trip.version).toBe(Number(before.trip.version) + 1);
        expect(after.keys).toEqual({ all: 1, completed: 1 });
        expect(settled).toBe(false);
        state = "idle";
        network.reset();
        expectInternal(await within(interrupted, SETTLES_MS));

        const retry = await within(one.app.change(one.user, one.tripId, change, key), SETTLES_MS);
        if (retry === "hung") throw new Error("the retry hung");
        const [row] = await h.owner<{ response: unknown }[]>`
          SELECT response FROM app.idempotency_key
           WHERE user_id = ${one.user.id} AND key = ${key}`;
        expect(seen(retry)).toEqual({ status: 200, body: row?.response });
        expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
        expect(await stored(one)).toEqual(after);
        await expectNothingUncaught(uncaught);
      },
      {
        tap: {
          received(message) {
            if (state === "idle") return undefined;
            if (state === "armed") {
              // Postgres answers a commit with the tag COMMIT, whatever form the statement took.
              if (!message.includes("COMMIT\0")) return undefined;
              state = "committed";
            }
            keptBack = Buffer.concat([keptBack, message]);
            // The whole answer is here once the server is ready again (Z).
            if (messageTypes(message)[0] === "Z") committed();
            return false;
          },
        },
      },
    );
  });
});
