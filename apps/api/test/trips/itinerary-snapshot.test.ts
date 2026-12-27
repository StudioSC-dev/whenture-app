import { connect, createServer, type Server, Socket } from "node:net";
import type { ItineraryResponse } from "@whenture/contracts";
import { createDb, type Db } from "@whenture/db";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { applyTripChanges } from "../../src/features/trips/service/index.ts";
import { ownerSql } from "../helpers.ts";
import {
  dataQueries,
  type Harness,
  harness,
  newId,
  type Reply,
  stopAdd,
  type TestUser,
  tokyoKyoto,
} from "./harness.ts";

/* AC3: itinerary read, every part from one snapshot. */

let h: Harness;
let alice: TestUser;
/** A second login, so changes can commit while itinerary reads run. */
let other: Db;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
  other = createDb(inject("db").apiUrl, { role: "api", max: 1 });
});

afterAll(async () => {
  await other.$client.end({ timeout: 5 });
  await h.close();
});

/** `YYYY-MM-DD`, `days` after `date`. */
function plusDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** Records every unhandled rejection and uncaught exception until `stop` is called. */
function recordUncaught() {
  const seen: unknown[] = [];
  const record = (error: unknown) => {
    seen.push(error);
  };
  process.on("unhandledRejection", record);
  process.on("uncaughtException", record);
  return {
    seen,
    stop() {
      process.off("unhandledRejection", record);
      process.off("uncaughtException", record);
    },
  };
}

/** `promise`, or "hung" when it has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "hung"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<"hung">((resolve) => {
    timer = setTimeout(() => resolve("hung"), ms);
  });
  try {
    return await Promise.race([promise, hung]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An app on a ONE-connection pool with a trip holding one stop, plus `backend()`, the server
 * process id behind that connection, so a test can end exactly that backend mid-request.
 */
async function onePool(url: string) {
  const db = createDb(url, { role: "api", max: 1 });
  let app: Harness | undefined;
  const close = async () => {
    try {
      await app?.close();
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  };
  try {
    app = harness({ db });
    const user = await app.user();
    const tripId = await app.createTrip(user, tokyoKyoto());
    const first = newId();
    await app.apply(user, tripId, [stopAdd({ id: first, title: "Before" })]);
    return {
      app,
      user,
      tripId,
      first,
      async backend() {
        const [row] = await db.$client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        if (row === undefined) throw new Error("no backend pid");
        return row.pid;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Holds `app.leg` in ACCESS EXCLUSIVE mode, so an itinerary read waits inside its one statement
 * until `release`. `waiting(pid)` resolves once that backend waits on the lock.
 */
async function holdLegTable() {
  // Its own connection: the harness's owner pool has one, and `waiting` polls through it.
  const locker = ownerSql(inject("db").ownerUrl);
  await locker`BEGIN`;
  await locker`LOCK TABLE app.leg IN ACCESS EXCLUSIVE MODE`;
  let held = true;
  return {
    async waiting(pid: number) {
      for (let i = 0; i < 100; i++) {
        const [row] = await h.owner<{ wait: string | null }[]>`
          SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${pid}`;
        if (row?.wait === "Lock") return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`backend ${pid} never waited on the lock`);
    },
    async release() {
      if (!held) return;
      held = false;
      await locker`ROLLBACK`;
      await locker.end({ timeout: 5 });
    },
  };
}

/** The type letters of the complete Postgres messages in `bytes`, in order. */
function messageTypes(bytes: Buffer): string[] {
  const types: string[] = [];
  for (let at = 0; at + 5 <= bytes.length; ) {
    const end = at + 1 + bytes.readUInt32BE(at + 1);
    if (end > bytes.length) break;
    types.push(String.fromCharCode(bytes[at] ?? 0));
    at = end;
  }
  return types;
}

/** Sees the bytes a relayed connection carries, just before they are passed on. */
type Tap = {
  sent?: (bytes: Buffer, client: Socket) => void;
  received?: (bytes: Buffer, client: Socket) => void;
};

/** A TCP relay to Postgres whose open connections a test can reset, as a network fault would. */
async function relay(target: URL, tap: Tap = {}) {
  const clients = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    clients.add(client);
    const end = () => {
      clients.delete(client);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", end).on("close", end);
    upstream.on("error", end).on("close", end);
    client.on("data", (bytes: Buffer) => tap.sent?.(bytes, client));
    upstream.on("data", (bytes: Buffer) => tap.received?.(bytes, client));
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no relay port");
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    /** Sends a TCP reset to every connected client: its socket fails with ECONNRESET. */
    reset() {
      for (const client of clients) client.resetAndDestroy();
    },
    async close() {
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** An IPv4 address without the IPv6 prefix a dual-stack socket reports it with. */
function plainAddress(address: string | undefined): string | undefined {
  return address?.replace(/^::ffff:/i, "");
}

/**
 * A relay that, once armed, breaks the driver's connection between the server describing the
 * itinerary statement (ParameterDescription) and the driver sending its values (Bind).
 *
 * postgres.js queues the Bind with setImmediate while it reads the description, and Node reports
 * a socket's "close" after the running round of immediates. So the description has to be read
 * inside such a round: the Bind then waits for the next one and the close comes first. The test
 * arranges that with the public API of the driver's own socket: pause it before the server can
 * answer, resume it in an immediate once the description has arrived, and reset it as soon as the
 * driver has read that. Every step waits for the one before it; nothing depends on timing.
 */
async function relayBreakingBeforeBind(target: URL) {
  let state: "idle" | "armed" | "answering" | "described" = "idle";
  let sent = Buffer.alloc(0);
  let received = Buffer.alloc(0);

  const driverSocket = (client: Socket) => {
    // The other end of `client`'s connection: both addresses and both ports, swapped.
    const socket = connects.mock.contexts.find(
      (s) =>
        s instanceof Socket &&
        !s.destroyed &&
        s.localPort === client.remotePort &&
        s.remotePort === client.localPort &&
        plainAddress(s.localAddress) === plainAddress(client.remoteAddress) &&
        plainAddress(s.remoteAddress) === plainAddress(client.localAddress),
    );
    if (!(socket instanceof Socket)) throw new Error("the driver's socket was not found");
    return socket;
  };
  const breakOnceArrived = (socket: Socket, client: Socket) => {
    if (socket.destroyed) return;
    if (socket.bytesRead < client.bytesWritten) {
      setImmediate(breakOnceArrived, socket, client);
      return;
    }
    // Added after the driver's own listener, so it runs when the driver has read the same bytes.
    socket.on("data", () => {
      if (socket.readableLength > 0) return;
      socket.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    });
    socket.resume();
  };

  const network = await relay(target, {
    sent(bytes, client) {
      if (state === "idle") return;
      sent = Buffer.concat([sent, bytes]);
      if (state !== "armed" || !sent.includes("app.trip_city")) return;
      state = "answering";
      driverSocket(client).pause();
    },
    received(bytes, client) {
      if (state !== "answering") return;
      received = Buffer.concat([received, bytes]);
      if (!messageTypes(received).includes("T")) return;
      state = "described";
      setImmediate(breakOnceArrived, driverSocket(client), client);
    },
  });
  // Only to find the driver's socket; every call goes through. Nothing connects before `url` is out.
  const connects = vi.spyOn(Socket.prototype, "connect");
  return {
    url: network.url,
    arm() {
      state = "armed";
      sent = Buffer.alloc(0);
    },
    /** Message types: the driver's since `arm`, the server's since the itinerary statement. */
    messages: () => ({ driver: messageTypes(sent), server: messageTypes(received) }),
    async close() {
      connects.mockRestore();
      await network.close();
    },
  };
}

/** The API's answer to a database failure: a plain 500 problem. */
function expectInternal(reply: Reply | "hung") {
  expect(reply).not.toBe("hung");
  if (reply === "hung") return;
  expect(reply.status).toBe(500);
  expect(reply.headers.get("content-type")).toContain("application/problem+json");
  expect(reply.body.code).toBe("internal");
}

describe("itinerary read", () => {
  it("reads the trip, its cities, days, stops and legs in one statement, with no transaction", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    await h.apply(alice, tripId, [stopAdd({ title: "One" })]);
    h.resetQueries();
    expect((await h.call(alice, "GET", `/v1/trips/${tripId}`)).status).toBe(200);
    expect(dataQueries(h.queries)).toEqual(h.queries);
    const reads = h.queries.filter((q) => /app\.(trip_day|trip_city|leg)|"stop"/.test(q));
    expect(reads).toHaveLength(1);
    for (const part of ["app.trip_city", "app.trip_day", '"app"."stop"', "app.leg"]) {
      expect(reads[0]).toContain(part);
    }
  });

  it("changes committing while reads run never give a mixed itinerary", async () => {
    // Each change extends the trip by one date and adds a stop on it, in one commit. A read that
    // took the trip from one commit and the stops from another would break the counts below.
    const plan = tokyoKyoto();
    const tripId = await h.createTrip(alice, plan);
    await h.apply(alice, tripId, [stopAdd({ title: "Before" })]);
    const start = await h.itinerary(alice, tripId);
    const changes = 25;

    let writing = true;
    const writes = (async () => {
      try {
        for (let k = 1; k <= changes; k++) {
          const date = plusDays(plan.endDate, k);
          await other.transaction(async (tx) => {
            await applyTripChanges(tx, { userId: alice.id, origin: "api" }, tripId, [
              { type: "trip.update", endDate: date },
              stopAdd({ date, title: `Added ${k}` }),
            ]);
          });
        }
      } finally {
        writing = false;
      }
    })();
    const seen: ItineraryResponse[] = [];
    const reader = async () => {
      while (writing) seen.push(await h.itinerary(alice, tripId));
    };
    await Promise.all([writes, reader(), reader(), reader()]);
    seen.push(await h.itinerary(alice, tripId));

    const states = new Set<number>();
    for (const read of seen) {
      const k = read.trip.version - start.trip.version;
      states.add(k);
      expect(read.trip.endDate).toBe(plusDays(plan.endDate, k));
      expect(read.days).toHaveLength(start.days.length + k);
      expect(read.stops).toHaveLength(1 + k);
      const dates = new Set(read.days.map((d) => d.date));
      for (const stop of read.stops) expect(dates.has(stop.date ?? "")).toBe(true);
    }
    // The reads overlapped the writes: they saw states between the first and the last.
    expect(states.size).toBeGreaterThan(2);
    expect(Math.max(...states)).toBe(changes);
  });

  it("every read, found or not, leaves no transaction open on its pooled connection", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const bob = await h.user();
    expect((await h.call(alice, "GET", `/v1/trips/${tripId}`)).status).toBe(200);
    expect((await h.call(alice, "GET", `/v1/trips/${newId()}`)).status).toBe(404);
    expect((await h.call(bob, "GET", `/v1/trips/${tripId}`)).status).toBe(404);
    const [pool] = await h.owner<{ all: number; open: number }[]>`
      SELECT count(*)::int AS all,
             (count(*) FILTER (WHERE state LIKE 'idle in transaction%'))::int AS open
        FROM pg_stat_activity WHERE application_name = 'whenture-api'`;
    expect(pool?.all).toBeGreaterThan(0);
    expect(pool?.open).toBe(0);
    // The pool still writes: no connection came back stuck in a read-only transaction.
    for (let i = 0; i < 6; i++) {
      await h.apply(alice, tripId, [{ type: "trip.update", title: `Write ${i}` }]);
    }
    expect((await h.itinerary(alice, tripId)).trip.title).toBe("Write 5");
  });

  it("a backend the server ends mid-read gives a 500, nothing uncaught, and the same one-connection pool keeps serving reads", async () => {
    const one = await onePool(inject("db").apiUrl);
    const uncaught = recordUncaught();
    const lock = await holdLegTable();
    try {
      const pid = await one.backend();
      const pending = one.app.call(one.user, "GET", `/v1/trips/${one.tripId}`);
      await lock.waiting(pid);
      const [ended] = await h.owner<{ ok: boolean }[]>`SELECT pg_terminate_backend(${pid}) AS ok`;
      expect(ended?.ok).toBe(true);
      expectInternal(await within(pending, 5_000));
      await lock.release();

      // postgres.js (3.4.9 and 3.4.10) keeps the server's "terminating connection" error after
      // the socket closes and fails the first statement on the reopened connection with it, on
      // any route. So the first request after may be a 500; none hangs, and the rest succeed.
      const replies: (Reply | "hung")[] = [];
      for (let i = 0; i < 4; i++) {
        replies.push(await within(one.app.call(one.user, "GET", `/v1/trips/${one.tripId}`), 5_000));
      }
      const [first, ...rest] = replies;
      if (first !== "hung" && first?.status !== 200) expectInternal(first ?? "hung");
      else expect(first).not.toBe("hung");
      for (const reply of rest) {
        expect(reply).not.toBe("hung");
        if (reply !== "hung") {
          expect(reply.status).toBe(200);
          expect((reply.body.stops as { id: string }[]).map((s) => s.id)).toEqual([one.first]);
        }
      }
      expect(await one.backend()).not.toBe(pid);
      // Time for a stray write on the closed socket to surface.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(uncaught.seen).toEqual([]);
    } finally {
      await lock.release();
      uncaught.stop();
      await one.close();
    }
  });

  it("a socket error mid-read settles the request within seconds, and the pool recovers", async () => {
    const network = await relay(new URL(inject("db").apiUrl));
    try {
      const one = await onePool(network.url);
      const uncaught = recordUncaught();
      const lock = await holdLegTable();
      try {
        const pid = await one.backend();
        const pending = one.app.call(one.user, "GET", `/v1/trips/${one.tripId}`);
        await lock.waiting(pid);
        network.reset();
        expectInternal(await within(pending, 5_000));
        await lock.release();

        const next = await within(one.app.itinerary(one.user, one.tripId), 5_000);
        expect(next).not.toBe("hung");
        if (next !== "hung") expect(next.stops.map((s) => s.id)).toEqual([one.first]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(uncaught.seen).toEqual([]);
      } finally {
        await lock.release();
        uncaught.stop();
        await one.close();
      }
    } finally {
      await network.close();
    }
  });

  it("a connection reset before the itinerary's values are sent settles the request, and the next request succeeds", async () => {
    const network = await relayBreakingBeforeBind(new URL(inject("db").apiUrl));
    try {
      const one = await onePool(network.url);
      const uncaught = recordUncaught();
      try {
        const pid = await one.backend();
        network.arm();
        expectInternal(
          await within(one.app.call(one.user, "GET", `/v1/trips/${one.tripId}`), 5_000),
        );
        // The fault hit its point: the statement was described, and no Bind (B) was ever sent.
        const { driver, server } = network.messages();
        expect(server).toEqual(["1", "t", "T"]);
        expect(driver.slice(-3)).toEqual(["P", "D", "H"]);

        const next = await within(one.app.itinerary(one.user, one.tripId), 5_000);
        expect(next).not.toBe("hung");
        if (next !== "hung") expect(next.stops.map((s) => s.id)).toEqual([one.first]);
        expect(await one.backend()).not.toBe(pid);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(uncaught.seen).toEqual([]);
      } finally {
        uncaught.stop();
        await one.close();
      }
    } finally {
      await network.close();
    }
  });
});
