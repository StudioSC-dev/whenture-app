import type { Socket } from "node:net";
import type { ItineraryResponse } from "@whenture/contracts";
import { createDb, type Db } from "@whenture/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { applyTripChanges } from "../../src/features/trips/service/index.ts";
import {
  expectInternal,
  holdLegTable,
  messageTypes,
  onePool,
  recordUncaught,
  relay,
  trackSockets,
  within,
} from "./connection-faults.ts";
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
      sockets.of(client).pause();
    },
    received(bytes, client) {
      if (state !== "answering") return;
      received = Buffer.concat([received, bytes]);
      if (!messageTypes(received).includes("T")) return;
      state = "described";
      setImmediate(breakOnceArrived, sockets.of(client), client);
    },
  });
  // Nothing connects before `url` is out.
  const sockets = trackSockets();
  return {
    url: network.url,
    arm() {
      state = "armed";
      sent = Buffer.alloc(0);
    },
    /** Message types: the driver's since `arm`, the server's since the itinerary statement. */
    messages: () => ({ driver: messageTypes(sent), server: messageTypes(received) }),
    async close() {
      sockets.restore();
      await network.close();
    },
  };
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
    const lock = await holdLegTable(h.owner);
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
      const lock = await holdLegTable(h.owner);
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
