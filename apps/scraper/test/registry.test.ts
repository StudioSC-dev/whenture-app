import { describe, expect, it } from "vitest";
import { parseCommand } from "../src/cli.ts";
import {
  buildRegistry,
  captureCliNames,
  type ExtraSource,
  getCaptureTarget,
  registeredSources,
  resolveSources,
  type SourceOptions,
  sourceIdFromCliName,
} from "../src/sources/registry.ts";
import { stubSource } from "../src/sources/stub/index.ts";
import type { CaptureTarget, PriceSource } from "../src/sources/types.ts";
import { EXPECTED_CAPTURE_NAMES, EXPECTED_SOURCES, OVERLAY } from "./overlay.ts";

/** A made-up extra source standing in for a private price source client. */
function fakeExtra(): { extra: ExtraSource; made: SourceOptions[] } {
  const made: SourceOptions[] = [];
  const source: PriceSource = {
    id: "booking",
    capabilities: { monthCalendar: false, exactDates: false, hotelSearch: true },
    needsPage: true,
  };
  const capture: CaptureTarget = {
    source: "booking",
    startUrl: () => "https://booking.invalid/",
    run: async () => {},
  };
  const extra: ExtraSource = {
    source,
    create: (opts) => {
      made.push(opts);
      return { ...source, paced: true };
    },
    capture,
  };
  return { extra, made };
}

describe("stub-only registry", () => {
  const r = buildRegistry([]);

  it("registers the stub and nothing else", () => {
    expect(r.registeredSources()).toEqual(["stub"]);
    expect(r.getSource("stub")).toBe(stubSource);
    expect(r.resolveSources(["stub"])).toEqual([stubSource]);
    expect(r.captureCliNames()).toEqual([]);
  });

  it("rejects a google_flights run naming SCRAPER_SOURCES, and google-flights as a capture source", () => {
    expect(() => r.resolveSources(["google_flights"])).toThrow(
      /^SCRAPER_SOURCES: no implementation for google_flights \(have: stub\)$/,
    );
    expect(r.sourceIdFromCliName("google-flights")).toBeUndefined();
    expect(r.getCaptureTarget("google_flights")).toBeUndefined();
  });
});

describe("fake extra", () => {
  it("registers its source, its factory and its capture target", () => {
    const { extra, made } = fakeExtra();
    const r = buildRegistry([extra]);
    expect(r.registeredSources()).toEqual(["stub", "booking"]);
    expect(r.getSource("booking")).toBe(extra.source);

    const [built] = r.resolveSources(["booking"], { pacingScale: 0.5 });
    expect(made).toEqual([{ pacingScale: 0.5 }]);
    expect(built).toMatchObject({ id: "booking", paced: true });

    expect(r.sourceIdFromCliName("booking")).toBe("booking");
    expect(r.getCaptureTarget("booking")).toBe(extra.capture);
    expect(r.captureCliNames()).toEqual(["booking"]);
  });

  it("uses the source as it is when it has no factory, and offers no capture without steps", () => {
    const { extra } = fakeExtra();
    const r = buildRegistry([{ source: extra.source }]);
    expect(r.resolveSources(["booking"])).toEqual([extra.source]);
    expect(r.sourceIdFromCliName("booking")).toBeUndefined();
    expect(r.captureCliNames()).toEqual([]);
  });
});

describe("configured registry", () => {
  it("holds exactly the sources this tree should have", () => {
    expect(registeredSources()).toEqual(EXPECTED_SOURCES);
    expect(captureCliNames()).toEqual(EXPECTED_CAPTURE_NAMES);
  });

  it.skipIf(OVERLAY)("public tree: rejects google_flights and google-flights", () => {
    expect(registeredSources()).toEqual(["stub"]);
    expect(() => resolveSources(["google_flights"])).toThrow(
      /^SCRAPER_SOURCES: no implementation for google_flights/,
    );
    expect(sourceIdFromCliName("google-flights")).toBeUndefined();
    expect(
      parseCommand([
        "capture",
        "google-flights",
        "--from",
        "MNL",
        "--to",
        "HKG",
        "--depart",
        "2030-03-06",
      ]),
    ).toEqual({ kind: "error", message: 'unknown source "google-flights" (known: none)' });
  });

  it.runIf(OVERLAY)(
    "overlay tree: resolves google_flights and registers google-flights as a capture target",
    () => {
      expect(registeredSources()).toEqual(["stub", "google_flights"]);
      expect(resolveSources(["google_flights"]).map((s) => s.id)).toEqual(["google_flights"]);
      expect(sourceIdFromCliName("google-flights")).toBe("google_flights");
      expect(getCaptureTarget("google_flights")?.source).toBe("google_flights");
    },
  );
});
