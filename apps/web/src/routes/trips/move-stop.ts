import type { Itinerary, TripChange } from "../../api/trips.ts";
import { type Stop, stopsOn } from "./days.ts";
import { placeAfter } from "./position.ts";
import { dayZone, followedZone } from "./zones.ts";

/** Where a stop is or goes: the day (null: no day yet) and the stop before it (null: first). */
export interface StopPlace {
  date: string | null;
  afterStopId: string | null;
}

/** The stops on `date` that `stop` can be placed among. */
export function othersOn(plan: Itinerary, stop: Stop, date: string | null): Stop[] {
  return stopsOn(plan, date).filter(({ id }) => id !== stop.id);
}

/** Where the stop is now. */
export function currentPlace(plan: Itinerary, stop: Stop): StopPlace {
  const day = stopsOn(plan, stop.date);
  const at = day.findIndex(({ id }) => id === stop.id);
  return { date: stop.date, afterStopId: day[at - 1]?.id ?? null };
}

/** The place a day starts with when it is chosen: where a new stop would go. */
export function startPlace(plan: Itinerary, stop: Stop, date: string | null): StopPlace {
  return { date, afterStopId: placeAfter(othersOn(plan, stop, date), stop.fixedStartLocal) };
}

/**
 * The changes for one move, empty when it stays where it is. The API's move never touches the zone,
 * so a stop that follows its day's zone gets the new one in the same request.
 */
export function moveStop(plan: Itinerary, stop: Stop, to: StopPlace): TripChange[] {
  const from = currentPlace(plan, stop);
  if (from.date === to.date && from.afterStopId === to.afterStopId) return [];
  const { cities } = plan;
  const tz = followedZone(stop, dayZone(cities, stop.date), dayZone(cities, to.date));
  return [
    { type: "stop.move", stopId: stop.id, ...to },
    ...(tz === null ? [] : [{ type: "stop.update" as const, stopId: stop.id, tz }]),
  ];
}
