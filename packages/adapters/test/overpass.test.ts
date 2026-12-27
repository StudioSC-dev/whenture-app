import { OSM_ATTRIBUTION, PlacesError } from "@whenture/ports";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OsmConfigError, USER_AGENT } from "../src/osm-shared/osm-http.ts";
import { unlimited } from "../src/osm-shared/rate-limit.ts";
import { OverpassPlaces } from "../src/overpass/index.ts";
import { fakeFetch, fixture, gaps, jsonResponse } from "./osm-test-support.ts";

function adapter(
  respond: (url: string) => Response | Promise<Response>,
  extra: { config?: unknown; now?: () => number } = {},
) {
  const f = fakeFetch(respond);
  const places = new OverpassPlaces({ fetch: f, rateLimiter: unlimited, ...extra });
  return { f, places };
}

/** Replays an object whose type and number match the one in the request. */
function matching(url: string): Response {
  const data = new URL(url).searchParams.get("data") ?? "";
  const m = /(node|way|relation)\((\d+)\)/.exec(data);
  return jsonResponse({
    elements: [
      {
        type: m?.[1],
        id: Number(m?.[2]),
        center: { lat: 35.7, lng: 0, lon: 139.8 },
        tags: { name: "Somewhere", tourism: "museum" },
      },
    ],
  });
}

const sensoJi = () => jsonResponse(fixture("overpass-senso-ji.json"));
const SENSO = "osm:way/173154847";

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe("overpass adapter", () => {
  it("passes opening_hours through as the raw string, with the shared fields and attribution", async () => {
    const { places } = adapter(sensoJi);
    expect(await places.details(SENSO)).toEqual({
      id: SENSO,
      nameJa: "浅草寺",
      nameEn: "Senso-ji",
      lat: 35.7147651,
      lng: 139.7966553,
      category: "tourism",
      type: "attraction",
      source: "osm",
      attribution: OSM_ATTRIBUTION,
      openingHours: "Mo-Su 06:00-17:00",
      website: "https://www.senso-ji.jp/",
      phone: "+81 3-3842-0181",
    });
  });

  it("an object with no hours, website or phone has none of those fields", async () => {
    const { places } = adapter(() => jsonResponse(fixture("overpass-no-hours.json")));
    const details = await places.details("osm:node/1000000002");
    expect(details).not.toBeNull();
    expect(details).not.toHaveProperty("openingHours");
    expect(details).not.toHaveProperty("website");
    expect(details).not.toHaveProperty("phone");
    expect(details).toMatchObject({
      nameEn: "Tokyo Station",
      category: "railway",
      type: "station",
      lat: 35.6812,
      lng: 139.7671,
      attribution: OSM_ATTRIBUTION,
    });
  });

  it("same number, different type: asks for the requested type and maps the matching object", async () => {
    const { places, f } = adapter(matching);
    const node = await places.details("osm:node/77");
    const rel = await places.details("osm:relation/77");
    expect(node?.id).toBe("osm:node/77");
    expect(rel?.id).toBe("osm:relation/77");
    expect(f.calls).toHaveLength(2);
  });

  it("a missing object gives null", async () => {
    const { places } = adapter(() => jsonResponse(fixture("overpass-empty.json")));
    expect(await places.details("osm:node/42")).toBeNull();
  });

  it("the request uses the type and number from the id", async () => {
    const { places, f } = adapter(sensoJi);
    await places.details(SENSO);
    const url = new URL(f.calls[0]?.url ?? "");
    expect(url.searchParams.get("data")).toBe(
      "[out:json][timeout:25];way(173154847);out tags center;",
    );
  });

  it("sends the generic User-Agent", async () => {
    const { places, f } = adapter(sensoJi);
    await places.details(SENSO);
    expect(f.calls[0]?.headers["User-Agent"]).toBe(USER_AGENT);
  });

  it("two instances in one process start requests at least 1 second apart", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { OverpassPlaces: Fresh } = await import("../src/overpass/index.ts");
    const f = fakeFetch(matching);
    const a = new Fresh({ fetch: f });
    const b = new Fresh({ fetch: f });
    const all = Promise.all([
      a.details("osm:way/1"),
      b.details("osm:way/2"),
      a.details("osm:way/3"),
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    await all;
    const spacing = gaps(f.calls);
    expect(spacing).toHaveLength(2);
    for (const gap of spacing) expect(gap).toBeGreaterThanOrEqual(1000);
  });

  it("maps 429 to rate_limited, 5xx and network errors to unavailable", async () => {
    await expect(
      adapter(() => new Response("", { status: 429 })).places.details(SENSO),
    ).rejects.toMatchObject({ reason: "rate_limited" });
    for (const status of [500, 502, 504]) {
      await expect(
        adapter(() => new Response("at capacity", { status })).places.details(SENSO),
      ).rejects.toMatchObject({ reason: "unavailable" });
    }
    const net = await adapter(() => {
      throw new TypeError("fetch failed");
    })
      .places.details(SENSO)
      .catch((e: unknown) => e);
    expect(net).toBeInstanceOf(PlacesError);
    expect(net).toMatchObject({ reason: "unavailable" });
  });

  it.each([
    ["not JSON", () => new Response("<html>", { status: 200 })],
    ["wrong shape", () => jsonResponse({ remark: "runtime error" })],
    [
      "no coordinates",
      () => jsonResponse({ elements: [{ type: "way", id: 173154847, tags: { name: "x" } }] }),
    ],
    [
      "a runtime-error remark",
      () =>
        jsonResponse({
          elements: [],
          remark: 'runtime error: Query timed out in "query" at line 1 after 26 seconds.',
        }),
    ],
    [
      "an out-of-memory remark",
      () => jsonResponse({ elements: [], remark: "runtime error: Query ran out of memory" }),
    ],
    [
      "another object of the same number but a different type",
      () => jsonResponse({ elements: [{ type: "node", id: 173154847, lat: 1, lon: 2, tags: {} }] }),
    ],
    [
      "another object number",
      () =>
        jsonResponse({ elements: [{ type: "way", id: 5, center: { lat: 1, lon: 2 }, tags: {} }] }),
    ],
    [
      "more than one element",
      () =>
        jsonResponse({
          elements: [
            { type: "way", id: 173154847, center: { lat: 1, lon: 2 }, tags: {} },
            { type: "way", id: 173154847, center: { lat: 1, lon: 2 }, tags: {} },
          ],
        }),
    ],
  ])("a malformed body (%s) is unavailable and only a PlacesError escapes", async (_n, respond) => {
    const error = await adapter(respond)
      .places.details(SENSO)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlacesError);
    expect(error).toMatchObject({ reason: "unavailable" });
  });

  it("repeating an id inside the TTL reuses the response; another id or expiry refetches", async () => {
    let clock = 0;
    const { places, f } = adapter(matching, { config: { cacheTtlMs: 1000 }, now: () => clock });
    await places.details(SENSO);
    await places.details(SENSO);
    expect(f.calls).toHaveLength(1);
    await places.details("osm:way/999");
    expect(f.calls).toHaveLength(2);
    clock = 1000;
    await places.details(SENSO);
    expect(f.calls).toHaveLength(3);
  });

  it.each([
    "",
    "way/1",
    "osm:way/",
    "osm:way/0",
    "osm:way/01",
    "osm:area/1",
    "osm:way/1;out",
    "osm:node/-3",
  ])("a malformed id (%j) is bad_request without a fetch", async (id) => {
    const { places, f } = adapter(sensoJi);
    await expect(places.details(id)).rejects.toMatchObject({ reason: "bad_request" });
    expect(f.calls).toHaveLength(0);
  });

  it("HTTP 400 is bad_request", async () => {
    const { places } = adapter(() => new Response("syntax error", { status: 400 }));
    await expect(places.details(SENSO)).rejects.toMatchObject({ reason: "bad_request" });
  });

  it("uses the configured base URL and rejects invalid configuration before any fetch", async () => {
    const { places, f } = adapter(sensoJi, {
      config: { baseUrl: "http://overpass.internal/api/interpreter" },
    });
    await places.details(SENSO);
    expect(f.calls[0]?.url.startsWith("http://overpass.internal/api/interpreter?data=")).toBe(true);
    const g = fakeFetch(sensoJi);
    expect(() => new OverpassPlaces({ fetch: g, config: { baseUrl: "nope" } })).toThrow(
      OsmConfigError,
    );
    expect(g.calls).toHaveLength(0);
  });

  it("has no search method: details is the only public method", () => {
    const names = Object.getOwnPropertyNames(OverpassPlaces.prototype).filter(
      (n) => n !== "constructor",
    );
    expect(names).toEqual(["details"]);
  });
});
