import type { Itinerary } from "../../api/trips.ts";

export type Stop = Itinerary["stops"][number];

/** The `day` value in the URL for stops that have no day yet. */
export const UNSCHEDULED = "unscheduled";

/**
 * The one day on screen. `zone` is the zone the API would give a stop added there: the covering
 * city's, else the trip's first city's. It is null when the trip has no city.
 */
export type ShownDay =
  | {
      kind: "day";
      date: string;
      /** 1 for the first day of the trip. */
      number: number;
      /** Null for a day between cities. */
      city: string | null;
      theme: string | null;
      zone: string | null;
      stops: Stop[];
    }
  | { kind: "unscheduled"; zone: string | null; stops: Stop[] }
  | { kind: "none" };

/** The stops on `date` (null: no day yet), in the API's order. */
export function stopsOn(plan: Itinerary, date: string | null): Stop[] {
  return plan.stops.filter((stop) => stop.date === date);
}

/**
 * Picks the day for the URL's `day`. A missing, malformed or outside day shows the first day. A trip
 * with no dated days shows its stops without a day, if it has any.
 */
export function shownDay(plan: Itinerary, wanted: string | undefined): ShownDay {
  const unscheduled = stopsOn(plan, null);
  const first = plan.days[0];
  if (unscheduled.length > 0 && (wanted === UNSCHEDULED || first === undefined)) {
    return { kind: "unscheduled", zone: plan.cities[0]?.tz ?? null, stops: unscheduled };
  }
  const day = plan.days.find(({ date }) => date === wanted) ?? first;
  if (day === undefined) return { kind: "none" };
  const city = plan.cities.find(({ id }) => id === day.cityId);
  return {
    kind: "day",
    date: day.date,
    number: plan.days.indexOf(day) + 1,
    city: city?.name ?? null,
    theme: day.theme,
    zone: (city ?? plan.cities[0])?.tz ?? null,
    stops: stopsOn(plan, day.date),
  };
}

/** Roles that may change a trip. Any other role, unknown ones included, only reads it. */
export function canEditTrip(role: string): boolean {
  return role === "admin" || role === "co_admin";
}
