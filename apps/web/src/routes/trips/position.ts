/** What ordering needs to know about a stop. Times are `HH:MM`, so text order is time order. */
export interface TimedStop {
  id: string;
  fixedStartLocal: string | null;
}

/**
 * The stop a new one goes after (null: first). A timed stop goes before the first stop with a later
 * time, otherwise last; an untimed one goes last. `stops` is one day, in order.
 */
export function placeAfter(stops: readonly TimedStop[], time: string | null): string | null {
  const later =
    time === null
      ? -1
      : stops.findIndex((stop) => stop.fixedStartLocal !== null && stop.fixedStartLocal > time);
  const before = later === -1 ? stops.length : later;
  return stops[before - 1]?.id ?? null;
}

/** The other stops, the one to focus when `id` leaves first: the next ones, then the previous. */
export function neighbours(stops: readonly { id: string }[], id: string): string[] {
  const ids = stops.map((stop) => stop.id);
  const at = ids.indexOf(id);
  return [...ids.slice(at + 1), ...ids.slice(0, Math.max(at, 0)).reverse()];
}

/** The ids of timed stops with a later time anywhere above them. Compared as shown, in any zone. */
export function outOfTimeOrder(stops: readonly TimedStop[]): Set<string> {
  const found = new Set<string>();
  let latest = "";
  for (const { id, fixedStartLocal: time } of stops) {
    if (time === null) continue;
    if (time < latest) found.add(id);
    else latest = time;
  }
  return found;
}
