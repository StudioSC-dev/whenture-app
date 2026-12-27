import { CalendarDate } from "@internationalized/date";
import { Temporal } from "temporal-polyfill";

/**
 * The one boundary between Temporal and React Aria's calendar values. `@internationalized/date`
 * appears only here: the month view works in `Temporal.PlainDate` and converts at the
 * `RangeCalendar` props and callbacks. The calendar runs in `en-US`, so its dates are Gregorian,
 * from year 1 (`calendarSupported` in `dates.ts` keeps year 0 away from it).
 */
export const calendarDate = {
  from(date: Temporal.PlainDate): CalendarDate {
    if (date.year < 1) throw new RangeError(`no calendar date before year 1: ${date.toString()}`);
    return new CalendarDate(date.year, date.month, date.day);
  },
  to(date: { year: number; month: number; day: number }): Temporal.PlainDate {
    return Temporal.PlainDate.from({ year: date.year, month: date.month, day: date.day });
  },
};
