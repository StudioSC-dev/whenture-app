import {
  type Booking,
  type BookingEnd,
  type BookingPart,
  endWords,
  partSummary,
  printedTime,
} from "./booking-labels.ts";
import { dayDate, nightsBetween } from "./labels.ts";

/** One card on a day: a part of a booking that starts, ends or stays there. */
export interface BookingCard {
  key: string;
  booking: Booking;
  /** Which flight, train or place it is, when known. */
  about: string | null;
  /** What happens. `today` is false for the end that is on another date. */
  lines: { text: string; today: boolean }[];
}

type DayPart = Pick<BookingCard, "lines"> & {
  /** The printed time the day's cards are sorted by. */
  time: string | null;
};

/** `Departs 11:50 PM, Manila time`, or `Check-in, time not set`. */
function line(words: string, end: BookingEnd, ownZone: string | null, from?: string): string {
  return `${words}${end.time === null ? "," : ""} ${printedTime(end, ownZone, from)}`;
}

/** One part on `date`, or null when it isn't on that day. */
function onDay(
  type: string,
  { start, end }: BookingPart,
  date: string,
  ownZone: string | null,
): DayPart | null {
  const words = endWords(type);
  const starts = start.date === date;
  const ends = end?.date === date;
  const startLine = { text: line(words.start, start, ownZone), today: true };
  if (type === "hotel" && end !== null) {
    if (starts) return { lines: [startLine], time: start.time };
    if (ends) {
      const text = line(words.end, end, ownZone);
      return { lines: [{ text, today: true }], time: end.time };
    }
    if (date < start.date || date > end.date) return null;
    const night = nightsBetween(start.date, date) + 1;
    const text = `Night ${night} of ${nightsBetween(start.date, end.date)}`;
    return { lines: [{ text, today: true }], time: null };
  }
  if (!starts && !ends) return null;
  const lines = [
    starts ? startLine : { text: `${words.start} ${dayDate(start.date)}`, today: false },
  ];
  if (end !== null) {
    lines.push({ text: line(words.end, end, ownZone, start.date), today: ends });
  }
  return { lines, time: starts ? start.time : (end?.time ?? null) };
}

/** Times are `HH:MM`, so text order is time order, and no time sorts first. */
function byTime(a: { time: string | null }, b: { time: string | null }): number {
  const [one, two] = [a.time ?? "", b.time ?? ""];
  return one < two ? -1 : one > two ? 1 : 0;
}

/**
 * The booking cards of one date, in printed time order. Cards without a time come first, and ties
 * keep the API's order, then the parts'. `ownZone` is the zone of the day's own city, or null on a
 * day with no city. Cancelled bookings are on no day.
 */
export function bookingCards(
  bookings: readonly Booking[],
  date: string,
  ownZone: string | null,
): BookingCard[] {
  return bookings
    .filter(({ status }) => status !== "cancelled")
    .flatMap((booking) =>
      booking.parts.flatMap((part, index) => {
        const found = onDay(booking.bookingType, part, date, ownZone);
        if (found === null) return [];
        return { key: `${booking.id}-${index}`, booking, about: partSummary(part), ...found };
      }),
    )
    .sort(byTime)
    .map(({ time: _time, ...card }) => card);
}
