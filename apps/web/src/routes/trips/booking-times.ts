import { Temporal } from "temporal-polyfill";

/*
 * Which real moments a printed local time can mean, for checking the order of a booking's times the
 * way the API does. Nothing here reads the phone's own zone.
 */

/** One end of a part, as printed: its date, its time if it has one, and its zone. */
export interface PrintedEnd {
  date: string;
  time: string | null;
  tz: string;
}

/**
 * The earliest and the latest moment a printed time can be, in Unix milliseconds. They are the same
 * for most times. They differ when the clock goes back over the time, or skips it. Null without a
 * time, or in a zone this phone doesn't know.
 */
export function momentsOf({ date, time, tz }: PrintedEnd): {
  earliest: number;
  latest: number;
} | null {
  if (time === null) return null;
  try {
    const local = Temporal.PlainDateTime.from(`${date}T${time}`);
    const at = (disambiguation: "earlier" | "later") =>
      local.toZonedDateTime(tz, { disambiguation }).epochMilliseconds;
    return { earliest: at("earlier"), latest: at("later") };
  } catch {
    return null;
  }
}

/** True when `end` can't be after `start`. With a time missing, only the dates decide. */
export function endsTooEarly(start: PrintedEnd, end: PrintedEnd): boolean {
  const from = momentsOf(start);
  const to = momentsOf(end);
  if (from === null || to === null) return end.date < start.date;
  return to.latest <= from.earliest;
}

/** True when a part can't start at or after the moment the one before it ends. */
export function startsTooEarly(previousEnd: PrintedEnd, start: PrintedEnd): boolean {
  const from = momentsOf(previousEnd);
  const to = momentsOf(start);
  if (from === null || to === null) return start.date < previousEnd.date;
  return to.latest < from.earliest;
}

/** Minutes from `start` to `end`, or null unless each of them is exactly one moment. */
export function minutesBetween(start: PrintedEnd, end: PrintedEnd): number | null {
  const from = momentsOf(start);
  const to = momentsOf(end);
  if (from === null || to === null) return null;
  if (from.earliest !== from.latest || to.earliest !== to.latest) return null;
  const minutes = (to.earliest - from.earliest) / 60_000;
  return minutes > 0 ? minutes : null;
}
