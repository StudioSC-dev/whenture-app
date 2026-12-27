import { describe, expect, it } from "vitest";
import {
  appleMapsDirectionsUrl,
  googleMapsDirectionsUrl,
  type LinkMode,
} from "../src/map-links.ts";

const from = { lat: 35.7147651, lng: 139.7966553 };
const to = { lat: 35.7100627, lng: 139.8107004 };
const modes: LinkMode[] = ["walking", "transit", "driving"];

describe("deep links", () => {
  it.each([
    ["walking", "walking"],
    ["transit", "transit"],
    ["driving", "driving"],
  ] as const)("google, %s", (mode, travelmode) => {
    expect(googleMapsDirectionsUrl(from, to, mode)).toBe(
      `https://www.google.com/maps/dir/?api=1&origin=35.7147651%2C139.7966553&destination=35.7100627%2C139.8107004&travelmode=${travelmode}`,
    );
  });

  it.each([
    ["walking", "w"],
    ["transit", "r"],
    ["driving", "d"],
  ] as const)("apple, %s", (mode, flag) => {
    expect(appleMapsDirectionsUrl(from, to, mode)).toBe(
      `https://maps.apple.com/?saddr=35.7147651%2C139.7966553&daddr=35.7100627%2C139.8107004&dirflg=${flag}`,
    );
  });

  const builders = [
    ["google", googleMapsDirectionsUrl, "origin", "destination"],
    ["apple", appleMapsDirectionsUrl, "saddr", "daddr"],
  ] as const;

  describe.each(builders)("%s endpoints", (_label, build, fromKey, toKey) => {
    it("keeps both coordinates with names absent", () => {
      const url = new URL(build(from, to, "walking"));
      expect(url.searchParams.get(fromKey)).toBe("35.7147651,139.7966553");
      expect(url.searchParams.get(toKey)).toBe("35.7100627,139.8107004");
    });

    it("with Japanese names supplied, keeps both coordinates and puts no name in the URL", () => {
      const raw = build(
        { ...from, name: "浅草寺" },
        { ...to, name: "東京スカイツリー" },
        "transit",
      );
      expect(raw).not.toContain("浅草寺");
      expect(raw).not.toContain(encodeURIComponent("浅草寺"));
      expect(raw).not.toContain(encodeURIComponent("東京スカイツリー"));
      expect(raw).not.toContain("@");
      const url = new URL(raw);
      expect(url.searchParams.get(fromKey)).toBe("35.7147651,139.7966553");
      expect(url.searchParams.get(toKey)).toBe("35.7100627,139.8107004");
    });

    it("carries no key, token or account parameter", () => {
      for (const mode of modes) {
        const url = new URL(build({ ...from, name: "A" }, { ...to, name: "B" }, mode));
        for (const key of url.searchParams.keys()) {
          expect(key).not.toMatch(/key|token|account|auth|client|signature/i);
        }
      }
    });
  });
});
