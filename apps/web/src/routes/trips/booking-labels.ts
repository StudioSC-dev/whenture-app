import { BookingType } from "@whenture/contracts";
import type { BookingList, Itinerary } from "../../api/trips.ts";
import { dateRange, nightsBetween, plainWords, stopTime } from "./labels.ts";

export type Booking = BookingList["bookings"][number];
export type BookingPart = Booking["parts"][number];
export type BookingEnd = BookingPart["start"];

/** A type this app can add and edit. Any other type is only shown. */
export function knownType(type: string | undefined): BookingType | null {
  const parsed = BookingType.safeParse(type);
  return parsed.success ? parsed.data : null;
}

export function statusWords(status: string): string {
  return status === "pending_confirm" ? "Not confirmed yet" : plainWords(status);
}

/** What the two ends of a part are called on a day: a flight departs, a hotel has a check-in. */
export function endWords(type: string): { start: string; end: string } {
  if (type === "flight" || type === "train") return { start: "Departs", end: "Arrives" };
  if (type === "hotel") return { start: "Check-in", end: "Check-out" };
  return { start: "Starts", end: "Ends" };
}

/** `next day` or `2 days later`: how far an end's date is from its start's. Null on the same date. */
function dateShift(start: string, end: string): string | null {
  const days = nightsBetween(start, end);
  if (days === 0) return null;
  if (days === 1) return "next day";
  if (days === -1) return "the day before";
  return days > 0 ? `${days} days later` : `${-days} days before`;
}

/**
 * An end's time as printed, never converted. It names its zone unless that is `ownZone`, and says so
 * when it is on another date than `from`: `5:10 AM, next day`.
 */
export function printedTime(
  end: BookingEnd,
  ownZone: string | null,
  from: string = end.date,
): string {
  const time = end.time === null ? "time not set" : stopTime(end.time, end.tz, ownZone);
  const shift = dateShift(from, end.date);
  return shift === null ? time : `${time}, ${shift}`;
}

/** A part in a few words: `ZZ 428, MNL to HND`, or the place's name. Null when nothing is known. */
export function partSummary({ number, start, end }: BookingPart): string | null {
  const from = start.airport ?? start.name;
  const to = end?.airport ?? end?.name ?? null;
  const route = from !== null && to !== null && from !== to ? `${from} to ${to}` : (from ?? to);
  return [number, route].filter((text) => text !== null).join(", ") || null;
}

/** Every date a booking has, earliest first. A flight east over the date line can land a day early. */
function datesOf(booking: Booking): string[] {
  return booking.parts
    .flatMap(({ start, end }) => (end === null ? [start.date] : [start.date, end.date]))
    .sort();
}

/** `Oct 4 to 5, 2027` */
export function bookingDates(booking: Booking): string {
  const dates = datesOf(booking);
  const [first, last] = [dates[0], dates.at(-1)];
  return first && last ? dateRange(first, last, { year: true }) : "";
}

/** True when any of its dates is before the trip's first day or after its last. */
export function outsideTrip(booking: Booking, trip: Itinerary["trip"]): boolean {
  const { startDate, endDate } = trip;
  if (startDate === null || endDate === null) return false;
  return datesOf(booking).some((date) => date < startDate || date > endDate);
}
