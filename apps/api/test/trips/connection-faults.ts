import { connect, createServer, type Server, Socket } from "node:net";
import { createDb } from "@whenture/db";
import type postgres from "postgres";
import { expect, inject, vi } from "vitest";
import { ownerSql } from "../helpers.ts";
import { type Harness, harness, newId, type Reply, stopAdd, tokyoKyoto } from "./harness.ts";

/*
 * Shared setup for the scenarios that lose a database connection: a one-connection app, a TCP
 * relay whose connections a test can reset, a lock that holds a read inside Postgres, and checks
 * that every request settles and nothing is uncaught.
 */

/** Records every unhandled rejection and uncaught exception until `stop` is called. */
export function recordUncaught() {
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
export async function within<T>(promise: Promise<T>, ms: number): Promise<T | "hung"> {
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
export async function onePool(url: string) {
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
export async function holdLegTable(owner: postgres.Sql) {
  // Its own connection: the harness's owner pool has one, and `waiting` polls through it.
  const locker = ownerSql(inject("db").ownerUrl);
  await locker`BEGIN`;
  await locker`LOCK TABLE app.leg IN ACCESS EXCLUSIVE MODE`;
  let held = true;
  return {
    async waiting(pid: number) {
      for (let i = 0; i < 100; i++) {
        const [row] = await owner<{ wait: string | null }[]>`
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
export function messageTypes(bytes: Buffer): string[] {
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
export type Tap = {
  sent?: (bytes: Buffer, client: Socket) => void;
  received?: (bytes: Buffer, client: Socket) => void;
};

/** A TCP relay to Postgres whose open connections a test can reset, as a network fault would. */
export async function relay(target: URL, tap: Tap = {}) {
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
 * Records every socket this process connects, so a test can find the driver's own end of a relayed
 * connection. Only records: every call goes through. `restore` stops it.
 */
export function trackSockets() {
  const connects = vi.spyOn(Socket.prototype, "connect");
  return {
    /** The other end of `client`'s connection: both addresses and both ports, swapped. */
    of(client: Socket): Socket {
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
    },
    restore: () => connects.mockRestore(),
  };
}

/** The API's answer to a database failure: a plain 500 problem. */
export function expectInternal(reply: Reply | "hung") {
  expect(reply).not.toBe("hung");
  if (reply === "hung") return;
  expect(reply.status).toBe(500);
  expect(reply.headers.get("content-type")).toContain("application/problem+json");
  expect(reply.body.code).toBe("internal");
}
