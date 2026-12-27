import { createHash } from "node:crypto";
import { z } from "zod";
import { HOTEL_RESULTS_LIMIT, type SourceId } from "../sources/types.ts";
import type { JobKind } from "./pacing.ts";

/**
 * `scrape_job.params` per kind. JSONB carries its version (`v`) inside, since the table has no
 * version column, and is validated with zod when the runner reads it back.
 */
const day = z.iso.date();
const cabin = z.enum(["economy", "premium_economy", "business", "first"]);
const filter = z.enum(["cheapest", "preferred"]);
const airport = z.string().regex(/^[A-Z]{3}$/);
/** One airport, or several joined with commas when a destination has more than one (HND,NRT). */
const airports = z.string().regex(/^[A-Z]{3}(,[A-Z]{3})*$/);

export const monthCalendarParams = z.object({
  v: z.literal(1),
  routeId: z.uuid(),
  origin: airport,
  dest: airports,
  cabin,
  filter,
  nights: z.number().int().positive().nullable(),
  windowStart: day,
  windowEnd: day,
});

export const exactDatesParams = z.object({
  v: z.literal(1),
  routeId: z.uuid().nullable(),
  origin: airport,
  dest: airports,
  departDate: day,
  returnDate: day.nullable(),
  cabin,
  filter,
  /** Which of the day's checks this is (twice a day: 0 and 1). */
  slot: z.number().int().nonnegative(),
});

export const hotelSearchParams = z.object({
  v: z.literal(1),
  areaId: z.uuid(),
  city: z.string().min(1),
  area: z.string().min(1),
  checkIn: day,
  nights: z.number().int().positive(),
  hotelClass: z.number().int().min(1).max(5),
  stay: z.enum(["weekday", "weekend"]),
  /** Jobs queued before the limit existed carry none and get the default. */
  limit: z.number().int().positive().default(HOTEL_RESULTS_LIMIT),
  pinnedProviderIds: z.array(z.string()),
});

export type MonthCalendarParams = z.infer<typeof monthCalendarParams>;
export type ExactDatesParams = z.infer<typeof exactDatesParams>;
export type HotelSearchParams = z.infer<typeof hotelSearchParams>;

export type JobParams =
  | { kind: "month_calendar"; params: MonthCalendarParams }
  | { kind: "exact_dates"; params: ExactDatesParams }
  | { kind: "hotel_search"; params: HotelSearchParams };

/** Validates a job's params for its kind; throws a zod error on a bad shape. */
export function parseJobParams(kind: JobKind, raw: unknown): JobParams {
  switch (kind) {
    case "month_calendar":
      return { kind, params: monthCalendarParams.parse(raw) };
    case "exact_dates":
      return { kind, params: exactDatesParams.parse(raw) };
    case "hotel_search":
      return { kind, params: hotelSearchParams.parse(raw) };
  }
}

/** Pure: JSON with object keys sorted at every level, so equal params hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function paramsHash(params: unknown): string {
  return createHash("sha1").update(canonicalJson(params)).digest("hex");
}

/** `source:kind:sha1(params):yyyy-mm-dd`: the scheduler never queues the same job twice a day. */
export function dedupeKey(source: SourceId, kind: JobKind, params: unknown, day: string): string {
  return `${source}:${kind}:${paramsHash(params)}:${day}`;
}
