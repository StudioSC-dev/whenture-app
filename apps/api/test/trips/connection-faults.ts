import { connect, createServer, type Server, Socket } from "node:net";
import { createDb } from "@whenture/db";
import type postgres from "postgres";
import { expect, inject, vi } from "vitest";
import { ownerSql } from "../helpers.ts";
import {
  type Harness,
  type HarnessOptions,
  harness,
  newId,
  type Reply,
  stopAdd,
  tokyoKyoto,
} from "./harness.ts";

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
export async function onePool(
  url: string,
  options: { onQuery?: (text: string) => void; testRoutes?: HarnessOptions["testRoutes"] } = {},
) {
  const { onQuery, testRoutes } = options;
  const db = createDb(url, { role: "api", max: 1, ...(onQuery ? { onQuery } : {}) });
  let app: Harness | undefined;
  const close = async () => {
    try {
      await app?.close();
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  };
  try {
    app = harness({ db, ...(testRoutes ? { testRoutes } : {}) });
    const user = await app.user();
    const tripId = await app.createTrip(user, tokyoKyoto());
    const first = newId();
    await app.apply(user, tripId, [stopAdd({ id: first, title: "Before" })]);
    return {
      app,
      db,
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
 * Holds `table` in ACCESS EXCLUSIVE mode, so a read of it waits inside its one statement until
 * `release`. `waiting(pid)` resolves once that backend is running such a read and waits on the lock.
 */
export async function holdTable(owner: postgres.Sql, table: "app.leg" | "app.trip") {
  // Its own connection: the harness's owner pool has one, and `waiting` polls through it.
  const locker = ownerSql(inject("db").ownerUrl);
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    // Ending the connection ends its transaction, and with it the lock.
    await locker.end({ timeout: 5 });
  };
  try {
    await locker.unsafe("BEGIN");
    await locker.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  } catch (error) {
    await release();
    throw error;
  }
  return {
    async waiting(pid: number) {
      await until(`backend ${pid} waits on ${table}`, async () => {
        const [row] = await owner<{ ok: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_locks l USING (pid)
                          WHERE a.pid = ${pid} AND a.state = 'active' AND NOT l.granted
                            AND l.relation = ${table}::regclass) AS ok`;
        return row?.ok === true;
      });
    },
    release,
  };
}

/** Resolves once `check` is true; throws after five seconds. */
export async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`never happened: ${what}`);
}

/** What a backend is doing ("idle", "active", ...), or null when it is gone. */
export async function backendState(owner: postgres.Sql, pid: number): Promise<string | null> {
  const [row] = await owner<{ state: string | null }[]>`
    SELECT state FROM pg_stat_activity WHERE pid = ${pid}`;
  return row?.state ?? null;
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

/**
 * Cuts a stream into complete Postgres messages, however TCP split it. The client's first one, the
 * startup message, has no type letter in front of its length.
 */
function messageReader(side: "client" | "server") {
  let rest = Buffer.alloc(0);
  let lengthAt = side === "client" ? 0 : 1;
  return (bytes: Buffer): Buffer[] => {
    rest = Buffer.concat([rest, bytes]);
    const messages: Buffer[] = [];
    while (rest.length >= lengthAt + 4) {
      const end = lengthAt + rest.readUInt32BE(lengthAt);
      if (rest.length < end) break;
      messages.push(rest.subarray(0, end));
      rest = rest.subarray(end);
      lengthAt = 1;
    }
    return messages;
  };
}

/**
 * Sees each complete message a relayed connection carries, just before it is passed on. Returning
 * false keeps it back: the other side never gets it.
 */
export type Tap = {
  sent?: (message: Buffer, client: Socket) => false | undefined;
  received?: (message: Buffer, client: Socket) => false | undefined;
};

/** A TCP relay to Postgres whose open connections a test can reset, as a network fault would. */
export async function relay(target: URL, tap: Tap = {}) {
  const clients = new Set<Socket>();
  let opened = 0;
  const server: Server = createServer((client) => {
    opened += 1;
    const upstream = connect(Number(target.port), target.hostname);
    clients.add(client);
    const end = () => {
      clients.delete(client);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", end).on("close", end);
    upstream.on("error", end).on("close", end);
    const fromClient = messageReader("client");
    const fromServer = messageReader("server");
    client.on("data", (bytes: Buffer) => {
      const passed: Buffer[] = [];
      for (const message of fromClient(bytes)) {
        if (tap.sent?.(message, client) !== false) passed.push(message);
        // The tap cut the connection: what was behind this message is lost with it.
        if (client.destroyed) break;
      }
      if (passed.length > 0) upstream.write(Buffer.concat(passed));
    });
    upstream.on("data", (bytes: Buffer) => {
      const passed = fromServer(bytes).filter((m) => tap.received?.(m, client) !== false);
      if (passed.length > 0) client.write(Buffer.concat(passed));
    });
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no relay port");
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  // The relay reads Postgres messages, and the server's one-byte answer to a TLS request isn't one.
  // PGSSLMODE in the environment would make the driver send that request.
  url.searchParams.set("sslmode", "disable");
  return {
    url: url.toString(),
    /** How many connections were opened through the relay so far. */
    opened: () => opened,
    /** The relay's end of the one open connection. */
    client(): Socket {
      const [client, ...others] = clients;
      if (client === undefined || others.length > 0) throw new Error("not one open connection");
      return client;
    },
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
