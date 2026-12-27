import net from "node:net";
import { createDb, type Db } from "@whenture/db";
import { type Identity, IdentityError, type VerifiedIdentity } from "@whenture/ports";
import { FakeIdentity } from "@whenture/ports/fakes";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import type { ApiApp } from "../src/app.ts";
import { buildApp, insertUser, ownerSql } from "./helpers.ts";

const ISSUER = "https://issuer.test";
const TOKEN = "tok-live-7f3c9a1e";
const EMAIL = "traveler@example.test";
const UNKNOWN_TOKEN = "tok-unknown-identity";
const DELETED_TOKEN = "tok-deleted-user";
const PROBLEM_TYPE = "application/problem+json";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SERVER_TIMING = /^app;dur=\d+(\.\d+)?$/;

const identities: [string, VerifiedIdentity][] = [
  [TOKEN, { issuer: ISSUER, subject: "sub-live", email: EMAIL }],
  [UNKNOWN_TOKEN, { issuer: ISSUER, subject: "sub-nobody", email: null }],
  [DELETED_TOKEN, { issuer: ISSUER, subject: "sub-deleted", email: null }],
];

const owner = ownerSql(inject("db").ownerUrl);
let db: Db;
const userIds: string[] = [];

beforeAll(async () => {
  db = createDb(inject("db").apiUrl, { role: "api", max: 2 });
  userIds.push(await insertUser(owner, { issuer: ISSUER, subject: "sub-live" }));
  userIds.push(await insertUser(owner, { issuer: ISSUER, subject: "sub-deleted", deleted: true }));
});

afterAll(async () => {
  await owner`DELETE FROM app.app_user WHERE id = ANY(${userIds}::uuid[])`;
  await owner.end();
  await db.$client.end();
});

/** The app with FakeIdentity plus the test-only routes the scenarios need. */
function testApp(identity: Identity = new FakeIdentity(identities), clock?: () => number) {
  const built = buildApp({ db, identity }, clock ? { clock } : {});
  mountTestRoutes(built.app);
  return built;
}

function mountTestRoutes(app: ApiApp) {
  app.get("/v1/test/items/:id", (c) => c.json({ id: c.req.param("id"), userId: c.get("userId") }));
  app.get("/test/boom", () => {
    throw new Error("marker-7d1f boom");
  });
  app.get("/test/bytes/:n", (c) =>
    c.body("x".repeat(Number(c.req.param("n"))), 200, { "Content-Type": "application/json" }),
  );
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

it("serves-without-listener", async () => {
  const listen = vi.spyOn(net.Server.prototype, "listen");
  try {
    const { app } = testApp();
    const health = await app.request("/healthz");
    const item = await app.request("/v1/test/items/a", { headers: bearer(TOKEN) });
    expect(health.status).toBe(200);
    expect(item.status).toBe(200);
    expect(listen).not.toHaveBeenCalled();
    expect(process.getActiveResourcesInfo()).not.toContain("TCPServerWrap");
  } finally {
    listen.mockRestore();
  }
});

describe("rejects-unauthenticated", () => {
  it.each([
    { name: "no Authorization header", headers: {} },
    { name: "header that is not Bearer <token>", headers: { Authorization: `Basic ${TOKEN}` } },
    { name: "bearer with no token", headers: { Authorization: "Bearer " } },
    { name: "token the identity rejects", headers: bearer("tok-not-issued") },
  ])("$name", async ({ headers }) => {
    const { app } = testApp();
    const res = await app.request("/v1/test/items/a", { headers });
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(await res.json()).toMatchObject({ status: 401, code: "unauthenticated" });
  });
});

describe("rejects-unknown-user", () => {
  it.each([
    { name: "identity with no user_identity row", token: UNKNOWN_TOKEN },
    { name: "identity whose user has deleted_at set", token: DELETED_TOKEN },
  ])("$name", async ({ token }) => {
    const { app } = testApp();
    const res = await app.request("/v1/test/items/a", { headers: bearer(token) });
    expect(res.status).toBe(403);
    expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
    expect(await res.json()).toMatchObject({ status: 403, code: "unknown_user" });
  });
});

it("unknown-path-404", async () => {
  const { app } = testApp();
  const res = await app.request("/no/such/path");
  expect(res.status).toBe(404);
  expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
  expect(await res.json()).toMatchObject({ status: 404, code: "not_found" });
});

it("thrown-error-500", async () => {
  const { app } = testApp();
  const res = await app.request("/test/boom");
  expect(res.status).toBe(500);
  expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
  const text = await res.text();
  expect(JSON.parse(text)).toEqual({
    type: "about:blank",
    title: "Internal Server Error",
    status: 500,
    code: "internal",
  });
  expect(text).not.toContain("marker-7d1f");
  expect(text).not.toMatch(/\bat .+:\d+/);
});

it("identity-infrastructure-error-500", async () => {
  const failing: Identity = {
    verify: async () => {
      throw new Error("marker-jwks unreachable");
    },
  };
  const { app } = testApp(failing);
  const res = await app.request("/v1/test/items/a", { headers: bearer(TOKEN) });
  expect(res.status).toBe(500);
  const text = await res.text();
  expect(JSON.parse(text)).toMatchObject({ code: "internal" });
  expect(text).not.toContain("marker-jwks");
});

it("identity-error-is-401-not-500", async () => {
  const rejecting: Identity = {
    verify: async () => {
      throw new IdentityError("expired");
    },
  };
  const { app } = testApp(rejecting);
  const res = await app.request("/v1/test/items/a", { headers: bearer(TOKEN) });
  expect(res.status).toBe(401);
});

it("log-line-is-safe", async () => {
  const { app, logs } = testApp();
  const requestId = "0190f5a4-7b2c-7c3d-8e4f-0a1b2c3d4e5f";
  const query = `email=${encodeURIComponent(EMAIL)}&q=needle-query-51b2`;
  const res = await app.request(`/v1/test/items/abc?${query}`, {
    headers: { ...bearer(TOKEN), "X-Request-Id": requestId },
  });
  expect(res.status).toBe(200);

  const lines = logs.lines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    id: requestId,
    method: "GET",
    route: "/v1/test/items/:id",
    status: 200,
    msg: "request",
  });
  expect(typeof lines[0]?.durationMs).toBe("number");

  const text = logs.text();
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(encodeURIComponent(EMAIL));
  expect(text).not.toContain("needle-query-51b2");
  expect(text).not.toContain(query);
});

it("healthz-without-database", async () => {
  const closed = createDb("postgres://nobody:nothing@127.0.0.1:1/whenture", { role: "api" });
  try {
    const { app } = buildApp({ db: closed, identity: new FakeIdentity() });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  } finally {
    await closed.$client.end({ timeout: 1 });
  }
});

describe("request-id-and-timing", () => {
  it.each([
    {
      name: "a UUID X-Request-Id is echoed",
      given: "0190f5a4-7b2c-4c3d-8e4f-0a1b2c3d4e5f",
      expected: (id: string) => expect(id).toBe("0190f5a4-7b2c-4c3d-8e4f-0a1b2c3d4e5f"),
    },
    {
      name: "a non-UUID X-Request-Id is replaced by a UUID v7",
      given: "not-a-uuid; drop table",
      expected: (id: string) => expect(id).toMatch(UUID_V7),
    },
    {
      name: "no X-Request-Id gets a UUID v7",
      given: undefined,
      expected: (id: string) => expect(id).toMatch(UUID_V7),
    },
  ])("$name", async ({ given, expected }) => {
    const { app } = testApp();
    const headers: Record<string, string> = given === undefined ? {} : { "X-Request-Id": given };
    for (const path of ["/healthz", "/no/such/path", "/v1/test/items/a", "/test/boom"]) {
      const res = await app.request(path, { headers });
      expected(res.headers.get("X-Request-Id") ?? "");
      expect(res.headers.get("Server-Timing")).toMatch(SERVER_TIMING);
    }
  });
});

it("timing-measures-elapsed-work", async () => {
  let now = 1_000;
  const clock = () => now;
  const fake = new FakeIdentity(identities);
  const slowIdentity: Identity = {
    verify: async (token) => {
      now += 5;
      return fake.verify(token);
    },
  };
  const { app } = testApp(slowIdentity, clock);
  let bodyRead = false;
  app.get("/v1/test/slow", (c) => {
    now += 10;
    // Lazy body: nothing is produced until a reader pulls, which happens in the response
    // middleware (etag and compression), after the handler has returned.
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          now += 20;
          bodyRead = true;
          controller.enqueue(new TextEncoder().encode('{"slow":true}'));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    return c.body(body, 200, { "Content-Type": "application/json" });
  });

  const res = await app.request("/v1/test/slow", { headers: bearer(TOKEN) });
  expect(res.status).toBe(200);
  expect(bodyRead).toBe(true);
  expect(res.headers.get("Server-Timing")).toBe("app;dur=35.00");
  expect(await res.json()).toEqual({ slow: true });
});

async function fetchBytes(app: ApiApp, n: number) {
  return app.request(`/test/bytes/${n}`, { headers: { "Accept-Encoding": "gzip" } });
}

it("compression-threshold", async () => {
  const { app } = testApp();
  const big = await fetchBytes(app, 4096);
  expect(big.headers.get("Content-Encoding")).toBe("gzip");
  const unzipped = await new Response(
    big.body?.pipeThrough(new DecompressionStream("gzip")),
  ).text();
  expect(unzipped).toBe("x".repeat(4096));

  const small = await fetchBytes(app, 200);
  expect(small.headers.get("Content-Encoding")).toBeNull();
  expect(await small.text()).toBe("x".repeat(200));

  const exactlyOneKb = await fetchBytes(app, 1024);
  expect(exactlyOneKb.headers.get("Content-Encoding")).toBeNull();
  const justOver = await fetchBytes(app, 1025);
  expect(justOver.headers.get("Content-Encoding")).toBe("gzip");
});

it("weak-etag", async () => {
  const { app } = testApp();
  const res = await app.request("/v1/test/items/a", { headers: bearer(TOKEN) });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
  expect(res.headers.get("ETag")).toMatch(/^W\/"/);
});
