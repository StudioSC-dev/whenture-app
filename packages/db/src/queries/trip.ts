import { and, asc, desc, eq, isNull, lt, type SQL, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { costItem, place, stop, trip, tripMember } from "../schema.ts";

/*
 * The reads behind the trip screens (docs/reference/perf-queries.sql, Q5, Q6 and the trip list). Each is a
 * typed query builder that needs no database handle. Run one on any connection with
 * `const client = postgres(url); const q = tripItinerary(id).toSQL(); await client.unsafe(q.sql, [id])`
 * (`q.params` holds the same `[id]`); raw execution like this returns snake_case column names (`sort_key`, `total_minor`), not the camelCase keys of the
 * builder's result type. The budget run EXPLAINs the very same builder. Both filter on `trip_id`
 * first, so `stop_trip_day_idx` and an index on `cost_item` that starts with `trip_id` serve
 * them, and neither returns a soft-deleted row.
 */

const qb = new QueryBuilder();

/**
 * Q5: the live stops of one trip, in screen order: by date, then by `sort_key` within a day.
 * Unscheduled stops (null date) come last. Each row carries its place snapshot, cost input and
 * the stored details of its saved place (a left join on `place`'s primary key), so the
 * itinerary needs no query per stop.
 */
export function tripItinerary(tripId: string) {
  return qb
    .select({
      id: stop.id,
      date: stop.date,
      sortKey: stop.sortKey,
      title: stop.title,
      kind: stop.kind,
      durationMin: stop.durationMin,
      fixedStartLocal: stop.fixedStartLocal,
      tz: stop.tz,
      placeId: stop.placeId,
      note: stop.note,
      bookingId: stop.bookingId,
      version: stop.version,
      placeSnapshot: stop.placeSnapshot,
      placeSnapshotVersion: stop.placeSnapshotVersion,
      costInput: stop.costInput,
      costInputVersion: stop.costInputVersion,
      placeDetails: place.details,
      placeDetailsVersion: place.detailsVersion,
    })
    .from(stop)
    .leftJoin(place, eq(place.id, stop.placeId))
    .where(and(eq(stop.tripId, tripId), isNull(stop.deletedAt)))
    .orderBy(asc(stop.date), asc(stop.sortKey));
}

/**
 * The trip list: the live trips one user is a member of, newest first by id, with the user's
 * role. `cursor` is the last id of the previous page. It reads `limit + 1` rows so the caller can
 * tell whether a next page exists without a second query. Reading `trip_member` through
 * `trip_member_user_trip_idx` (user_id, trip_id) backwards gives the order with no sort, and each
 * member row looks its trip up by primary key in a lateral subquery. The subquery's `limit 1`
 * (the key is unique, so it drops nothing) keeps Postgres from flattening it into a hash join
 * that scans the whole `trip` table, so a page costs the same however many trips exist.
 */
export function tripsForUser(userId: string, cursor: string | null, limit: number) {
  const live = qb
    .select({
      id: trip.id,
      title: trip.title,
      status: trip.status,
      startDate: trip.startDate,
      endDate: trip.endDate,
      homeCurrency: trip.homeCurrency,
      version: trip.version,
    })
    .from(trip)
    .where(and(eq(trip.id, tripMember.tripId), isNull(trip.deletedAt)))
    .limit(1)
    .as("live_trip");
  return qb
    .select({
      id: live.id,
      title: live.title,
      status: live.status,
      startDate: live.startDate,
      endDate: live.endDate,
      homeCurrency: live.homeCurrency,
      version: live.version,
      role: tripMember.role,
    })
    .from(tripMember)
    .innerJoinLateral(live, sql`true`)
    .where(
      and(
        eq(tripMember.userId, userId),
        cursor === null ? undefined : lt(tripMember.tripId, cursor),
      ),
    )
    .orderBy(desc(tripMember.tripId))
    .limit(limit + 1);
}

/**
 * Q6: the live cost items of one trip, one row per category and currency. Amounts in different
 * currencies are never added together. `totalMinor` is the sum in minor units, as a decimal
 * string because Postgres sums a bigint into a numeric.
 */
export function tripCostByCategory(tripId: string) {
  return qb
    .select({
      category: costItem.category,
      currency: costItem.currency,
      totalMinor: sql<string>`sum(${costItem.amountMinor})`.as("total_minor"),
    })
    .from(costItem)
    .where(and(eq(costItem.tripId, tripId), isNull(costItem.deletedAt)))
    .groupBy(costItem.category, costItem.currency)
    .orderBy(asc(costItem.category), asc(costItem.currency));
}

/**
 * The rows of `document` that count as files of a trip's bookings, as `d`, to go after `FROM`. The
 * one place that says so: listing, counting, downloading and removing all read through it, and
 * more conditions can follow with `AND`. Any other row counts as not there. The trip itself is
 * the caller's to check.
 */
export function bookingFiles(tripId: string): SQL {
  return sql`app.document d
      JOIN app.booking fb ON fb.id = d.booking_id
     WHERE d.trip_id = ${tripId} AND fb.trip_id = ${tripId}
       AND d.deleted_at IS NULL AND fb.deleted_at IS NULL
       AND d.owner_user_id IS NULL AND d.sensitivity = 'normal' AND d.source = 'upload'
       AND d.mime IN ('application/pdf', 'image/jpeg', 'image/png')
       AND d.r2_key ~ ('^booking-files/' || ${tripId}::uuid
             || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')`;
}

/**
 * The whole bookings read: the trip's id, the caller's role, and the live trip's bookings that
 * were not removed, each with the live stops of the same trip linked to it and its files, oldest
 * first. One statement and one row, or no row for a trip that is not live or a caller who is not a
 * member. The caller checks the details and puts the bookings and the stop ids in order.
 */
export function tripBookings(tripId: string, userId: string): SQL {
  return sql`
    SELECT t.id AS "tripId", m.role,
           (SELECT coalesce(json_agg(json_build_object(
                     'id', b.id, 'type', b.type, 'status', b.status, 'provider', b.provider,
                     'confirmationCode', b.confirmation_code, 'details', b.details,
                     'detailsVersion', b.details_version,
                     'stopIds', coalesce(linked.stop_ids, '[]'::json),
                     'files', coalesce(attached.files, '[]'::json))), '[]'::json)
              FROM app.booking b
              LEFT JOIN (SELECT s.booking_id, json_agg(s.id) AS stop_ids
                           FROM app.stop s
                          WHERE s.trip_id = ${tripId} AND s.booking_id IS NOT NULL
                            AND s.deleted_at IS NULL
                          GROUP BY s.booking_id) linked ON linked.booking_id = b.id
              LEFT JOIN (SELECT d.booking_id, json_agg(json_build_object(
                                  'id', d.id, 'name', d.title, 'contentType', d.mime,
                                  'sizeBytes', d.size_bytes, 'addedAt', d.created_at)
                                  ORDER BY d.created_at, d.id) AS files
                           FROM ${bookingFiles(tripId)}
                          GROUP BY d.booking_id) attached ON attached.booking_id = b.id
             WHERE b.trip_id = ${tripId} AND b.deleted_at IS NULL) AS bookings
      FROM app.trip t
      JOIN app.trip_member m ON m.trip_id = t.id AND m.user_id = ${userId}
     WHERE t.id = ${tripId} AND t.deleted_at IS NULL`;
}
