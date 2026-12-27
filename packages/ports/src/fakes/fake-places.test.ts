import { describe, expect, it } from "vitest";
import {
  OSM_ATTRIBUTION,
  type PlaceDetails,
  PlacesError,
  type PlacesErrorReason,
} from "../index.ts";
import { FakePlaces, PLACE_FIXTURES } from "./index.ts";

describe("places port and fake", () => {
  it("holds the exact attribution text and link from the P1 offline-fields table", () => {
    expect(OSM_ATTRIBUTION).toBe(
      "© OpenStreetMap contributors. Available under the Open Database License. https://www.openstreetmap.org/copyright",
    );
  });

  it("search returns fixture candidates carrying the attribution", async () => {
    const results = await new FakePlaces().search("senso");
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      id: "osm:way/173154847",
      nameJa: "浅草寺",
      nameEn: "Senso-ji",
      lat: 35.7147651,
      lng: 139.7966553,
      category: "tourism",
      type: "attraction",
      source: "osm",
      attribution: OSM_ATTRIBUTION,
    });
    expect(results[0]).not.toHaveProperty("openingHours");
  });

  it("search matches Japanese names, ignores near, and caps at 10", async () => {
    const places = new FakePlaces();
    expect(await places.search("浅草", { lat: 0, lng: 0 })).toHaveLength(1);
    const many = Array.from({ length: 15 }, (_, i) => ({
      ...(PLACE_FIXTURES[0] as PlaceDetails),
      id: `osm:node/${i + 1}`,
    }));
    expect(await new FakePlaces(many).search("senso")).toHaveLength(10);
  });

  it("details returns the fixture with raw hours and the attribution", async () => {
    const details = await new FakePlaces().details("osm:way/173154847");
    expect(details).toEqual({
      id: "osm:way/173154847",
      nameJa: "浅草寺",
      nameEn: "Senso-ji",
      lat: 35.7147651,
      lng: 139.7966553,
      category: "tourism",
      type: "attraction",
      source: "osm",
      attribution: OSM_ATTRIBUTION,
      openingHours: "Mo-Su 06:00-17:00",
    });
  });

  it("forces the OSM attribution on injected OSM fixtures", async () => {
    const injected = { ...(PLACE_FIXTURES[0] as PlaceDetails), attribution: "custom" };
    const places = new FakePlaces([injected]);
    expect((await places.search("senso"))[0]?.attribution).toBe(OSM_ATTRIBUTION);
    expect((await places.details(injected.id))?.attribution).toBe(OSM_ATTRIBUTION);
  });

  it("with near, lists the nearest match first and keeps distant matches", async () => {
    const [senso, sky] = PLACE_FIXTURES as readonly [PlaceDetails, PlaceDetails];
    const both = [
      { ...senso, nameEn: "Temple A" },
      { ...sky, nameEn: "Temple B", lat: 34.9, lng: 135.7 },
    ];
    const places = new FakePlaces(both);
    expect(
      (await places.search("temple", { lat: 35.71, lng: 139.8 })).map((p) => p.nameEn),
    ).toEqual(["Temple A", "Temple B"]);
    expect((await places.search("temple", { lat: 34.9, lng: 135.7 })).map((p) => p.nameEn)).toEqual(
      ["Temple B", "Temple A"],
    );
  });

  it("details returns null for an unknown id", async () => {
    expect(await new FakePlaces().details("osm:node/999")).toBeNull();
  });

  it("a blank query is bad_request", async () => {
    await expect(new FakePlaces().search("   ")).rejects.toMatchObject({ reason: "bad_request" });
  });

  it.each<PlacesErrorReason>(["rate_limited", "unavailable", "bad_request"])(
    "throws %s from both calls when told to, and recovers on null",
    async (reason) => {
      const places = new FakePlaces();
      places.failWith(reason);
      for (const call of [
        () => places.search("senso"),
        () => places.details("osm:way/173154847"),
      ]) {
        const error = await call().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(PlacesError);
        expect(error).toMatchObject({ reason });
      }
      places.failWith(null);
      expect(await places.search("senso")).toHaveLength(1);
    },
  );
});
