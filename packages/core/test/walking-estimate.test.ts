import { describe, expect, it } from "vitest";
import {
  DEFAULT_DETOUR_FACTOR,
  DEFAULT_WALKING_SPEED_KMH,
  EARTH_RADIUS_METERS,
  walkingEstimate,
} from "../src/walking-estimate.ts";

// Hand work. R = 6,371,000 m. One degree of latitude along a meridian is an arc of
// R * pi / 180 = 111,194.9266 m. Default detour 1.3, default speed 4.5 km/h = 75 m a minute.
const ONE_DEGREE = (EARTH_RADIUS_METERS * Math.PI) / 180;

describe("walking estimate", () => {
  it("uses the documented default constants", () => {
    expect(EARTH_RADIUS_METERS).toBe(6_371_000);
    expect(DEFAULT_DETOUR_FACTOR).toBe(1.3);
    expect(DEFAULT_WALKING_SPEED_KMH).toBe(4.5);
  });

  const cases: ReadonlyArray<{
    name: string;
    from: { lat: number; lng: number };
    to: { lat: number; lng: number };
    options?: { detourFactor?: number; speedKmh?: number };
    meters: number;
    minutes: number;
  }> = [
    {
      // 111,194.9266 * 1.3 = 144,553.4046 m; / 75 = 1,927.38 -> 1,928
      name: "1 degree of latitude, defaults",
      from: { lat: 0, lng: 0 },
      to: { lat: 1, lng: 0 },
      meters: ONE_DEGREE * 1.3,
      minutes: 1928,
    },
    {
      // 0.01 degree of longitude at the equator = 1,111.9493 m; * 1.3 = 1,445.5340; / 75 = 19.27 -> 20
      name: "0.01 degree of longitude at the equator, defaults",
      from: { lat: 0, lng: 0 },
      to: { lat: 0, lng: 0.01 },
      meters: (ONE_DEGREE / 100) * 1.3,
      minutes: 20,
    },
    {
      // 0.00001 degree = 1.1119 m; * 1.3 = 1.4455 m; / 75 = 0.019 -> rounds up to 1
      name: "a few metres still costs a whole minute",
      from: { lat: 0, lng: 0 },
      to: { lat: 0.00001, lng: 0 },
      meters: (ONE_DEGREE / 100_000) * 1.3,
      minutes: 1,
    },
    {
      // Senso-ji to Tokyo Skytree: haversine 1,371.6434 m; * 1.3 = 1,783.1364 m; / 75 = 23.78 -> 24
      name: "Senso-ji to Tokyo Skytree, defaults",
      from: { lat: 35.7147651, lng: 139.7966553 },
      to: { lat: 35.7100627, lng: 139.8107004 },
      meters: 1783.1364080970427,
      minutes: 24,
    },
    {
      // factor 1.0: 111,194.9266 m; / 75 = 1,482.60 -> 1,483
      name: "1 degree of latitude, detour factor 1.0",
      from: { lat: 0, lng: 0 },
      to: { lat: 1, lng: 0 },
      options: { detourFactor: 1 },
      meters: ONE_DEGREE,
      minutes: 1483,
    },
    {
      // 5 km/h = 83.3333 m a minute; 144,553.4046 / 83.3333 = 1,734.64 -> 1,735
      name: "1 degree of latitude, speed 5 km/h",
      from: { lat: 0, lng: 0 },
      to: { lat: 1, lng: 0 },
      options: { speedKmh: 5 },
      meters: ONE_DEGREE * 1.3,
      minutes: 1735,
    },
    {
      // factor 1.0 and 3 km/h = 50 m a minute: 1,111.9493 / 50 = 22.24 -> 23
      name: "0.01 degree of longitude, factor 1.0 and speed 3 km/h",
      from: { lat: 0, lng: 0 },
      to: { lat: 0, lng: 0.01 },
      options: { detourFactor: 1, speedKmh: 3 },
      meters: ONE_DEGREE / 100,
      minutes: 23,
    },
  ];

  it.each(cases)("$name", ({ from, to, options, meters, minutes }) => {
    const result = walkingEstimate(from, to, options);
    expect(result.meters).toBeCloseTo(meters, 6);
    expect(result.minutes).toBe(minutes);
  });

  it("identical points give 0 metres and 0 minutes", () => {
    const p = { lat: 35.7147651, lng: 139.7966553 };
    expect(walkingEstimate(p, p)).toEqual({ meters: 0, minutes: 0 });
  });

  it("returns the distance before rounding and rounds the minutes up", () => {
    const result = walkingEstimate({ lat: 0, lng: 0 }, { lat: 0, lng: 0.01 });
    expect(Number.isInteger(result.meters)).toBe(false);
    expect(result.minutes).toBe(Math.ceil(result.meters / 75));
    expect(result.minutes).toBeGreaterThan(result.meters / 75);
  });

  it("rejects a non-positive factor or speed", () => {
    const a = { lat: 0, lng: 0 };
    const b = { lat: 1, lng: 1 };
    expect(() => walkingEstimate(a, b, { detourFactor: 0 })).toThrow(RangeError);
    expect(() => walkingEstimate(a, b, { speedKmh: -1 })).toThrow(RangeError);
    expect(() => walkingEstimate(a, b, { speedKmh: Number.NaN })).toThrow(RangeError);
  });
});
