import type { Cabin } from "@whenture/contracts";
import type { Temporal } from "temporal-polyfill";
import { nightsLabel, shortDate } from "./dates.ts";
import { formatFull } from "./money.ts";
import type { MonthDay, Quote, Tier } from "./tiers.ts";
import { TRAVELERS } from "./totals.ts";

export const CABIN_LABELS = {
  economy: "Economy",
  premium_economy: "Premium economy",
  business: "Business",
  first: "First",
} as const satisfies Record<Cabin, string>;

/** `From MNL · Economy · 2 travelers`. */
export function tripLine(origin: string, cabin: Cabin): string {
  return `From ${origin} · ${CABIN_LABELS[cabin]} · ${TRAVELERS} travelers`;
}

export const NO_PRICE = "No price";

/** A quote's stay length: `10n`, or `?n` when unknown. */
export function stayLength(quote: Quote): string {
  return quote.nights === null ? "?n" : `${quote.nights}n`;
}

export type Filter = "preferred" | "cheapest";

export const FILTER_LABELS = {
  preferred: "preferred",
  cheapest: "cheapest possible",
} as const satisfies Record<Filter, string>;

/** `Flights for 2, preferred`. */
export function flightsLabel(filter: Filter): string {
  return `Flights for ${TRAVELERS}, ${FILTER_LABELS[filter]}`;
}

/** `Round trip, from a stored 10-night quote`. */
export function storedQuoteNote(nights: number): string {
  return `Round trip, from a stored ${nights}-night quote`;
}

/** `Flights for 2, preferred: no stored quote departs Wed, Feb 17 for 10 nights`. */
export function withheldLine(
  filter: Filter,
  departure: Temporal.PlainDate,
  nights: number,
): string {
  return `${flightsLabel(filter)}: no stored quote departs ${shortDate(departure)} for ${nightsLabel(nights)}`;
}

/** `Wed, Feb 17 → Sat, Feb 27 · 10 nights`. */
export function rangeSummary(
  departure: Temporal.PlainDate,
  back: Temporal.PlainDate,
  nights: number,
): string {
  return `${shortDate(departure)} → ${shortDate(back)} · ${nightsLabel(nights)}`;
}

const QUOTE_NAMES = {
  preferred: "Preferred",
  cheapest: "Cheapest possible",
} as const satisfies Record<Filter, string>;

/** One quote, spoken: `Preferred ₱45,900 per traveler, 10 nights`, or `Preferred: no price`. */
function quoteDescription(filter: Filter, quote: Quote | null): string {
  if (quote === null) return `${QUOTE_NAMES[filter]}: no price`;
  const stay = quote.nights === null ? "stay length unknown" : nightsLabel(quote.nights);
  return `${QUOTE_NAMES[filter]} ${formatFull(quote.priceMinor, quote.currency)} per traveler, ${stay}`;
}

/**
 * A date's accessible description, what the cell shows in words: both quotes in the full format,
 * missing prices, unknown stays and the tier. `Preferred ₱45,900 per traveler, 10 nights.
 * Cheapest possible ₱31,200 per traveler, 10 nights. Price tier: typical.`
 */
export function dateDescription(day: MonthDay | undefined, tier: Tier): string {
  const parts = [
    quoteDescription("preferred", day?.preferred ?? null),
    quoteDescription("cheapest", day?.cheapest ?? null),
  ];
  if (tier !== "none") parts.push(`Price tier: ${tier}`);
  return `${parts.join(". ")}.`;
}
