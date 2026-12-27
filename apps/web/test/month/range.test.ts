import { Temporal } from "temporal-polyfill";
import { describe, expect, test } from "vitest";
import { nightsBetween } from "../../src/routes/month/dates.ts";
import type { Quote } from "../../src/routes/month/tiers.ts";
import { rangeTotal } from "../../src/routes/month/totals.ts";

function quote(priceMinor: number, nights: number | null): Quote {
  return { priceMinor, currency: "PHP", nights, observedAt: "2027-01-10T08:00:00Z" };
}

describe("range picking shows the dates and nights", () => {
  test("nights are Temporal days between the dates", () => {
    const from = Temporal.PlainDate.from("2027-02-17");
    expect(nightsBetween(from, Temporal.PlainDate.from("2027-02-27"))).toBe(10);
    expect(nightsBetween(from, from)).toBe(0);
    expect(
      nightsBetween(Temporal.PlainDate.from("2027-02-01"), Temporal.PlainDate.from("2027-02-28")),
    ).toBe(27);
  });
});

describe("flights total appears only for a stored stay length", () => {
  test("shown for the stored nights only, as 2 × priceMinor", () => {
    expect(rangeTotal(quote(4_590_000, 10), 10)).toEqual({
      state: "shown",
      totalMinor: 9_180_000,
      currency: "PHP",
      nights: 10,
    });
    expect(rangeTotal(quote(4_590_000, 10), 9)).toEqual({ state: "withheld" });
    expect(rangeTotal(quote(4_590_000, 10), 11)).toEqual({ state: "withheld" });
    expect(rangeTotal(null, 10)).toEqual({ state: "withheld" });
    expect(rangeTotal(quote(98_000, 0), 0)).toEqual({
      state: "shown",
      totalMinor: 196_000,
      currency: "PHP",
      nights: 0,
    });
  });
});

describe("doubling a stored price must stay within the safe integer range", () => {
  test("Math.floor(MAX_SAFE_INTEGER / 2) gives a total; the next integer is withheld", () => {
    const largest = Math.floor(Number.MAX_SAFE_INTEGER / 2);
    const total = rangeTotal(quote(largest, 10), 10);
    expect(total).toEqual({
      state: "shown",
      totalMinor: Number.MAX_SAFE_INTEGER - 1,
      currency: "PHP",
      nights: 10,
    });
    expect(rangeTotal(quote(largest + 1, 10), 10)).toEqual({ state: "withheld" });
    expect(rangeTotal(quote(Number.MAX_SAFE_INTEGER, 10), 10)).toEqual({ state: "withheld" });
  });
});

describe("a quote with unknown stay length never produces a range total", () => {
  test("nights: null gives no total for every n from 0 to 31", () => {
    for (let nights = 0; nights <= 31; nights++) {
      expect(rangeTotal(quote(4_590_000, null), nights), `n = ${nights}`).toEqual({
        state: "withheld",
      });
    }
  });
});
