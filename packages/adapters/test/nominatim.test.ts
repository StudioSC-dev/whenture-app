import { OSM_ATTRIBUTION, PlacesError } from "@whenture/ports";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NominatimPlaces } from "../src/nominatim/index.ts";
import { OsmConfigError, USER_AGENT } from "../src/osm-shared/osm-http.ts";
import { unlimited } from "../src/osm-shared/rate-limit.ts";
import { fakeFetch, fixture, gaps, jsonResponse } from "./osm-test-support.ts";

function adapter(
  respond: (url: string) => Response | Promise<Response>,
  extra: { config?: unknown; now?: () => number } = {},
) {
  const f = fakeFetch(respond);
  const places = new NominatimPlaces({ fetch: f, rateLimiter: unlimited, ...extra });
  return { f, places };
}

const sensoJi = () => jsonResponse(fixture("nominatim-senso-ji.json"));

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe("nominatim adapter", () => {
  it("maps a recorded Senso-ji response to the port type", async () => {
    const { places } = adapter(sensoJi);
    expect(await places.search("Senso-ji Japan")).toEqual([
      {
        id: "osm:way/173154847",
        nameJa: "浅草寺",
        nameEn: "Senso-ji",
        lat: 35.7147651,
        lng: 139.7966553,
        category: "tourism",
        type: "attraction",
        source: "osm",
        attribution: OSM_ATTRIBUTION,
      },
    ]);
  });

  it("sends the generic User-Agent with no name, email or host in it", async () => {
    const { places, f } = adapter(sensoJi);
    await places.search("Senso-ji");
    expect(f.calls[0]?.headers["User-Agent"]).toBe(USER_AGENT);
    expect(USER_AGENT).toBe("whenture/0.1 (travel planner)");
    expect(USER_AGENT).not.toMatch(/@|https?:|\/(?:home|Users|opt)\/|\.(?:dev|local|com)\b/i);
  });

  it("two instances in one process start requests at least 1 second apart", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { NominatimPlaces: Fresh } = await import("../src/nominatim/index.ts");
    const f = fakeFetch(sensoJi);
    const a = new Fresh({ fetch: f });
    const b = new Fresh({ fetch: f });
    const all = Promise.all([a.search("one"), b.search("two"), a.search("three")]);
    await vi.advanceTimersByTimeAsync(5000);
    await all;
    expect(f.calls).toHaveLength(3);
    const spacing = gaps(f.calls);
    expect(spacing).toHaveLength(2);
    for (const gap of spacing) expect(gap).toBeGreaterThanOrEqual(1000);
  });

  it("with near, biases by a viewbox around both coordinates and does not bound results", async () => {
    const { places, f } = adapter(sensoJi);
    await places.search("temple", { lat: 35.7, lng: 139.8 });
    const url = new URL(f.calls[0]?.url ?? "");
    // viewbox is left,top,right,bottom around the point, half-width 0.2 degrees.
    const box = (url.searchParams.get("viewbox") ?? "").split(",").map(Number);
    expect(box).toHaveLength(4);
    expect(box[0]).toBeCloseTo(139.6, 9);
    expect(box[1]).toBeCloseTo(35.9, 9);
    expect(box[2]).toBeCloseTo(140.0, 9);
    expect(box[3]).toBeCloseTo(35.5, 9);
    expect(url.searchParams.get("bounded")).toBe("0");
  });

  it("without near, sends no location bias", async () => {
    const { places, f } = adapter(sensoJi);
    await places.search("temple");
    const url = new URL(f.calls[0]?.url ?? "");
    expect(url.searchParams.has("viewbox")).toBe(false);
    expect(url.searchParams.has("bounded")).toBe(false);
    expect(url.pathname).toBe("/search");
  });

  it("carries the exported attribution on every mapped result", async () => {
    const many = Array.from({ length: 4 }, (_, i) => ({
      ...(fixture("nominatim-senso-ji.json") as object[])[0],
      osm_id: i + 1,
    }));
    const { places } = adapter(() => jsonResponse(many));
    const results = await places.search("x");
    expect(results).toHaveLength(4);
    expect(results.every((r) => r.attribution === OSM_ATTRIBUTION)).toBe(true);
  });

  it("a repeat query inside the TTL makes no second request", async () => {
    const { places, f } = adapter(sensoJi);
    await places.search("Senso-ji");
    await places.search("Senso-ji");
    expect(f.calls).toHaveLength(1);
  });

  it("maps HTTP 429 to rate_limited", async () => {
    const { places } = adapter(() => new Response("slow down", { status: 429 }));
    await expect(places.search("x")).rejects.toMatchObject({ reason: "rate_limited" });
  });

  it.each([500, 502, 503, 504])("maps HTTP %i to unavailable", async (status) => {
    const { places } = adapter(() => new Response("oops", { status }));
    await expect(places.search("x")).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("maps a network error to unavailable", async () => {
    const { places } = adapter(() => {
      throw new TypeError("fetch failed");
    });
    const error = await places.search("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlacesError);
    expect(error).toMatchObject({ reason: "unavailable" });
  });

  it.each([
    ["not JSON", () => new Response("<html>", { status: 200 })],
    ["wrong shape", () => jsonResponse({ error: "x" })],
    ["bad item", () => jsonResponse([{ osm_type: "way" }])],
    [
      "bad coordinates",
      () =>
        jsonResponse([
          { osm_type: "node", osm_id: 1, lat: "north", lon: "1", category: "a", type: "b" },
        ]),
    ],
  ])("a malformed body (%s) is unavailable and only a PlacesError escapes", async (_n, respond) => {
    const { places } = adapter(respond);
    const error = await places.search("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlacesError);
    expect(error).toMatchObject({ reason: "unavailable" });
  });

  it("returns at most 10 results with category, type and source", async () => {
    const base = (fixture("nominatim-senso-ji.json") as object[])[0];
    const twelve = Array.from({ length: 12 }, (_, i) => ({ ...base, osm_id: i + 1 }));
    const { places, f } = adapter(() => jsonResponse(twelve));
    const results = await places.search("senso");
    expect(results).toHaveLength(10);
    expect(results[0]).toMatchObject({ category: "tourism", type: "attraction", source: "osm" });
    expect(new URL(f.calls[0]?.url ?? "").searchParams.get("limit")).toBe("10");
  });

  it("reuses the cache for equivalent normalized queries, refetches on a changed near", async () => {
    const { places, f } = adapter(sensoJi);
    const near = { lat: 35.7, lng: 139.8 };
    await places.search("  Senso-ji   Japan ", near);
    await places.search("Senso-ji Japan", near);
    expect(f.calls).toHaveLength(1);
    await places.search("Senso-ji Japan", { lat: 35.7, lng: 139.9 });
    expect(f.calls).toHaveLength(2);
    await places.search("Senso-ji Japan");
    expect(f.calls).toHaveLength(3);
  });

  it("refetches after the TTL expires", async () => {
    let clock = 1_000;
    const { places, f } = adapter(sensoJi, {
      config: { cacheTtlMs: 5000 },
      now: () => clock,
    });
    await places.search("a");
    clock += 4999;
    await places.search("a");
    expect(f.calls).toHaveLength(1);
    clock += 1;
    await places.search("a");
    expect(f.calls).toHaveLength(2);
  });

  it("uses the configured base URL", async () => {
    const { places, f } = adapter(sensoJi, {
      config: { baseUrl: "http://nominatim.internal:8080/" },
    });
    await places.search("x");
    expect(f.calls[0]?.url.startsWith("http://nominatim.internal:8080/search?")).toBe(true);
  });

  it.each([
    ["bad URL", { baseUrl: "not a url" }],
    ["wrong scheme", { baseUrl: "ftp://example.com" }],
    ["negative TTL", { cacheTtlMs: -1 }],
    ["fractional TTL", { cacheTtlMs: 1.5 }],
    ["unknown key", { baseUrl: "https://example.com", extra: 1 }],
    ["not an object", "https://example.com"],
  ])("invalid configuration (%s) fails before any fetch", (_n, config) => {
    const f = fakeFetch(sensoJi);
    expect(() => new NominatimPlaces({ fetch: f, config })).toThrow(OsmConfigError);
    expect(f.calls).toHaveLength(0);
  });

  it.each(["", "   ", "\n\t"])("a blank query (%j) is bad_request without a fetch", async (q) => {
    const { places, f } = adapter(sensoJi);
    await expect(places.search(q)).rejects.toMatchObject({ reason: "bad_request" });
    expect(f.calls).toHaveLength(0);
  });

  it("HTTP 400 is bad_request, and an invalid near is bad_request without a fetch", async () => {
    const { places, f } = adapter(() => new Response("bad", { status: 400 }));
    await expect(places.search("x")).rejects.toMatchObject({ reason: "bad_request" });
    await expect(places.search("y", { lat: 91, lng: 0 })).rejects.toMatchObject({
      reason: "bad_request",
    });
    expect(f.calls).toHaveLength(1);
  });

  it("skips a derived row without an OSM object and keeps the valid candidates", async () => {
    const [senso] = fixture("nominatim-senso-ji.json") as object[];
    const postcode = {
      place_id: 9,
      category: "place",
      type: "postcode",
      lat: "35.71",
      lon: "139.79",
      name: "111-0032",
    };
    const { places } = adapter(() => jsonResponse([postcode, senso, postcode]));
    const results = await places.search("111-0032");
    expect(results.map((r) => r.id)).toEqual(["osm:way/173154847"]);
  });

  it("applies the 10 cap after skipping derived rows", async () => {
    const [senso] = fixture("nominatim-senso-ji.json") as object[];
    const derived = { category: "place", type: "postcode", lat: "1", lon: "2" };
    const rows = [
      ...Array.from({ length: 5 }, () => derived),
      ...Array.from({ length: 12 }, (_, i) => ({ ...senso, osm_id: i + 1 })),
    ];
    const { places } = adapter(() => jsonResponse(rows));
    expect(await places.search("x")).toHaveLength(10);
  });

  it.each([
    ["an object instead of a list", { results: [] }],
    ["a string", "[]"],
    ["null", null],
    ["a non-object row", [42]],
  ])("rejects a bad envelope (%s) as unavailable", async (_n, body) => {
    const { places } = adapter(() => jsonResponse(body));
    await expect(places.search("x")).rejects.toMatchObject({ reason: "unavailable" });
  });

  it.each([
    ["whitespace", " ", "139.7"],
    ["empty", "", "139.7"],
    ["hex", "0x10", "139.7"],
    ["exponent", "1e1", "139.7"],
    ["padded", " 35.7", "139.7"],
    ["latitude out of range", "91", "139.7"],
    ["longitude out of range", "35.7", "180.5"],
    ["longitude hex", "35.7", "0xff"],
  ])("rejects malformed coordinates (%s) as unavailable, before the cap", async (_n, lat, lon) => {
    const [senso] = fixture("nominatim-senso-ji.json") as object[];
    const bad = { ...senso, osm_id: 99, lat, lon };
    const rows = [...Array.from({ length: 10 }, (_, i) => ({ ...senso, osm_id: i + 1 })), bad];
    const { places } = adapter(() => jsonResponse(rows));
    await expect(places.search("x")).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("has no autocomplete surface: search is the only public method", () => {
    const names = Object.getOwnPropertyNames(NominatimPlaces.prototype).filter(
      (n) => n !== "constructor",
    );
    expect(names).toEqual(["search"]);
  });
});
