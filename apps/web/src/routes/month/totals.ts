import type { Quote } from "./tiers.ts";

/** The trip's travelers: fixed at two. */
export const TRAVELERS = 2;

export type RangeTotal =
  | { state: "shown"; totalMinor: number; currency: string; nights: number }
  | { state: "withheld" };

/**
 * The flights total for two travelers, from the departure date's quote for one filter. It is shown
 * only when that quote exists, its stay length is known and equals the picked range's nights, and
 * `2 × priceMinor` is still a safe integer. Any other range is withheld: the API stores quotes per
 * departure date and stay length, so it cannot price an arbitrary return date.
 */
export function rangeTotal(quote: Quote | null, nights: number): RangeTotal {
  if (quote === null || quote.nights === null || quote.nights !== nights) {
    return { state: "withheld" };
  }
  // Integer arithmetic: the product is checked against the safe range before it becomes a number.
  const total = BigInt(TRAVELERS) * BigInt(quote.priceMinor);
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || total < BigInt(Number.MIN_SAFE_INTEGER)) {
    return { state: "withheld" };
  }
  return { state: "shown", totalMinor: Number(total), currency: quote.currency, nights };
}
