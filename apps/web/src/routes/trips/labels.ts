/*
 * Words for dates, times and open-list values. Trip dates are plain `YYYY-MM-DD` text and times are
 * `HH:MM` text. They are taken apart as text (day arithmetic is done in UTC), so the phone's own
 * time zone can never change what a traveler reads.
 */

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const DAY_MS = 86_400_000;

function partsOf(date: string): { year: number; month: string; day: number; utc: number } {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return {
    year,
    month: MONTHS[month - 1] ?? "",
    day,
    utc: Date.UTC(year, month - 1, day),
  };
}

/** Nights between two dates: 0 for the same day. */
export function nightsBetween(start: string, end: string): number {
  return Math.round((partsOf(end).utc - partsOf(start).utc) / DAY_MS);
}

/** `8 nights`, `1 night`, or `day trip` when it starts and ends on one day. */
export function nightsLabel(nights: number): string {
  if (nights === 0) return "day trip";
  return nights === 1 ? "1 night" : `${nights} nights`;
}

/** `Oct 4 to 12`, `Oct 28 to Nov 3`; with the years when asked for, or when they differ. */
export function dateRange(start: string, end: string, options: { year?: boolean } = {}): string {
  const from = partsOf(start);
  const to = partsOf(end);
  const first = `${from.month} ${from.day}`;
  if (from.year !== to.year) return `${first}, ${from.year} to ${to.month} ${to.day}, ${to.year}`;
  const year = options.year === true ? `, ${to.year}` : "";
  if (start === end) return `${first}${year}`;
  const last = from.month === to.month ? String(to.day) : `${to.month} ${to.day}`;
  return `${first} to ${last}${year}`;
}

function weekday(date: string): string {
  return WEEKDAYS[new Date(partsOf(date).utc).getUTCDay()] ?? "";
}

/** A day link's weekday and number: `Mon` and `4`. */
export function dayChip(date: string): { weekday: string; day: string } {
  return { weekday: weekday(date), day: String(partsOf(date).day) };
}

/** `Tue, Oct 5` */
export function dayDate(date: string): string {
  const { month, day } = partsOf(date);
  return `${weekday(date)}, ${month} ${day}`;
}

/** `Day 2 · Tue, Oct 5` */
export function dayHeading(number: number, date: string): string {
  return `Day ${number} · ${dayDate(date)}`;
}

/** `Day 2, Tue, Oct 5`, inside a sentence or a list. */
export function dayName(number: number, date: string): string {
  return `Day ${number}, ${dayDate(date)}`;
}

/** `7:30 PM` for `19:30`. The clock time as stored; never converted. */
export function clockTime(time: string): string {
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  const half = hour < 12 ? "AM" : "PM";
  return `${hour % 12 === 0 ? 12 : hour % 12}:${String(minute).padStart(2, "0")} ${half}`;
}

/** `Bangkok time` for `Asia/Bangkok`. */
export function zoneLabel(zone: string): string {
  const last = zone.split("/").at(-1) ?? zone;
  return `${last.replaceAll("_", " ")} time`;
}

/** A stop's fixed time, naming its zone only when it isn't the day's: `7:30 PM, Bangkok time`. */
export function stopTime(time: string, zone: string, dayZone: string | null): string {
  return zone === dayZone ? clockTime(time) : `${clockTime(time)}, ${zoneLabel(zone)}`;
}

/** `45 min`, `1 hr`, `1 hr 30 min` */
export function durationLabel(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`;
}

/** A value from a list that can grow, as plain words: `boat_tour` becomes `Boat tour`. */
export function plainWords(value: string): string {
  const words = value.replaceAll("_", " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function stopCount(count: number): string {
  return count === 1 ? "1 stop" : `${count} stops`;
}
