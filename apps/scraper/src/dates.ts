/**
 * Calendar helpers for Asia/Manila, where every scraping window lives. The Philippines has no
 * daylight saving time, so a fixed +08:00 offset turns a local date and time into an instant.
 */
export const MANILA_TZ = "Asia/Manila";
const MANILA_OFFSET = "+08:00";
const DAY_MS = 86_400_000;

const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: MANILA_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const timeFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: MANILA_TZ,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** The Manila calendar date of an instant, `yyyy-mm-dd`. */
export function manilaDay(at: Date): string {
  return dayFormat.format(at);
}

/** Minutes since Manila midnight, with seconds as a fraction. */
export function manilaMinutes(at: Date): number {
  const [h = "0", m = "0", s = "0"] = timeFormat.format(at).split(":");
  return Number(h) * 60 + Number(m) + Number(s) / 60;
}

/** The instant of a Manila local date plus `minutes` after its midnight. */
export function manilaInstant(day: string, minutes: number): Date {
  return new Date(new Date(`${day}T00:00:00${MANILA_OFFSET}`).getTime() + minutes * 60_000);
}

/** `yyyy-mm-dd` plus `n` days (calendar arithmetic, no time zone involved). */
export function addDays(day: string, n: number): string {
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to`, both `yyyy-mm-dd`. */
export function daysBetween(from: string, to: string): number {
  return Math.round(
    (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / DAY_MS,
  );
}

/** First day of the month `n` months after the month of `day`. */
export function addMonths(day: string, n: number): string {
  const d = new Date(`${day.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}

/** Last day of the month that `day` falls in. */
export function endOfMonth(day: string): string {
  return addDays(addMonths(day, 1), -1);
}

/** Day of the week, 0 = Sunday. */
export function weekday(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
}
