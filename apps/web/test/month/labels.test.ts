import { describe, expect, test } from "vitest";
import { dateDescription } from "../../src/routes/month/labels.ts";
import type { MonthDay, Quote } from "../../src/routes/month/tiers.ts";

function quote(priceMinor: number, nights: number | null, currency = "PHP"): Quote {
  return { priceMinor, currency, nights, observedAt: "2027-01-10T08:00:00Z" };
}

function day(preferred: Quote | null, cheapest: Quote | null): MonthDay {
  return { date: "2027-02-03", preferred, cheapest };
}

describe("each date describes both quotes to assistive technology", () => {
  test("both quotes in the full format, with stay lengths and the tier", () => {
    expect(dateDescription(day(quote(4_590_000, 10), quote(3_120_000, 9)), "typical")).toBe(
      "Preferred ₱45,900 per traveler, 10 nights. Cheapest possible ₱31,200 per traveler, 9 nights. Price tier: typical.",
    );
    expect(dateDescription(day(quote(45_900, 1, "JPY"), quote(98_050, 0)), "none")).toBe(
      "Preferred ¥45,900 per traveler, 1 night. Cheapest possible ₱980.50 per traveler, 0 nights.",
    );
  });

  test("missing quotes, absent dates and unknown stays", () => {
    expect(dateDescription(day(null, quote(2_450_000, 10)), "none")).toBe(
      "Preferred: no price. Cheapest possible ₱24,500 per traveler, 10 nights.",
    );
    expect(dateDescription(day(quote(4_000_000, 8), null), "cheaper")).toBe(
      "Preferred ₱40,000 per traveler, 8 nights. Cheapest possible: no price. Price tier: cheaper.",
    );
    expect(dateDescription(undefined, "none")).toBe(
      "Preferred: no price. Cheapest possible: no price.",
    );
    expect(dateDescription(day(quote(3_900_000, null), quote(2_500_000, null)), "pricier")).toBe(
      "Preferred ₱39,000 per traveler, stay length unknown. Cheapest possible ₱25,000 per traveler, stay length unknown. Price tier: pricier.",
    );
  });
});
