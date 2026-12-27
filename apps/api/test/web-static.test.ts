import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_NAVIGATION_DENYLIST, isApiPath } from "@whenture/config/api-paths";
import { createDb, type Db } from "@whenture/db";
import { FakeIdentity } from "@whenture/ports/fakes";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { ApiApp } from "../src/app.ts";
import { apiEnvSchema } from "../src/env.ts";
import { buildApp, insertUser, ownerSql } from "./helpers.ts";

const ISSUER = "https://issuer.static.test";
const TOKEN = "tok-static";
const bearer = { Authorization: `Bearer ${TOKEN}` };
const INDEX = "<!doctype html><title>Whenture</title><script src=/assets/index-Ab12.js></script>";
const ASSET = "console.log('hashed');";
/** Bytes that are not text: a font must arrive as it was stored. */
const FONT = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0xff, 0xfe, 0x80]);
const SECRET = "secret-outside-the-web-root-5e1c";

const owner = ownerSql(inject("db").ownerUrl);
let db: Db;
let userId: string;
let dir: string;
let root: string;

beforeAll(async () => {
  db = createDb(inject("db").apiUrl, { role: "api", max: 2 });
  userId = await insertUser(owner, { issuer: ISSUER, subject: "sub-static" });
  dir = await mkdtemp(join(tmpdir(), "whenture-web-root-"));
  root = join(dir, "web");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), INDEX);
  await writeFile(join(root, "assets", "index-Ab12.js"), ASSET);
  await writeFile(join(root, "assets", "plex-Cd34.woff2"), FONT);
  await writeFile(join(root, "sw.js"), "self.addEventListener('install', () => {});");
  await writeFile(join(dir, "secret.txt"), SECRET);
});

afterAll(async () => {
  await owner`DELETE FROM app.app_user WHERE id = ${userId}`;
  await owner.end();
  await db.$client.end();
  await rm(dir, { recursive: true, force: true });
});

function app(webRoot?: string): ApiApp {
  const identity = new FakeIdentity([
    [TOKEN, { issuer: ISSUER, subject: "sub-static", email: null }],
  ]);
  const deps = { db, identity, profile: "cloud" as const };
  return buildApp(webRoot === undefined ? deps : { ...deps, webRoot }).app;
}

describe("the API serves the built web app on the same origin", () => {
  it("GET / is index.html, revalidated every time", async () => {
    const res = await app(root).request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(await res.text()).toBe(INDEX);
  });

  it("a hashed asset is cached for a year; another file is revalidated", async () => {
    const asset = await app(root).request("/assets/index-Ab12.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(await asset.text()).toBe(ASSET);
    const worker = await app(root).request("/sw.js");
    expect(worker.status).toBe(200);
    expect(worker.headers.get("Cache-Control")).toBe("no-cache");
  });

  it("a woff2 asset is served as font/woff2 with the immutable cache header", async () => {
    const font = await app(root).request("/assets/plex-Cd34.woff2");
    expect(font.status).toBe(200);
    expect(font.headers.get("Content-Type")).toBe("font/woff2");
    expect(font.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await font.arrayBuffer())).toEqual(FONT);
  });

  it.each(["/some/client/route", "/destinations/x/month", "/index"])(
    "an unknown path outside /v1 (%s) falls back to index.html",
    async (path) => {
      const res = await app(root).request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-cache");
      expect(await res.text()).toBe(INDEX);
      const head = await app(root).request(path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    },
  );

  it("/v1 keeps the API's answers: 401 without a bearer, the 404 problem with one", async () => {
    const anonymous = await app(root).request("/v1/nope");
    expect(anonymous.status).toBe(401);
    const signedIn = await app(root).request("/v1/nope", { headers: bearer });
    expect(signedIn.status).toBe(404);
    expect(signedIn.headers.get("Content-Type")).toBe("application/problem+json");
    const me = await app(root).request("/v1/me", { headers: bearer });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ userId });
  });

  it("API routes outside /v1 win over the fallback", async () => {
    expect(await (await app(root).request("/healthz")).json()).toEqual({ ok: true });
    const doc = await app(root).request("/openapi.json");
    expect(doc.headers.get("Content-Type")).toMatch(/^application\/json/);
  });

  it("a missing asset and a non-GET request are 404 problems, not index.html", async () => {
    const missing = await app(root).request("/assets/index-Gone.js");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Content-Type")).toBe("application/problem+json");
    const post = await app(root).request("/some/client/route", { method: "POST" });
    expect(post.status).toBe(404);
  });

  it("nothing outside the web root is served", async () => {
    for (const path of ["/../secret.txt", "/..%2fsecret.txt", "/%2e%2e/secret.txt"]) {
      const res = await app(root).request(path);
      expect(await res.text(), path).not.toContain(SECRET);
    }
  });

  it("without WEB_ROOT nothing changes: no web app, every unknown path is the 404 problem", async () => {
    expect(
      apiEnvSchema.parse({
        API_DATABASE_URL: "postgres://x@localhost/db",
        OIDC_ISSUER: "i",
        OIDC_AUDIENCE: "a",
      }).WEB_ROOT,
    ).toBeUndefined();
    for (const path of ["/", "/some/client/route"]) {
      const res = await app().request(path);
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    }
  });
});

/*
 * The cloud web build's service worker answers every navigation with the app shell except those
 * matching API_NAVIGATION_DENYLIST, tested on the URL as the browser sends it (pathname plus
 * query, still percent-encoded). The server decides on the path its router sees. Both come from
 * one definition (@whenture/config/api-paths); this table shows they agree on real requests.
 */
const API_NAVIGATIONS = [
  "/v1",
  "/v1?x=1",
  "/v1/",
  "/v1/me",
  "/v1/nope?x=1",
  "/v%31",
  "/v%31?x=1",
  "/v%31/me",
  "/%76%31",
  "/%761/nope",
  "/x/%2e%2e/v1",
  "/openapi.json",
  "/openapi.json?x=1",
  "/openapi%2Ejson",
  "/openapi%2ejson",
  "/%6Fpenapi.json",
  "/%6fpenapi.json?x=1",
];
const SHELL_NAVIGATIONS = [
  "/",
  "/some/client/route",
  "/destinations/x/month",
  "/v10",
  "/v10/x",
  "/v1x",
  "/v1-old",
  "/v1.json",
  "/V1",
  "/x/v1",
  "/?next=/v1",
  "/v1%2Fme",
  "/v1%3Fx",
  "/v%2531",
  "/openapi",
  "/openapi.jsonx",
  "/openapi.json/x",
  "/openapi.json%3Fx",
];

describe("the service worker and the server agree on which navigations are the API's", () => {
  it.each([
    ...API_NAVIGATIONS.map((path) => [path, true] as const),
    ...SHELL_NAVIGATIONS.map((path) => [path, false] as const),
  ])("%s: API path %s on both sides", async (path, api) => {
    // What the worker tests: the pathname plus the query of the URL the browser sends.
    const url = new URL(path, "http://app.test");
    expect(API_NAVIGATION_DENYLIST.test(url.pathname + url.search), "service worker").toBe(api);

    // What the server does with the same navigation (a GET without a bearer).
    const res = await app(root).request(url.toString());
    const body = await res.text();
    if (api) {
      expect(body, "server").not.toBe(INDEX);
      expect(res.headers.get("Content-Type")).toMatch(/^application\/(problem\+)?json/);
      // The document itself, or the 401 every /v1 path gives without a bearer.
      expect(res.status).toBe(decodeURI(url.pathname) === "/openapi.json" ? 200 : 401);
    } else {
      expect(body, "server").toBe(INDEX);
    }
  });

  it("isApiPath is the server's rule, on the decoded path its router sees", () => {
    expect(["/v1", "/v1/", "/v1/me", "/openapi.json"].every(isApiPath)).toBe(true);
    expect(["/", "/v10", "/v1%2Fme", "/openapi.json/x", "/V1"].some(isApiPath)).toBe(false);
  });
});
