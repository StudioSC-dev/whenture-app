import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PlaceSearchResult } from "@whenture/contracts";
import { OSM_ATTRIBUTION } from "@whenture/ports";
import { FakePlaces } from "@whenture/ports/fakes";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { apiEnvSchema } from "../../src/env.ts";
import { placesFor } from "../../src/main.ts";
import { repoRoot, startApi } from "../helpers.ts";
import {
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tokyoKyoto,
} from "../trips/harness.ts";
import { clearLookups, runnerFor } from "./spy.ts";

/* AC13: places composition and config. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

beforeEach(async () => {
  await clearLookups(h.owner);
});

const fixture = (name: string): string =>
  readFileSync(join(repoRoot, "packages/adapters/test/fixtures", name), "utf8");

const NOMINATIM = "https://search.places.test";
const OVERPASS = "https://details.places.test/api/interpreter";
const unlimited = { async wait() {} };

describe("places composition and config", () => {
  it("PLACES_PROVIDER unset or fake gives FakePlaces", () => {
    expect(placesFor({ PLACES_PROVIDER: "fake" })).toBeInstanceOf(FakePlaces);
    // The schema default when the variable is unset; empty base URLs count as unset.
    const env = apiEnvSchema.parse({
      API_DATABASE_URL: "postgres://api_test:x@localhost:5432/whenture",
      OIDC_ISSUER: "https://issuer.places.test",
      OIDC_AUDIENCE: "whenture",
      NOMINATIM_BASE_URL: "",
      OVERPASS_BASE_URL: "",
    });
    expect(env.PLACES_PROVIDER).toBe("fake");
    expect(env.NOMINATIM_BASE_URL).toBeUndefined();
    expect(placesFor(env)).toBeInstanceOf(FakePlaces);
    expect(apiEnvSchema.safeParse({ ...env, PLACES_PROVIDER: "google" }).success).toBe(false);
  });

  it("any other PLACES_PROVIDER stops startup before listening; fake starts", async () => {
    const { apiUrl } = inject("db");
    const bad = await startApi(apiUrl, { PLACES_PROVIDER: "google" });
    expect(bad.listening).toBe(false);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("PLACES_PROVIDER");
    const good = await startApi(apiUrl, { PLACES_PROVIDER: "fake" });
    expect(good.listening).toBe(true);
  });

  it("under osm, search goes only to Nominatim and details only to Overpass, at the configured URLs", async () => {
    const urls: string[] = [];
    const fetchDouble = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      urls.push(url);
      const body = url.startsWith(NOMINATIM)
        ? fixture("nominatim-senso-ji.json")
        : fixture("overpass-senso-ji.json");
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    };
    const places = placesFor(
      { PLACES_PROVIDER: "osm", NOMINATIM_BASE_URL: NOMINATIM, OVERPASS_BASE_URL: OVERPASS },
      { fetch: fetchDouble as typeof fetch, rateLimiter: unlimited },
    );
    const found = await places.search("Senso-ji", { lat: 35.71, lng: 139.79 });
    expect(found[0]).toMatchObject({ id: "osm:way/173154847", attribution: OSM_ATTRIBUTION });
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url.startsWith(`${NOMINATIM}/search?`), url).toBe(true);

    urls.length = 0;
    const details = await places.details("osm:way/173154847");
    expect(details).toMatchObject({
      openingHours: "Mo-Su 06:00-17:00",
      attribution: OSM_ATTRIBUTION,
    });
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url.startsWith(`${OVERPASS}?data=`), url).toBe(true);
  });

  it("a fake provider reference passes through search, save and itinerary read with its attribution", async () => {
    const runner = runnerFor(h, placesFor({ PLACES_PROVIDER: "fake" }));
    const searchId = newId();
    expect(
      (await h.call(alice, "POST", "/v1/place-searches", { id: searchId, query: "Skytree" }))
        .status,
    ).toBe(202);
    await runner.tick();
    const result = PlaceSearchResult.parse(
      (await h.call(alice, "GET", `/v1/place-searches/${searchId}`)).body,
    );
    if (result.status !== "done") throw new Error(`expected done, got ${result.status}`);
    const [candidate] = result.candidates ?? [];
    if (candidate === undefined) throw new Error("no candidate");
    expect(candidate).toMatchObject({
      providerRef: "osm:node/1000000001",
      attribution: OSM_ATTRIBUTION,
    });

    const tripId = await h.createTrip(alice, tokyoKyoto());
    const stopId = newId();
    await h.apply(alice, tripId, [
      stopAdd({
        id: stopId,
        title: candidate.nameEn,
        place: {
          source: "saved",
          providerRef: candidate.providerRef,
          name: candidate.nameEn,
          lat: candidate.lat,
          lng: candidate.lng,
          attribution: candidate.attribution,
        },
      }),
    ]);
    const stop = (await h.itinerary(alice, tripId)).stops.find((s) => s.id === stopId);
    expect(stop?.place).toMatchObject({
      source: "saved",
      providerRef: candidate.providerRef,
      name: "Tokyo Skytree",
      attribution: OSM_ATTRIBUTION,
    });

    // The same candidate saved again without its attribution.
    const bare = newId();
    await h.apply(alice, tripId, [
      stopAdd({
        id: bare,
        afterStopId: stopId,
        title: candidate.nameEn,
        place: {
          source: "saved",
          providerRef: candidate.providerRef,
          name: candidate.nameEn,
          lat: candidate.lat,
          lng: candidate.lng,
        },
      }),
    ]);
    const snapshots = await h.owner<{ id: string; snap: Record<string, unknown> }[]>`
      SELECT id, place_snapshot AS snap FROM app.stop WHERE id IN (${stopId}, ${bare})`;
    const withAttribution = snapshots.find((r) => r.id === stopId)?.snap;
    const without = snapshots.find((r) => r.id === bare)?.snap;
    expect(withAttribution).toMatchObject({
      providerRef: "osm:node/1000000001",
      attribution: OSM_ATTRIBUTION,
    });
    expect(without).toMatchObject({ providerRef: "osm:node/1000000001" });
    expect(without).not.toHaveProperty("attribution");
  });

  it("under osm, empty provider URL variables use the adapters' default URLs, as when unset", async () => {
    const base = {
      API_DATABASE_URL: "postgres://api_test:x@localhost:5432/whenture",
      OIDC_ISSUER: "https://issuer.places.test",
      OIDC_AUDIENCE: "whenture",
      PLACES_PROVIDER: "osm",
    };
    /** The URLs one search and one details call fetch under the parsed environment. */
    async function urlsUnder(vars: Record<string, string>) {
      const env = apiEnvSchema.parse({ ...base, ...vars });
      const fetched: { search: string[]; details: string[] } = { search: [], details: [] };
      let phase: "search" | "details" = "search";
      const fetchDouble = async (input: string | URL | Request): Promise<Response> => {
        fetched[phase].push(String(input));
        const body =
          phase === "search"
            ? fixture("nominatim-senso-ji.json")
            : fixture("overpass-senso-ji.json");
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const places = placesFor(env, { fetch: fetchDouble as typeof fetch, rateLimiter: unlimited });
      await places.search("Senso-ji", { lat: 35.71, lng: 139.79 });
      phase = "details";
      await places.details("osm:way/173154847");
      return fetched;
    }
    const unset = await urlsUnder({});
    const empty = await urlsUnder({ NOMINATIM_BASE_URL: "", OVERPASS_BASE_URL: "" });
    expect(unset.search.length).toBeGreaterThan(0);
    expect(unset.details.length).toBeGreaterThan(0);
    expect(empty).toEqual(unset);
    for (const url of [...empty.search, ...empty.details]) {
      expect(url.startsWith("https://"), url).toBe(true);
    }
    const configured = await urlsUnder({
      NOMINATIM_BASE_URL: NOMINATIM,
      OVERPASS_BASE_URL: OVERPASS,
    });
    expect(configured.search[0]?.startsWith(NOMINATIM)).toBe(true);
    expect(configured.details[0]?.startsWith(OVERPASS)).toBe(true);
    expect(new URL(empty.search[0] ?? "").origin).not.toBe(new URL(NOMINATIM).origin);
    expect(new URL(empty.details[0] ?? "").origin).not.toBe(new URL(OVERPASS).origin);
  });
});
