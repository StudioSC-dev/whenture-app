import type { MonthResponse } from "../../api/month.ts";

export type MonthDay = MonthResponse["days"][number];
export type Quote = NonNullable<MonthDay["preferred"]>;

export type Tier = "cheaper" | "typical" | "pricier" | "none";

/**
 * Price tiers from the month's preferred prices. Tiers apply only when at least one date has a
 * preferred quote and every preferred quote shares one currency; otherwise every date is "none".
 * With `min` and `max` of those prices: when they are equal every priced date is "typical";
 * otherwise a date is "cheaper" when `3 × (price - min) ≤ (max - min)`, "typical" when
 * `3 × (price - min) ≤ 2 × (max - min)`, and "pricier" otherwise. The comparisons use BigInt, so
 * they stay exact for every safe-integer price. A date with no preferred quote is "none".
 */
export function priceTiers(days: readonly MonthDay[]): Map<string, Tier> {
  const tiers = new Map<string, Tier>(days.map((day) => [day.date, "none"]));
  const priced = days.flatMap((day) =>
    day.preferred === null ? [] : [{ date: day.date, quote: day.preferred }],
  );
  const [first] = priced;
  if (first === undefined) return tiers;
  if (priced.some(({ quote }) => quote.currency !== first.quote.currency)) return tiers;

  // Math.min and Math.max take numbers only; the prices are BigInt.
  let min = BigInt(first.quote.priceMinor);
  let max = min;
  for (const { quote } of priced) {
    const price = BigInt(quote.priceMinor);
    if (price < min) min = price;
    if (price > max) max = price;
  }
  const span = max - min;
  for (const { date, quote } of priced) {
    const above = 3n * (BigInt(quote.priceMinor) - min);
    const tier: Tier =
      span === 0n
        ? "typical"
        : above <= span
          ? "cheaper"
          : above <= 2n * span
            ? "typical"
            : "pricier";
    tiers.set(date, tier);
  }
  return tiers;
}
