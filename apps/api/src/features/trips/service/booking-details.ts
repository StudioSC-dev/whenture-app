import {
  BOOKING_DETAILS_VERSION,
  BookingDetails,
  type BookingPart,
  type BookingPartInput,
  type BookingType,
} from "@whenture/contracts";
import { type LocalInstants, localInstants } from "@whenture/core";
import { conflict } from "./shared.ts";

/*
 * What a booking's stored details must satisfy. Every function here is pure. Error messages never
 * hold a value from the booking: they can reach the log.
 */

type End = BookingPart["start"];

/** Checks `booking.details` as stored. A row that fails is an error naming only the booking. */
export function storedBookingDetails(
  bookingId: string,
  details: unknown,
  version: number,
): BookingDetails {
  if (version === BOOKING_DETAILS_VERSION) {
    const parsed = BookingDetails.safeParse(details);
    if (parsed.success) return parsed.data;
  }
  throw new Error(`The stored details of booking ${bookingId} are not valid`);
}

/** The parts of a request with every field present: left out becomes null. */
export function storedParts(parts: readonly BookingPartInput[]): BookingPart[] {
  const end = (e: BookingPartInput["start"]): End => ({
    date: e.date,
    time: e.time ?? null,
    tz: e.tz,
    name: e.name ?? null,
    airport: e.airport ?? null,
    terminal: e.terminal ?? null,
    address: e.address ?? null,
  });
  return parts.map((part) => ({
    number: part.number ?? null,
    start: end(part.start),
    end: part.end ? end(part.end) : null,
  }));
}

type PartRule = {
  /** True when a booking can have several parts in a row, such as connecting flights. */
  chain: boolean;
  needsEnd: boolean;
  start: readonly (keyof End)[];
  end: readonly (keyof End)[];
};

const PART_RULES: Readonly<Record<BookingType, PartRule>> = {
  flight: { chain: true, needsEnd: true, start: ["time", "airport"], end: ["time", "airport"] },
  train: { chain: true, needsEnd: true, start: ["time", "name"], end: ["time", "name"] },
  hotel: { chain: false, needsEnd: true, start: [], end: [] },
  restaurant: { chain: false, needsEnd: false, start: ["time"], end: [] },
  activity: { chain: false, needsEnd: false, start: [], end: [] },
  other: { chain: false, needsEnd: false, start: [], end: [] },
};

function instantsOf(end: End): LocalInstants | null {
  return end.time === null ? null : localInstants(end.date, end.time, end.tz);
}

/**
 * True when `end` cannot be after `start`, whatever moment each printed time means. With a time
 * missing, only the dates decide.
 */
function endsTooEarly(start: End, end: End): boolean {
  const from = instantsOf(start);
  const to = instantsOf(end);
  if (from === null || to === null) return end.date < start.date;
  return to.latest <= from.earliest;
}

/** True when a part cannot start at or after the moment the previous one ends. */
function startsTooEarly(previousEnd: End, start: End): boolean {
  const from = instantsOf(previousEnd);
  const to = instantsOf(start);
  if (from === null || to === null) return start.date < previousEnd.date;
  return to.latest < from.earliest;
}

/**
 * The rules a booking's type sets on its parts, then their order in time. Each broken rule is 409
 * `conflict`. Times are compared pair by pair, as the earliest and latest moment each can mean,
 * so a typing mistake is caught and a time the clock repeats or skips is not refused.
 */
export function checkBookingParts(type: BookingType, parts: readonly BookingPart[]): void {
  const rule = PART_RULES[type];
  if (!rule.chain && parts.length > 1) throw conflict(`A ${type} booking has exactly one part`);
  let previousEnd: End | null = null;
  for (const [i, part] of parts.entries()) {
    const where = `part ${i + 1} of a ${type} booking`;
    if (rule.needsEnd && part.end === null) throw conflict(`The end is missing in ${where}`);
    for (const side of ["start", "end"] as const) {
      for (const field of rule[side]) {
        if (part[side] !== null && part[side][field] === null) {
          throw conflict(`The ${field} of the ${side} is missing in ${where}`);
        }
      }
    }
    if (part.end !== null) {
      if (type === "hotel") {
        if (part.end.date <= part.start.date) {
          throw conflict("A hotel booking ends on a later date than it starts");
        }
      } else if (endsTooEarly(part.start, part.end)) {
        throw conflict(`The end is not after the start in ${where}`);
      }
    }
    if (previousEnd !== null && startsTooEarly(previousEnd, part.start)) {
      throw conflict(`The start is before the previous end in ${where}`);
    }
    previousEnd = part.end;
  }
}
