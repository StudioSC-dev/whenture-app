import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, type Db } from "@whenture/db";
import type { VerifiedIdentity } from "@whenture/ports";
import { FakeIdentity, FakeRouting } from "@whenture/ports/fakes";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER } from "../dev/issuer.ts";
import { type ApiApp, createApp, OPENAPI_PATH, type Profile } from "../src/app.ts";
import { apiEnvSchema, featuresOf, loadApiEnv } from "../src/env.ts";
import { NO_FEATURES } from "../src/features/flags.ts";
import { uuidv7 } from "../src/middleware/request-id.ts";
import { testFeaturePath, testFeatureRoutes } from "./feature-routes.ts";
import {
  APP_ORIGIN,
  buildApp,
  captureLog,
  insertUser,
  ownerSql,
  repoRoot,
  SIGN_IN_ENV,
  startApi,
} from "./helpers.ts";

const ISSUER = "https://issuer.profile.test";
const TOKEN = "tok-profile-traveler";
const STRANGER = "tok-profile-stranger";
const PROBLEM_TYPE = "application/problem+json";
const SOME_ID = "0195f3a0-0000-7000-8000-0000000000aa";

const identities: [string, VerifiedIdentity][] = [
  [TOKEN, { issuer: ISSUER, subject: "sub-profile", email: null }],
  [STRANGER, { issuer: ISSUER, subject: "sub-profile-nobody", email: null }],
];

const owner = ownerSql(inject("db").ownerUrl);
let db: Db;
let userId: string;

beforeAll(async () => {
  db = createDb(inject("db").apiUrl, { role: "api", max: 2 });
  userId = await insertUser(owner, { issuer: ISSUER, subject: "sub-profile" });
});

afterAll(async () => {
  await owner`DELETE FROM app.app_user WHERE id = ${userId}`;
  await owner.end();
  await db.$client.end();
});

/** The app with no profile given (the default) or the given one. */
function appFor(profile?: Profile): ApiApp {
  const identity = new FakeIdentity(identities);
  const options = { featureRoutes: testFeatureRoutes };
  return buildApp(profile === undefined ? { db, identity } : { db, identity, profile }, options)
    .app;
}

const bearer = { Authorization: `Bearer ${TOKEN}` };

type Document = { paths?: Record<string, Record<string, unknown>> };

/** Every `[METHOD, path]` operation in an OpenAPI document. */
function operations(document: Document): [string, string][] {
  return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
    Object.keys(item).map((method): [string, string] => [method.toUpperCase(), path]),
  );
}

const committed = JSON.parse(
  readFileSync(join(repoRoot, "packages/contracts/openapi.json"), "utf8"),
) as Document;

/** A concrete URL for a templated path: every `{param}` becomes a valid UUID. */
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, SOME_ID);

async function servedDocument(app: ApiApp): Promise<Document> {
  const res = await app.request(OPENAPI_PATH);
  expect(res.status).toBe(200);
  return (await res.json()) as Document;
}

describe("cloud profile has no price surface", () => {
  // The committed contract also carries the trip, place search and flight lookup routes, which
  // both profiles mount.
  const priceOperations = operations(committed).filter(
    ([, path]) =>
      !path.startsWith("/v1/trips") &&
      !path.startsWith("/v1/place-searches") &&
      !path.startsWith("/v1/flight-lookups"),
  );

  it("the committed contract lists the price operations under test", () => {
    expect(priceOperations).toEqual([
      ["GET", "/v1/year"],
      ["GET", "/v1/destinations/{destinationId}/month"],
    ]);
  });

  it.each(priceOperations)(
    "an authenticated %s %s is the standard 404 problem response",
    async (method, path) => {
      const app = appFor("cloud");
      const res = await app.request(concrete(path), { method, headers: bearer });
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
      expect(await res.json()).toEqual({
        type: "about:blank",
        title: "Not Found",
        status: 404,
        code: "not_found",
      });
    },
  );

  it("the served cloud OpenAPI document contains none of the price operations", async () => {
    const served = await servedDocument(appFor("cloud"));
    const servedOps = operations(served).map((op) => op.join(" "));
    for (const op of priceOperations) expect(servedOps).not.toContain(op.join(" "));
    expect(Object.keys(served.paths ?? {}).some((path) => path.includes("year"))).toBe(false);
    expect(Object.keys(served.paths ?? {}).some((path) => path.includes("month"))).toBe(false);
    // What the cloud profile does mount: the session check, the trip routes and place search.
    expect(servedOps).toEqual([
      "POST /v1/trips/{tripId}/bookings/{bookingId}/files",
      "GET /v1/trips/{tripId}/files/{fileId}",
      "POST /v1/flight-lookups",
      "GET /v1/flight-lookups/{lookupId}",
      "GET /v1/me",
      "GET /v1/trips",
      "POST /v1/trips",
      "GET /v1/trips/{tripId}",
      "POST /v1/trips/{tripId}/changes",
      "GET /v1/trips/{tripId}/budget",
      "GET /v1/trips/{tripId}/bookings",
      "POST /v1/place-searches",
      "GET /v1/place-searches/{searchId}",
    ]);
  });

  it("the session check answers with the signed-in user, and 403 for a token of nobody", async () => {
    const app = appFor("cloud");
    const res = await app.request("/v1/me", { headers: bearer });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ userId });
    const stranger = await app.request("/v1/me", {
      headers: { Authorization: `Bearer ${STRANGER}` },
    });
    expect(stranger.status).toBe(403);
    expect(((await stranger.json()) as { code: string }).code).toBe("unknown_user");
  });
});

describe("home profile unchanged", () => {
  const required = {
    API_DATABASE_URL: "postgres://api_test:x@localhost:5432/whenture",
    OIDC_ISSUER: DEV_ISSUER,
    OIDC_AUDIENCE: DEV_AUDIENCE,
  };

  it("the default profile is home", () => {
    expect(apiEnvSchema.parse(required).WHENTURE_PROFILE).toBe("home");
  });

  it.each([
    ["no profile", undefined],
    ["explicit home", "home"],
  ] as const)("%s mounts the price router", async (_name, profile) => {
    const app = appFor(profile);
    const year = await app.request("/v1/year?from=2027-02", { headers: bearer });
    expect(year.status).toBe(200);
    // A bad parameter is the mounted month route's own 400; an unmounted route would be 404.
    const month = await app.request(
      "/v1/destinations/not-a-uuid/month?month=2027-02&cabin=economy&origin=MNL",
      { headers: bearer },
    );
    expect(month.status).toBe(400);
    expect(((await month.json()) as { code: string }).code).toBe("invalid_request");
    expect((await app.request("/v1/me", { headers: bearer })).status).toBe(404);
  });

  it("home mounts both flight lookup routes: with provider none a lookup is queued, then fails unavailable", async () => {
    const { createFlightLookupRunner } = await import("../src/features/flights/runner.ts");
    const runner = createFlightLookupRunner({
      db,
      schedules: null,
      log: { error: () => undefined, warn: () => undefined },
      softDaily: 10,
      hardWeekly: 35,
    });
    try {
      for (const profile of [undefined, "home"] as const) {
        const identity = new FakeIdentity(identities);
        const deps = { db, identity, ...(profile === undefined ? {} : { profile }) };
        const app = buildApp(deps, { flights: runner }).app;
        const id = uuidv7(Date.now());
        const queued = await app.request("/v1/flight-lookups", {
          method: "POST",
          headers: { ...bearer, "Content-Type": "application/json", "Idempotency-Key": `k-${id}` },
          body: JSON.stringify({ id, flightNumber: "ZZ428", date: "2027-02-17" }),
        });
        expect(queued.status, String(profile)).toBe(202);
        expect(await queued.json()).toEqual({ id, status: "queued" });
        let body: Record<string, unknown> = {};
        for (let poll = 0; poll < 10 && body.status !== "failed"; poll++) {
          const res = await app.request(`/v1/flight-lookups/${id}`, { headers: bearer });
          expect(res.status).toBe(200);
          body = (await res.json()) as Record<string, unknown>;
        }
        expect(body).toMatchObject({ id, status: "failed", reason: "unavailable" });
        expect(typeof body.busyToday).toBe("boolean");
      }
    } finally {
      await runner.stop();
      await owner`DELETE FROM app.flight_lookup WHERE user_id = ${userId}`;
    }
  });

  it("home serves no OpenAPI document: /openapi.json is the standard 404 problem, as before", async () => {
    for (const profile of [undefined, "home"] as const) {
      const res = await appFor(profile).request(OPENAPI_PATH);
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    }
  });

  it("home with WEB_ROOT set and every flag off: /openapi.json is still the standard 404 problem", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whenture-home-web-root-"));
    try {
      await writeFile(join(dir, "index.html"), "<!doctype html><title>Whenture</title>");
      // Even a file of that name in the web root is not served: the path belongs to the API.
      await writeFile(join(dir, "openapi.json"), '{"from":"the web root"}');
      // The deps main.ts builds from this environment: home, the web root, every flag off.
      const env = apiEnvSchema.parse({ ...required, WEB_ROOT: dir });
      expect(env.WHENTURE_PROFILE).toBe("home");
      expect(env.WEB_ROOT).toBe(dir);
      const features = featuresOf(env);
      expect(features).toEqual(NO_FEATURES);
      for (const profile of [undefined, "home"] as const) {
        const identity = new FakeIdentity(identities);
        const deps = { db, identity, webRoot: dir, features };
        const { app } = buildApp(profile === undefined ? deps : { ...deps, profile });
        for (const method of ["GET", "HEAD"]) {
          const res = await app.request(OPENAPI_PATH, { method });
          expect(res.status, `${profile} ${method}`).toBe(404);
          expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
        }
        // The web app is still served from the same root, so the fallback itself is on.
        const page = await app.request("/some/client/route");
        expect(page.status).toBe(200);
        expect(page.headers.get("Content-Type")).toMatch(/^text\/html/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("browser sign-in is cloud only", () => {
  const routes: [string, string][] = [
    ["GET", "/v1/auth/sign-in"],
    ["GET", "/v1/auth/callback"],
    ["POST", "/v1/auth/sign-out"],
  ];

  it.each(routes)("home: %s %s is 401 without a bearer and 404 with one", async (method, path) => {
    for (const profile of [undefined, "home"] as const) {
      const app = appFor(profile);
      const headers = { Origin: APP_ORIGIN };
      const without = await app.request(path, { method, headers });
      expect(without.status).toBe(401);
      expect(without.headers.getSetCookie()).toEqual([]);
      expect((await app.request(path, { method, headers: { ...headers, ...bearer } })).status).toBe(
        404,
      );
    }
  });

  it("a session cookie counts under cloud and is ignored under home", async () => {
    const value = "E".repeat(43);
    await owner`
      INSERT INTO app.auth_session (identity_id, token_hash, expires_at)
      SELECT id, encode(sha256(${value}::bytea), 'hex'), now() + interval '1 day'
      FROM app.user_identity WHERE user_id = ${userId}`;
    const headers = { Cookie: `__Host-session=${value}` };
    const cloud = await appFor("cloud").request("/v1/me", { headers });
    expect(cloud.status).toBe(200);
    expect(await cloud.json()).toEqual({ userId });
    for (const profile of [undefined, "home"] as const) {
      const app = appFor(profile);
      const year = "/v1/year?from=2027-02";
      expect((await app.request(year, { headers })).status).toBe(401);
      expect((await app.request(year, { headers: { ...headers, ...bearer } })).status).toBe(200);
    }
  });

  it("the served cloud document does not list the sign-in routes", async () => {
    const paths = Object.keys((await servedDocument(appFor("cloud"))).paths ?? {});
    expect(paths.filter((path) => path.startsWith("/v1/auth"))).toEqual([]);
  });

  it("the cloud app cannot be built without browser sign-in", () => {
    const deps = { db, identity: new FakeIdentity(identities), profile: "cloud" } as const;
    const { log } = captureLog();
    const routing = new FakeRouting();
    expect(() => createApp({ ...deps, log, routing, now: () => new Date() })).toThrow(/signIn/);
  });
});

describe("profile is validated at startup", () => {
  const required = {
    API_DATABASE_URL: "postgres://api_test:x@localhost:5432/whenture",
    OIDC_ISSUER: DEV_ISSUER,
    OIDC_AUDIENCE: DEV_AUDIENCE,
  };

  it.each([
    ["unset", {}, "home"],
    ["explicit home", { WHENTURE_PROFILE: "home" }, "home"],
    ["explicit cloud", { WHENTURE_PROFILE: "cloud", ...SIGN_IN_ENV }, "cloud"],
  ] as const)("accepts an %s profile", (_name, extra, expected) => {
    expect(apiEnvSchema.parse({ ...required, ...extra }).WHENTURE_PROFILE).toBe(expected);
  });

  it.each(["staging", "Cloud", ""])("rejects the unknown profile %j", (value) => {
    const logs: string[] = [];
    expect(() =>
      loadApiEnv({
        env: { ...required, WHENTURE_PROFILE: value },
        log: (line) => logs.push(line),
        exit: () => {
          throw new Error("exit");
        },
      }),
    ).toThrow("exit");
    expect(logs.join("\n")).toMatch(/^ {2}WHENTURE_PROFILE: /m);
  });

  it("an unknown profile stops the API before it listens; cloud and home listen", async () => {
    const bad = await startApi(inject("db").apiUrl, { WHENTURE_PROFILE: "staging" });
    expect(bad.listening).toBe(false);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/WHENTURE_PROFILE/);
    for (const profile of ["cloud", "home"]) {
      const started = await startApi(inject("db").apiUrl, {
        WHENTURE_PROFILE: profile,
        ...(profile === "cloud" ? SIGN_IN_ENV : {}),
      });
      expect(started.listening, profile).toBe(true);
    }
  }, 60_000);
});

describe("unauthenticated v1 requests return 401", () => {
  const cases: [string, Profile, string][] = [
    ["a mounted API endpoint (cloud)", "cloud", "/v1/me"],
    ["a mounted API endpoint (home)", "home", "/v1/year?from=2027-02"],
    ["a cloud price endpoint", "cloud", "/v1/year?from=2027-02"],
    [
      "a cloud price endpoint with a path parameter",
      "cloud",
      `/v1/destinations/${SOME_ID}/month?month=2027-02&cabin=economy&origin=MNL`,
    ],
    ["a disabled feature endpoint (cloud)", "cloud", testFeaturePath("comments")],
    ["a disabled feature endpoint (home)", "home", testFeaturePath("hermesMcp")],
    ["an unknown /v1 path", "cloud", "/v1/nope"],
    ["the bare /v1 prefix", "cloud", "/v1"],
  ];

  it.each(cases)("%s", async (_name, profile, path) => {
    const res = await appFor(profile).request(path);
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(((await res.json()) as { code: string }).code).toBe("unauthenticated");
  });

  it.each(["/v1/nope", testFeaturePath("ttExpenses")])(
    "with a valid bearer %s is the standard 404 problem response",
    async (path) => {
      const res = await appFor("cloud").request(path, { headers: bearer });
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Type")).toBe(PROBLEM_TYPE);
    },
  );
});
