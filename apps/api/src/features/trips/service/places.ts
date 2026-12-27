import type { PlaceInput } from "@whenture/contracts";
import type { PlaceSnapshot } from "@whenture/db/schema";
import { sql } from "drizzle-orm";
import { rows, type Tx } from "./shared.ts";

/**
 * What a stop stores about its place (`place_snapshot`, version 1). A saved place also keeps the
 * provider reference it was picked through and the attribution its search result carried.
 */
export type StopPlaceSnapshot = PlaceSnapshot & { providerRef?: string; attribution?: string };

/** Details older than this are fetched again when a stop saves the place. */
export const DETAILS_MAX_AGE = "14 days";

/**
 * Resolves a stop's place inside the caller's transaction. A saved place reuses or creates the
 * shared `place` and `place_provider_ref` rows for its provider reference, and queues a details
 * lookup when that reference was never fetched or was fetched over 14 days ago (unless one is
 * already queued or running for the place). No port is called. A custom place has no row.
 */
export async function resolvePlace(
  tx: Tx,
  place: PlaceInput,
): Promise<{ placeId: string | null; snapshot: StopPlaceSnapshot }> {
  if (place.source === "custom") {
    return {
      placeId: null,
      snapshot: {
        v: 1,
        name: place.name,
        kind: "other",
        ...(place.lat === undefined || place.lng === undefined
          ? {}
          : { lat: place.lat, lng: place.lng }),
      },
    };
  }
  const ref = place.providerRef;
  const colon = ref.indexOf(":");
  const provider = ref.slice(0, colon);
  const providerId = ref.slice(colon + 1);
  const kind = place.kind ?? "other";
  // Concurrent saves of the same reference, from any trip, take turns here.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`place_ref:${ref}`}, 0))`);
  const [existing] = await rows<{ placeId: string }>(
    tx,
    sql`SELECT place_id AS "placeId" FROM app.place_provider_ref
         WHERE provider = ${provider} AND provider_id = ${providerId}`,
  );
  let placeId = existing?.placeId;
  if (placeId === undefined) {
    const [created] = await rows<{ id: string }>(
      tx,
      sql`INSERT INTO app.place (name, kind, lat, lng)
          VALUES (${place.name}, ${kind}, ${place.lat}, ${place.lng}) RETURNING id`,
    );
    placeId = created?.id ?? "";
    await tx.execute(sql`
      INSERT INTO app.place_provider_ref (provider, provider_id, place_id)
      VALUES (${provider}, ${providerId}, ${placeId})`);
  }
  await tx.execute(sql`
    INSERT INTO app.place_lookup (kind, place_id, provider_ref)
    SELECT 'details', ${placeId}, ${ref}
     WHERE EXISTS (
       SELECT 1 FROM app.place_provider_ref
        WHERE provider = ${provider} AND provider_id = ${providerId}
          AND (fetched_at IS NULL OR fetched_at < now() - ${DETAILS_MAX_AGE}::interval))
    ON CONFLICT (place_id) WHERE kind = 'details' AND status IN ('queued', 'running') DO NOTHING`);
  return {
    placeId,
    snapshot: {
      v: 1,
      name: place.name,
      kind,
      lat: place.lat,
      lng: place.lng,
      providerRef: ref,
      ...(place.attribution === undefined ? {} : { attribution: place.attribution }),
    },
  };
}
