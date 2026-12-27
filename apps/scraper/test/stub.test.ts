import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { getSource, registeredSources, resolveSources } from "../src/sources/registry.ts";
import { createStubSource, STUB_PARSER_VERSION } from "../src/sources/stub/index.ts";

/** A page that throws on any use: the stub must never touch it. */
const NO_PAGE = new Proxy(
  {},
  {
    get(_target, prop) {
      throw new Error(`stub touched page.${String(prop)}`);
    },
  },
) as Page;

describe("stub source", () => {
  const stub = createStubSource({ now: () => new Date("2026-11-17T02:00:00Z") });
  const query = {
    origin: "MNL",
    dest: "HND,NRT",
    cabin: "economy" as const,
    filter: "preferred" as const,
    nights: 10,
    windowStart: "2027-01-01",
    windowEnd: "2027-02-28",
  };

  it("is registered, selectable by id, and needs no page", () => {
    expect(registeredSources()).toContain("stub");
    expect(getSource("stub")?.needsPage).toBe(false);
    expect(resolveSources(["stub"]).map((s) => s.id)).toEqual(["stub"]);
    expect(() => resolveSources(["booking"])).toThrow(/no implementation for booking/);
  });

  it("returns fixed, deterministic observations and raw responses without touching the page", async () => {
    const a = await stub.monthCalendar?.(NO_PAGE, query);
    const b = await stub.monthCalendar?.(NO_PAGE, query);
    expect(a).toEqual(b);
    expect(a?.observations).toHaveLength(59);
    expect(a?.observations[0]).toMatchObject({
      origin: "MNL",
      dest: "HND",
      departDate: "2027-01-01",
      returnDate: "2027-01-11",
      currency: "PHP",
    });
    expect(a?.observations.every((o) => Number.isInteger(o.priceMinor) && o.priceMinor > 0)).toBe(
      true,
    );
    expect(a?.parserVersion).toBe(STUB_PARSER_VERSION);
    expect(a?.blocked).toBe(false);
    expect(a?.raw[0]?.url).toMatch(/^https:\/\/stub\.invalid\//);
    expect(a?.raw[0]?.capturedAt).toBe("2026-11-17T02:00:00.000Z");
  });

  it("covers exact dates and hotels too", async () => {
    const exact = await stub.exactDates?.(NO_PAGE, {
      origin: "MNL",
      dest: "SIN",
      departDate: "2031-05-06",
      returnDate: "2031-05-12",
      cabin: "business",
      filter: "cheapest",
    });
    expect(exact?.observations).toHaveLength(3);
    const hotels = await stub.hotelSearch?.(NO_PAGE, {
      city: "Tokyo",
      area: "Shibuya",
      checkIn: "2027-01-05",
      nights: 2,
      hotelClass: 4,
      limit: 5,
      pinnedProviderIds: [],
    });
    expect(hotels?.observations).toHaveLength(5);
    const fewer = await stub.hotelSearch?.(NO_PAGE, {
      city: "Tokyo",
      area: "Shibuya",
      checkIn: "2027-01-05",
      nights: 2,
      hotelClass: 4,
      limit: 3,
      pinnedProviderIds: [],
    });
    expect(fewer?.observations).toHaveLength(3);
  });
});
