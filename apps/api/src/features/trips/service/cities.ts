import { compareSortKeys } from "@whenture/core";
import { sql } from "drizzle-orm";
import { conflict, rows, type Tx } from "./shared.ts";

export type CityRow = {
  id: string;
  name: string;
  tz: string;
  startDate: string;
  endDate: string;
  sortKey: string;
};

/** A trip's live cities in their order. */
export async function liveCities(tx: Tx, tripId: string): Promise<CityRow[]> {
  const found = await rows<CityRow>(
    tx,
    sql`SELECT id, name, tz, start_date::text AS "startDate", end_date::text AS "endDate",
               sort_key AS "sortKey"
          FROM app.trip_city WHERE trip_id = ${tripId} AND deleted_at IS NULL`,
  );
  return found.sort((a, b) => compareSortKeys(a.sortKey, b.sortKey));
}

/**
 * The city covering a date: the live city whose dates include it; on a shared travel day the one
 * that starts later; on the same start date, the one later in city order. Cities in their order.
 */
export function coveringCity<T extends Omit<CityRow, "name">>(
  cities: readonly T[],
  date: string,
): T | null {
  let best: T | null = null;
  for (const city of cities) {
    if (city.startDate > date || city.endDate < date) continue;
    if (best === null || city.startDate >= best.startDate) best = city;
  }
  return best;
}

/**
 * A stop's default time zone: the covering city's, else the trip's first live city's. With no
 * live city the stop needs an explicit zone.
 */
export function defaultZone(cities: readonly CityRow[], date: string | null): string {
  const covering = date === null ? null : coveringCity(cities, date);
  const city = covering ?? cities[0];
  if (city === undefined) {
    throw conflict("The trip has no city to take a time zone from; give the stop a tz");
  }
  return city.tz;
}
