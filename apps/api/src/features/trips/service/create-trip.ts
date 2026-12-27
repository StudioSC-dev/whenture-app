import { CreateTripRequest, type TripWriteResponse } from "@whenture/contracts";
import { sortKeyBetween } from "@whenture/core";
import { sql } from "drizzle-orm";
import {
  checkCityDates,
  checkTripDates,
  conflict,
  invalidRequest,
  mapUniqueViolation,
  notFound,
  rows,
  type ServiceContext,
  type Tx,
} from "./shared.ts";

/** The display name a member gets when they have no settings row or no name in it. */
export const DEFAULT_DISPLAY_NAME = "Traveler";

/**
 * Creates a trip, its cities (sort keys in input order) and the caller's `admin` membership, in
 * the caller's transaction. Needs only a signed-in user. Date rules are 409 `conflict`; an id
 * already used by any trip or city, soft-deleted ones included, is 409 too.
 */
export async function createTrip(
  tx: Tx,
  context: ServiceContext,
  input: unknown,
): Promise<TripWriteResponse> {
  const parsed = CreateTripRequest.safeParse(input);
  if (!parsed.success) throw invalidRequest(parsed.error);
  const trip = parsed.data;
  const startDate = trip.startDate ?? null;
  const endDate = trip.endDate ?? null;
  checkTripDates(startDate, endDate);
  const cities = trip.cities ?? [];
  for (const city of cities) checkCityDates(city, { startDate, endDate });
  const cityIds = cities.map((c) => c.id);
  if (new Set(cityIds).size !== cityIds.length) throw conflict("Two cities have the same id");

  return await mapUniqueViolation(async () => {
    const [user] = await rows<{ displayName: string | null }>(
      tx,
      sql`SELECT s.display_name AS "displayName"
            FROM app.app_user u LEFT JOIN app.user_settings s ON s.user_id = u.id
           WHERE u.id = ${context.userId} AND u.deleted_at IS NULL`,
    );
    if (user === undefined) throw notFound("No such user");
    const used = await rows<{ id: string }>(tx, sql`SELECT id FROM app.trip WHERE id = ${trip.id}`);
    if (used.length > 0) throw conflict("The trip id is already used");
    if (cityIds.length > 0) {
      const usedCities = await rows<{ id: string }>(
        tx,
        sql`SELECT id FROM app.trip_city WHERE id IN ${cityIds}`,
      );
      if (usedCities.length > 0) throw conflict("A city id is already used");
    }

    await tx.execute(sql`
      INSERT INTO app.trip (id, owner_id, title, status, start_date, end_date, home_currency, pace_override)
      VALUES (${trip.id}, ${context.userId}, ${trip.title}, ${trip.status ?? "planning"},
              ${startDate}, ${endDate}, ${trip.homeCurrency ?? "PHP"}, ${trip.paceOverride ?? null})`);
    const displayName = user.displayName?.trim() || DEFAULT_DISPLAY_NAME;
    await tx.execute(sql`
      INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
      VALUES (${trip.id}, ${context.userId}, 'admin', ${displayName})`);
    let previous: string | null = null;
    for (const city of cities) {
      const sortKey = sortKeyBetween(previous, null);
      previous = sortKey;
      await tx.execute(sql`
        INSERT INTO app.trip_city (id, trip_id, name, tz, start_date, end_date, sort_key)
        VALUES (${city.id}, ${trip.id}, ${city.name}, ${city.tz}, ${city.startDate},
                ${city.endDate}, ${sortKey})`);
    }
    return { tripId: trip.id, tripVersion: 1 };
  });
}
