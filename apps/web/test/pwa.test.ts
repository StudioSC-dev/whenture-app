import { join } from "node:path";
import { describe, expect, inject, test } from "vitest";
import { listFiles, read } from "./helpers/files.ts";
import { fontName, referencedFonts } from "./helpers/first-paint.ts";

const buildDir = () => inject("buildDir");
/** The worker source with whitespace removed, so minified and pretty output read the same. */
const worker = () => read(join(buildDir(), "sw.js")).replace(/\s+/g, "");

/** Every precache entry's URL, whether the entry is an object with a url or a bare string. */
function precacheUrls(sw: string): string[] {
  const match = /precacheAndRoute\(\[(.*?)\],\{/.exec(sw);
  expect(match, "precacheAndRoute call").not.toBeNull();
  const body = match?.[1] ?? "";
  const objects = [...body.matchAll(/"?url"?:"([^"]+)"/g)].map((m) => m[1] ?? "");
  const strings = [...body.matchAll(/(?:^|,)"([^"]+)"(?=,|$)/g)].map((m) => m[1] ?? "");
  return [...objects, ...strings];
}

describe("service worker precaches the shell and excludes api requests", () => {
  test("the precache manifest includes the entry HTML and its built JavaScript and CSS", () => {
    const urls = precacheUrls(worker());
    const html = read(join(buildDir(), "index.html"));
    const script = /src="\/(assets\/[^"]+\.js)"/.exec(html)?.[1];
    const style = /href="\/(assets\/[^"]+\.css)"/.exec(html)?.[1];
    expect(script).toBeDefined();
    expect(style).toBeDefined();
    expect(urls).toContain("index.html");
    // The parser reads both entry shapes.
    expect(
      precacheUrls('x.precacheAndRoute(["a.html",{"url":"b.js","revision":null},"c.css"],{})'),
    ).toEqual(["b.js", "a.html", "c.css"]);
    expect(urls).toContain(script);
    expect(urls).toContain(style);
  });

  test("the precache holds exactly the Plex woff2 files, no woff and not the airport table", () => {
    const urls = precacheUrls(worker());
    const fonts = urls.filter((url) => url.endsWith(".woff2")).sort();
    expect(fonts).toEqual(referencedFonts(buildDir()));
    expect(fonts.map(fontName)).toEqual([
      "ibm-plex-sans-latin-400-normal",
      "ibm-plex-sans-latin-500-normal",
      "ibm-plex-sans-latin-600-normal",
      "ibm-plex-sans-latin-ext-400-normal",
      "ibm-plex-sans-latin-ext-500-normal",
      "ibm-plex-sans-latin-ext-600-normal",
    ]);
    expect(urls.filter((url) => /\.woff$|airport-table/.test(url))).toEqual([]);
  });

  test("no precache manifest entry resolves to a /v1/ URL", () => {
    for (const url of precacheUrls(worker())) {
      const resolved = new URL(url, "https://app.example/");
      expect(resolved.pathname.startsWith("/v1/"), url).toBe(false);
    }
  });

  test("no runtime caching rule can match /v1/ requests", () => {
    const sw = worker();
    // generateSW emits one registerRoute call per runtime caching rule plus one for navigation.
    const routes = [...sw.matchAll(/registerRoute\(([^;]*?)\)\)/g)].map((m) => m[1] ?? "");
    const calls = sw.match(/registerRoute\(/g) ?? [];
    expect(calls.length).toBe(1);
    expect(routes[0]).toContain("NavigationRoute");
    expect(sw).not.toMatch(/CacheFirst|StaleWhileRevalidate|NetworkFirst|NetworkOnly|CacheOnly/);
    expect(sw).not.toMatch(/urlPattern|runtimeCaching/);
  });

  test("navigation fallback excludes /v1/", () => {
    const sw = worker();
    const denylist = /denylist:\[(\/.*?\/)\]/.exec(sw)?.[1];
    expect(denylist, "navigation denylist").toBeDefined();
    // The rule itself is an anchored prefix match on /v1/, not a list that happens to cover samples.
    expect(denylist).toBe("/^\\/v1\\//");
    const pattern = new RegExp(denylist?.slice(1, -1) ?? "");
    // Every path under /v1/ is excluded, whatever follows, not a short list of known routes.
    for (const path of [
      "/v1/",
      "/v1/year",
      "/v1/destinations/x/month",
      "/v1/a/b/c/d",
      "/v1/anything-new",
    ]) {
      expect(pattern.test(path), path).toBe(true);
    }
    expect(pattern.test("/v10/x")).toBe(false);
    expect(pattern.test("/")).toBe(false);
    expect(pattern.test("/destinations/x/month")).toBe(false);
    expect(sw).toContain('createHandlerBoundToURL("index.html")');
  });

  test("the build includes the worker and the manifest", () => {
    const names = listFiles(buildDir()).map((file) => file.slice(buildDir().length + 1));
    expect(names).toContain("sw.js");
    expect(names).toContain("manifest.webmanifest");
  });
});
