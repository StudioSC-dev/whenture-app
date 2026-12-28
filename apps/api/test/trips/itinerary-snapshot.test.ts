import net from "node:net";
import type { ItineraryResponse } from "@whenture/contracts";
import { createDb, type Db } from "@whenture/db";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { applyTripChanges } from "../../src/features/trips/service/index.ts";
import {
  expectInternal,
  holdTable,
  messageTypes,
  onePool,
  recordUncaught,
  relay,
  within,
} from "./connection-faults.ts";
import {
  dataQueries,
  type Harness,
  harness,
  newId,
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
 * postgres.js reads through the `onread` callback of its socket, makes the Bind inside that call
 * and writes it in the next tick. So the reset has to come in between: `net.connect` is wrapped to
 * see the driver's reads, and the socket fails as soon as the driver has read the description.
 * The Bind then goes to a socket that is already lost. Nothing depends on timing.
 */
async function relayBreakingBeforeBind(target: URL) {
  let state: "idle" | "armed" | "answering" | "broken" = "idle";
  let sent = Buffer.alloc(0);
  let read = Buffer.alloc(0);
  let late = Buffer.alloc(0);

  const network = await relay(target, {
    sent(bytes) {
      if (state === "idle") return undefined;
      sent = Buffer.concat([sent, bytes]);
      if (state === "armed" && sent.includes("app.trip_city")) state = "answering";
      return undefined;
    },
  });
  const port = Number(new URL(network.url).port);
  const driverRead = (socket: net.Socket, bytes: Uint8Array) => {
    if (state !== "answering") return;
    read = Buffer.concat([read, bytes]);
    if (!messageTypes(read).includes("T")) return;
    state = "broken";
    const write = socket.write.bind(socket) as (bytes: Uint8Array) => boolean;
    socket.write = (bytes: Uint8Array | string) => {
      late = Buffer.concat([late, Buffer.from(bytes)]);
      return write(Buffer.from(bytes));
    };
    socket.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  };
  const connect = net.connect;
  const connects = vi.spyOn(net, "connect").mockImplementation(((
    options: net.TcpNetConnectOpts,
  ) => {
    const { onread } = options;
    if (onread === undefined || options.port !== port) return connect(options);
    const socket: net.Socket = connect({
      ...options,
      onread: {
        ...onread,
        callback(length, buffer) {
          const more = onread.callback(length, buffer);
          driverRead(socket, Uint8Array.from(buffer.subarray(0, length)));
          return more;
        },
      },
    });
    return socket;
  }) as typeof net.connect);
  return {
    url: network.url,
    arm() {
      state = "armed";
      sent = Buffer.alloc(0);
    },
    /**
     * Message types: what reached the relay since `arm`, what the driver read of the itinerary
     * statement's answer, and what it wrote after the reset.
     */
    messages: () => ({
      sent: messageTypes(sent),
      read: messageTypes(read),
      late: messageTypes(late),
    }),
    async close() {
      connects.mockRestore();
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
    const lock = await holdTable(h.owner, "app.leg");
    try {
      const pid = await one.backend();
      const pending = one.app.call(one.user, "GET", `/v1/trips/${one.tripId}`);
      await lock.waiting(pid);
      const [ended] = await h.owner<{ ok: boolean }[]>`SELECT pg_terminate_backend(${pid}) AS ok`;
      expect(ended?.ok).toBe(true);
      expectInternal(await within(pending, 5_000));
      await lock.release();

      // The first request after it succeeds too, and so do the ones behind that.
      for (let i = 0; i < 4; i++) {
        const next = await within(one.app.call(one.user, "GET", `/v1/trips/${one.tripId}`), 5_000);
        if (next === "hung") throw new Error(`request ${i + 1} after the loss hung`);
        expect(next.status).toBe(200);
        expect((next.body.stops as { id: string }[]).map((s) => s.id)).toEqual([one.first]);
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
      const lock = await holdTable(h.owner, "app.leg");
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
        // The fault hit its point: the driver read the statement's description, no Bind (B) ever
        // left it, and the Bind it had ready went to the socket that was already lost.
        const { sent, read, late } = network.messages();
        expect(read).toEqual(["1", "t", "T"]);
        expect(sent.slice(-3)).toEqual(["P", "D", "H"]);
        expect(late).toEqual(["B", "E", "S"]);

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
