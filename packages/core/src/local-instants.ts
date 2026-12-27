/*
 * Which real moments a printed local time can mean. Every function here is pure and ignores the
 * process's own time zone.
 */

/** Real moments, in milliseconds since the Unix epoch. The two are equal for most local times. */
export type LocalInstants = { earliest: number; latest: number };

const DAY_MS = 86_400_000;

function utcMs(y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  // Not `Date.UTC`, which reads the years 0 to 99 as 1900 to 1999.
  const at = new Date(0);
  at.setUTCFullYear(y, mo - 1, d);
  at.setUTCHours(h, mi, s);
  return at.getTime();
}

/** The zone's offset from UTC at a real moment, in milliseconds, positive east of Greenwich. */
function offsetIn(tz: string): (instant: number) => number {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  return (instant) => {
    const parts = format.formatToParts(instant);
    const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const local = utcMs(
      part("year"),
      part("month"),
      part("day"),
      part("hour"),
      part("minute"),
      part("second"),
    );
    return local - instant;
  };
}

/**
 * The earliest and the latest real moment a local time can be. `date` is `YYYY-MM-DD`, `time` is
 * `HH:MM` and `tz` an IANA zone, all already checked.
 *
 * Most local times have one moment. When the clock goes back over a time it has two. A time the
 * clock skips has none, so it gets the moments that the offsets before and after the jump give.
 */
export function localInstants(date: string, time: string, tz: string): LocalInstants {
  const [y = 0, mo = 1, d = 1] = date.split("-").map(Number);
  const [h = 0, mi = 0] = time.split(":").map(Number);
  const local = utcMs(y, mo, d, h, mi, 0);
  const offsetAt = offsetIn(tz);
  // No offset reaches 24 hours, so a day either side of the local time read as UTC holds every
  // moment it can mean, and at most one clock change.
  const candidates = [local - DAY_MS, local + DAY_MS].map((near) => {
    const offset = offsetAt(near);
    return { instant: local - offset, offset };
  });
  const real = candidates.filter((c) => offsetAt(c.instant) === c.offset);
  const instants = (real.length > 0 ? real : candidates).map((c) => c.instant);
  return { earliest: Math.min(...instants), latest: Math.max(...instants) };
}
