import { Temporal } from "temporal-polyfill";

/**
 * Calendar arithmetic for the month view. Everything goes through Temporal (the pinned polyfill,
 * imported, never installed as a global): month lengths, weekday offsets, nights and adjacent
 * months. Labels are built from fixed English names, so they never depend on the runtime's locale
 * data or time zone.
 */

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Temporal's `dayOfWeek` runs 1 (Monday) to 7 (Sunday). */
const WEEKDAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** A `YYYY-MM` route month as a Temporal year-month. */
export function yearMonth(month: string): Temporal.PlainYearMonth {
  return Temporal.PlainYearMonth.from(month);
}

/** The number of dates in a `YYYY-MM` month: `2027-02` is 28, `2028-02` is 29. */
export function monthLength(month: string): number {
  return yearMonth(month).daysInMonth;
}

/** The weekday of the month's first date, 1 (Monday) to 7 (Sunday). */
export function firstWeekday(month: string): number {
  return yearMonth(month).toPlainDate({ day: 1 }).dayOfWeek;
}

/** The first and last dates of the month. */
export function monthBounds(month: string): {
  first: Temporal.PlainDate;
  last: Temporal.PlainDate;
} {
  const ym = yearMonth(month);
  return { first: ym.toPlainDate({ day: 1 }), last: ym.toPlainDate({ day: ym.daysInMonth }) };
}

/**
 * The route takes four-digit years (`YearMonth` in the contracts), `0000-01` to `9999-12`, but the
 * calendar starts in year 1: React Aria's Gregorian calendar (`@internationalized/date`) counts ISO
 * year 0 as 1 BC and gets its leap day and date arithmetic wrong, so year 0 has no calendar.
 */
const FIRST_YEAR = 1;
const LAST_YEAR = 9999;

/** Whether the month has a calendar: `0001-01` to `9999-12`. */
export function calendarSupported(month: string): boolean {
  const { year } = yearMonth(month);
  return year >= FIRST_YEAR && year <= LAST_YEAR;
}

/**
 * The month before (`-1`) or after (`1`) as `YYYY-MM`: `2026-12` plus one is `2027-01`. Null past
 * the calendar's months (before `0001-01` or after `9999-12`).
 */
export function adjacentMonth(month: string, delta: -1 | 1): string | null {
  const next = yearMonth(month).add({ months: delta });
  return next.year < FIRST_YEAR || next.year > LAST_YEAR ? null : next.toString();
}

/** Nights from departure to return, as whole days: `2027-02-17` to `2027-02-27` is 10. */
export function nightsBetween(departure: Temporal.PlainDate, back: Temporal.PlainDate): number {
  return departure.until(back, { largestUnit: "days" }).days;
}

function monthName(month: number): string {
  const name = MONTH_NAMES[month - 1];
  if (name === undefined) throw new Error(`no month ${month}`);
  return name;
}

/** `2027-02` is `February 2027`. */
export function longMonth(month: string): string {
  const ym = yearMonth(month);
  return `${monthName(ym.month)} ${ym.year}`;
}

/** `2027-02-17` is `Wed, Feb 17`. */
export function shortDate(date: Temporal.PlainDate): string {
  const weekday = WEEKDAY_SHORT[date.dayOfWeek - 1];
  if (weekday === undefined) throw new Error(`no weekday ${date.dayOfWeek}`);
  return `${weekday}, ${monthName(date.month).slice(0, 3)} ${date.day}`;
}

/** `10 nights`, `0 nights`, `1 night`. */
export function nightsLabel(nights: number): string {
  return nights === 1 ? "1 night" : `${nights} nights`;
}
