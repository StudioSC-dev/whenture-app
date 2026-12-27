import { describe, expect, test } from "vitest";
import { formatCompact, formatFull, minorDigits } from "../../src/routes/month/money.ts";
import type { Quote } from "../../src/routes/month/tiers.ts";
import { rangeTotal } from "../../src/routes/month/totals.ts";

describe("prices format from integer minor units", () => {
  test("minor digits come from Intl.NumberFormat: PHP has 2, JPY has 0", () => {
    expect(minorDigits("PHP")).toBe(2);
    expect(minorDigits("JPY")).toBe(0);
    expect(minorDigits("USD")).toBe(2);
  });

  test("the full format: whole units when the minor part is zero, else the currency's digits", () => {
    expect(formatFull(9_180_000, "PHP")).toBe("₱91,800");
    expect(formatFull(1_234_567, "PHP")).toBe("₱12,345.67");
    expect(formatFull(45_900, "JPY")).toBe("¥45,900");
    expect(formatFull(1_234_501, "PHP")).toBe("₱12,345.01");
    expect(formatFull(98_000, "PHP")).toBe("₱980");
    expect(formatFull(0, "PHP")).toBe("₱0");
  });

  test("the compact format: the AC7 examples", () => {
    expect(formatCompact(98_000, "PHP")).toBe("₱980");
    expect(formatCompact(4_150_000, "PHP")).toBe("₱41.5K");
    expect(formatCompact(2_400_000, "PHP")).toBe("₱24K");
    expect(formatCompact(4_596_000, "PHP")).toBe("₱46K");
    expect(formatCompact(16_400_000, "PHP")).toBe("₱164K");
  });

  test("the compact format rounds half up at the PHP boundaries", () => {
    expect(formatCompact(1_004_999, "PHP")).toBe("₱10K");
    expect(formatCompact(1_005_000, "PHP")).toBe("₱10.1K");
    expect(formatCompact(10_049_999, "PHP")).toBe("₱100K");
    expect(formatCompact(10_050_000, "PHP")).toBe("₱101K");
  });

  test("the compact format at 1,000, 99,999 and 100,000 whole units", () => {
    // Under 1,000 whole units the full amount shows, minor digits included.
    expect(formatCompact(99_999, "PHP")).toBe("₱999.99");
    expect(formatCompact(999, "JPY")).toBe("¥999");
    expect(formatCompact(100_000, "PHP")).toBe("₱1K");
    expect(formatCompact(1_000, "JPY")).toBe("¥1K");
    // 99,999 whole units is 999.99 tenths of a thousand, which rounds half up to 100K.
    expect(formatCompact(9_999_900, "PHP")).toBe("₱100K");
    expect(formatCompact(99_999, "JPY")).toBe("¥100K");
    expect(formatCompact(99_949, "JPY")).toBe("¥99.9K");
    expect(formatCompact(10_000_000, "PHP")).toBe("₱100K");
    expect(formatCompact(100_000, "JPY")).toBe("¥100K");
    expect(formatCompact(123_456_789, "JPY")).toBe("¥123,457K");
  });

  test("a doubled safe-integer price stays an integer and formats exactly", () => {
    const quote: Quote = {
      priceMinor: Math.floor(Number.MAX_SAFE_INTEGER / 2),
      currency: "PHP",
      nights: 10,
      observedAt: "2027-01-10T08:00:00Z",
    };
    const total = rangeTotal(quote, 10);
    if (total.state !== "shown") throw new Error("expected a total");
    expect(Number.isSafeInteger(total.totalMinor)).toBe(true);
    expect(total.totalMinor).toBe(9_007_199_254_740_990);
    // Digit for digit: no floating-point rounding on the way to the string.
    expect(formatFull(total.totalMinor, "PHP")).toBe("₱90,071,992,547,409.90");
    expect(formatFull(Number.MAX_SAFE_INTEGER, "PHP")).toBe("₱90,071,992,547,409.91");
    expect(formatFull(Number.MAX_SAFE_INTEGER, "JPY")).toBe("¥9,007,199,254,740,991");
    expect(() => formatFull(Number.MAX_SAFE_INTEGER + 1, "PHP")).toThrow();
    expect(() => formatFull(1.5, "PHP")).toThrow();
  });
});
