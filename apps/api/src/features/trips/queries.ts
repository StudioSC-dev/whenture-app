import type { BookingFile } from "@whenture/contracts";
import { tripBookings, tripItinerary, tripsForUser } from "@whenture/db";
import { sql } from "drizzle-orm";
import type { AppDeps } from "../../types.ts";

/*
 * Reads behind the trip routes. Each is one statement, whatever the trip's size, never one per
 * stop. The itinerary is one statement too, so Postgres reads all of it from one snapshot: a
 * change that commits while it runs is either wholly in the itinerary or wholly out of it.
 */

type Db = AppDeps["db"];
/** The database or an open transaction: anything that runs a statement. */
type Executor = Pick<Db, "execute">;

/** A Postgres `date` as `YYYY-MM-DD`, whether the driver gave a string or a Date. */
export function isoDate(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

export type TripListRow = {
  id: string;
  title: string;
  status: string;
  startDate: string | null;
  endDate: string | null;
  homeCurrency: string;
  version: number;
  role: string;
};

/** One page of the user's live trips plus one row, so the caller can tell a next page exists. */
export async function listTrips(
  db: Db,
  userId: string,
  cursor: string | null,
  limit: number,
): Promise<TripListRow[]> {
  const query = tripsForUser(userId, cursor, limit).toSQL();
  const found = await db.$client.unsafe<Record<string, unknown>[]>(
    query.sql,
    query.params as never[],
  );
  return found.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    status: String(r.status),
    startDate: isoDate(r.start_date),
    endDate: isoDate(r.end_date),
    homeCurrency: String(r.home_currency),
    version: Number(r.version),
    role: String(r.role),
  }));
}

export type TripHead = {
  id: string;
  title: string;
  status: string;
  startDate: string | null;
  endDate: string | null;
  homeCurrency: string;
  paceOverride: string | null;
  version: number;
  role: string;
  cities: {
    id: string;
    name: string;
    tz: string;
    startDate: string;
    endDate: string;
    sortKey: string;
  }[];
  days: {
    date: string;
    theme: string | null;
    notes: string | null;
    startLocal: string | null;
    paceOverride: string | null;
  }[];
};

export type StopReadRow = {
  id: string;
  date: string | null;
  sortKey: string;
  title: string;
  kind: string;
  durationMin: number;
  fixedStartLocal: string | null;
  tz: string;
  placeId: string | null;
  note: string | null;
  bookingId: string | null;
  version: number;
  placeSnapshot: Record<string, unknown> | null;
  costInput: Record<string, unknown> | null;
  placeDetails: Record<string, unknown> | null;
};

export type LegRow = { fromStopId: string; toStopId: string; mode: string; options: unknown };

/** The itinerary's stored rows: the trip head, its live stops (Q5) and its stored legs. */
export type ItineraryRows = TripHead & { stops: StopReadRow[]; legs: LegRow[] };

/** One Q5 row, with the snake_case column names of the builder's SQL. */
function stopRow(r: Record<string, unknown>): StopReadRow {
  return {
    id: String(r.id),
    date: isoDate(r.date),
    sortKey: String(r.sort_key),
    title: String(r.title),
    kind: String(r.kind),
    durationMin: Number(r.duration_min),
    fixedStartLocal: r.fixed_start_local === null ? null : String(r.fixed_start_local),
    tz: String(r.tz),
    placeId: r.place_id === null ? null : String(r.place_id),
    note: r.note === null ? null : String(r.note),
    bookingId: r.booking_id === null ? null : String(r.booking_id),
    version: Number(r.version),
    placeSnapshot: (r.place_snapshot ?? null) as Record<string, unknown> | null,
    costInput: (r.cost_input ?? null) as Record<string, unknown> | null,
    placeDetails: (r.details ?? null) as Record<string, unknown> | null,
  };
}

/**
 * The live trip with the caller's role, its live cities, its stored days, its live stops with
 * their places' stored details (the Q5 builder) and its stored legs, or undefined for a trip that
 * is not live or a caller who is not a member. One statement, so every part comes from the same
 * snapshot with no transaction and no pinned connection.
 */
export async function tripItineraryRows(
  db: Executor,
  tripId: string,
  userId: string,
): Promise<ItineraryRows | undefined> {
  const [row] = (await db.execute(sql`
    SELECT t.id, t.title, t.status, t.start_date::text AS "startDate", t.end_date::text AS "endDate",
           t.home_currency AS "homeCurrency", t.pace_override AS "paceOverride", t.version, m.role,
           (SELECT coalesce(json_agg(json_build_object(
                     'id', c.id, 'name', c.name, 'tz', c.tz, 'startDate', c.start_date,
                     'endDate', c.end_date, 'sortKey', c.sort_key)), '[]'::json)
              FROM app.trip_city c WHERE c.trip_id = t.id AND c.deleted_at IS NULL) AS cities,
           (SELECT coalesce(json_agg(json_build_object(
                     'date', d.date, 'theme', d.theme, 'notes', d.notes,
                     'startLocal', d.start_local, 'paceOverride', d.pace_override)), '[]'::json)
              FROM app.trip_day d WHERE d.trip_id = t.id) AS days,
           (SELECT coalesce(json_agg(s ORDER BY s.date, s.sort_key), '[]'::json)
              FROM ${tripItinerary(tripId)} s) AS stops,
           (SELECT coalesce(json_agg(json_build_object(
                     'fromStopId', l.from_stop_id, 'toStopId', l.to_stop_id, 'mode', l.mode,
                     'options', l.options)), '[]'::json)
              FROM app.leg l WHERE l.trip_id = t.id) AS legs
      FROM app.trip t
      JOIN app.trip_member m ON m.trip_id = t.id AND m.user_id = ${userId}
     WHERE t.id = ${tripId} AND t.deleted_at IS NULL`)) as unknown as (TripHead & {
    stops: Record<string, unknown>[];
    legs: LegRow[];
  })[];
  if (row === undefined) return undefined;
  return { ...row, stops: row.stops.map(stopRow) };
}

/** A file as a statement gives it; `addedAt` is as Postgres prints a timestamp in JSON. */
export type StoredFile = {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  addedAt: string;
};

/** A file as every response gives it. */
export function bookingFileOf(file: StoredFile): BookingFile {
  return { ...file, addedAt: new Date(file.addedAt).toISOString() };
}

export type BookingRows = {
  tripId: string;
  /** The caller's role, for the policy decision. */
  role: string;
  bookings: {
    id: string;
    type: string;
    status: string;
    provider: string | null;
    confirmationCode: string | null;
    details: unknown;
    detailsVersion: number;
    stopIds: string[];
    /** Oldest first, then by id. */
    files: StoredFile[];
  }[];
};

/** The trip's bookings as stored, in no order, or undefined for a non-member. One statement. */
export async function tripBookingRows(
  db: Executor,
  tripId: string,
  userId: string,
): Promise<BookingRows | undefined> {
  const [row] = (await db.execute(tripBookings(tripId, userId))) as unknown as BookingRows[];
  return row;
}

export type BudgetInputs = {
  /** The caller's role, for the policy decision. */
  role: string;
  homeCurrency: string;
  members: number;
  stops: {
    id: string;
    kind: string;
    date: string | null;
    costInput: Record<string, unknown> | null;
  }[];
  costs: {
    estimateKey: string | null;
    category: string;
    status: string;
    amountMinor: number;
    currency: string;
    /** For the cost of a live confirmed booking of this trip: the live stops linked to it. */
    linkedStopIds: string[];
  }[];
  baseline: {
    snapshotId: string;
    lines: { amountMinor: number; currency: string }[];
    currency: string;
    lockedAt: string;
    lockedBy: string | null;
  } | null;
};

/** Everything the budget summary needs, in one query, or undefined for a non-member. */
export async function budgetInputs(
  db: Executor,
  tripId: string,
  userId: string,
): Promise<BudgetInputs | undefined> {
  const [row] = (await db.execute(sql`
    SELECT m.role, t.home_currency AS "homeCurrency",
           (SELECT count(*)::int FROM app.trip_member a WHERE a.trip_id = t.id) AS members,
           (SELECT coalesce(json_agg(json_build_object(
                     'id', s.id, 'kind', s.kind, 'date', s.date, 'costInput', s.cost_input)), '[]'::json)
              FROM app.stop s
             WHERE s.trip_id = t.id AND s.deleted_at IS NULL AND s.date IS NOT NULL
               AND s.cost_input IS NOT NULL) AS stops,
           (SELECT coalesce(json_agg(json_build_object(
                     'estimateKey', ci.estimate_key, 'category', ci.category, 'status', ci.status,
                     'amountMinor', ci.amount_minor, 'currency', ci.currency,
                     'linkedStopIds', coalesce(linked.stop_ids, '[]'::json))), '[]'::json)
              FROM app.cost_item ci
              LEFT JOIN (SELECT b.id::text AS source_id, json_agg(s.id) AS stop_ids
                           FROM app.booking b
                           JOIN app.stop s ON s.booking_id = b.id AND s.trip_id = b.trip_id
                                          AND s.deleted_at IS NULL
                          WHERE b.trip_id = t.id AND b.status = 'confirmed' AND b.deleted_at IS NULL
                          GROUP BY b.id) linked
                     ON ci.source = 'booking' AND ci.source_id = linked.source_id
             WHERE ci.trip_id = t.id AND ci.deleted_at IS NULL) AS costs,
           (SELECT json_build_object('snapshotId', es.id, 'lines', es.lines, 'currency', es.currency,
                     'lockedAt', b.created_at, 'lockedBy', b.set_by)
              FROM app.budget b JOIN app.estimate_snapshot es ON es.id = b.snapshot_id
             WHERE b.trip_id = t.id) AS baseline
      FROM app.trip t
      JOIN app.trip_member m ON m.trip_id = t.id AND m.user_id = ${userId}
     WHERE t.id = ${tripId} AND t.deleted_at IS NULL`)) as unknown as BudgetInputs[];
  return row;
}
