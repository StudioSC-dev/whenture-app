import { describe, expect, test } from "vitest";
import { type MonthDay, priceTiers, type Quote } from "../../src/routes/month/tiers.ts";

function quote(priceMinor: number, currency = "PHP"): Quote {
  return { priceMinor, currency, nights: 10, observedAt: "2027-01-10T08:00:00Z" };
}

/** Days 1, 2, 3, ... of February 2027 with the given preferred prices (null for none). */
function days(prices: (number | null)[], cheapest: number | null = 1): MonthDay[] {
  return prices.map((price, index) => ({
    date: `2027-02-${String(index + 1).padStart(2, "0")}`,
    preferred: price === null ? null : quote(price),
    cheapest: cheapest === null ? null : quote(cheapest),
  }));
}

function tiersOf(list: MonthDay[]): string[] {
  const tiers = priceTiers(list);
  return list.map((day) => tiers.get(day.date) ?? "missing");
}

describe("price tiers follow the month's preferred prices", () => {
  test("thirds at the exact boundaries", () => {
    // min 300, max 600: cheaper up to 400, typical up to 500, pricier above.
    expect(tiersOf(days([300, 400, 401, 500, 501, 600]))).toEqual([
      "cheaper",
      "cheaper",
      "typical",
      "typical",
      "pricier",
      "pricier",
    ]);
    // A span that does not divide by three: min 0, max 10. 3 × 3 = 9 ≤ 10; 3 × 4 = 12 > 10;
    // 3 × 6 = 18 ≤ 20; 3 × 7 = 21 > 20.
    expect(tiersOf(days([0, 3, 4, 6, 7, 10]))).toEqual([
      "cheaper",
      "cheaper",
      "typical",
      "typical",
      "pricier",
      "pricier",
    ]);
  });

  test("all equal prices are typical", () => {
    expect(tiersOf(days([4_500_000, 4_500_000, 4_500_000]))).toEqual([
      "typical",
      "typical",
      "typical",
    ]);
  });

  test("a single priced date is typical and the rest are none", () => {
    expect(tiersOf(days([null, 4_500_000, null]))).toEqual(["none", "typical", "none"]);
  });

  test("no preferred quotes: every date is none", () => {
    expect(tiersOf(days([null, null, null]))).toEqual(["none", "none", "none"]);
    expect(priceTiers([]).size).toBe(0);
  });

  test("mixed currencies: every date is none", () => {
    const list = days([300, 450, 600]);
    const [, middle] = list;
    if (!middle) throw new Error("no middle day");
    middle.preferred = quote(450, "JPY");
    expect(tiersOf(list)).toEqual(["none", "none", "none"]);
  });

  test("dates with only a cheapest quote are none and do not move min or max", () => {
    const list = days([300, null, 600, null]);
    list[1] = { ...(list[1] as MonthDay), cheapest: quote(1) };
    list[3] = { ...(list[3] as MonthDay), cheapest: quote(9_999_999) };
    expect(tiersOf(list)).toEqual(["cheaper", "none", "pricier", "none"]);
    // A cheapest-only date between the thirds still changes nothing.
    expect(tiersOf(days([300, 400, 600], 450))).toEqual(["cheaper", "cheaper", "pricier"]);
  });

  test("large safe integers compare exactly: one unit above the cutoff is pricier", () => {
    // min 1, max 6000000000000005: span 6000000000000004, so typical needs
    // 3 × (price - 1) ≤ 12000000000000008, that is price ≤ 4000000000000003.
    expect(tiersOf(days([1, 4_000_000_000_000_004, 6_000_000_000_000_005]))).toEqual([
      "cheaper",
      "pricier",
      "pricier",
    ]);
    expect(tiersOf(days([1, 4_000_000_000_000_003, 6_000_000_000_000_005]))).toEqual([
      "cheaper",
      "typical",
      "pricier",
    ]);
  });
});
