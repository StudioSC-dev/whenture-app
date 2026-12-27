import {
  BOOKING_DETAILS_VERSION,
  type BookingAddChange,
  BookingDetails,
  type BookingRemoveChange,
  type BookingStatus,
  type BookingType,
  type BookingUpdateChange,
} from "@whenture/contracts";
import { costCategoryOf, costPhaseOf, type StopKind } from "@whenture/core";
import { sql } from "drizzle-orm";
import { checkBookingParts, storedBookingDetails, storedParts } from "./booking-details.ts";
import { removeBookingFiles } from "./files.ts";
import { conflict, idUnused, notFound, type Run, rows } from "./shared.ts";

/*
 * The three booking changes. `stop.booking_id` is the only link between a booking and the stops
 * it covers, and a live, confirmed, priced booking has exactly one live `cost_item`.
 */

/** The kind of stop whose category and phase a booking's cost counts under. */
const COST_KIND: Readonly<Record<BookingType, StopKind>> = {
  flight: "flight",
  hotel: "stay",
  train: "transit",
  restaurant: "food",
  activity: "activity",
  other: "other",
};

type Booking = {
  /** As Postgres prints it: lower case. */
  id: string;
  type: BookingType;
  status: BookingStatus;
  provider: string | null;
  confirmationCode: string | null;
  details: BookingDetails;
};

const noSuchBooking = () => notFound("No such booking in this trip");

async function liveBooking(run: Run, bookingId: string): Promise<Booking> {
  const [found] = await rows<
    Omit<Booking, "details"> & { details: unknown; detailsVersion: number }
  >(
    run.tx,
    sql`SELECT id, type, status, provider, confirmation_code AS "confirmationCode", details,
               details_version AS "detailsVersion"
          FROM app.booking
         WHERE id = ${bookingId} AND trip_id = ${run.trip.id} AND deleted_at IS NULL`,
  );
  if (found === undefined) throw noSuchBooking();
  const { details, detailsVersion, ...booking } = found;
  return { ...booking, details: storedBookingDetails(found.id, details, detailsVersion) };
}

/** Clears every link to a booking in the trip, the links of removed stops included. */
async function clearLinks(run: Run, bookingId: string): Promise<void> {
  await run.tx.execute(sql`
    UPDATE app.stop SET booking_id = NULL, version = version + 1, updated_at = now()
     WHERE trip_id = ${run.trip.id} AND booking_id = ${bookingId}`);
}

/** Makes `stopIds` the live stops the booking covers. A link that stays as it is writes nothing. */
async function replaceLinks(
  run: Run,
  bookingId: string,
  stopIds: readonly string[],
): Promise<void> {
  const wanted = [...new Set(stopIds.map((id) => id.toLowerCase()))];
  const stops = await rows<{ id: string; bookingId: string | null }>(
    run.tx,
    sql`SELECT id, booking_id AS "bookingId" FROM app.stop
         WHERE trip_id = ${run.trip.id} AND deleted_at IS NULL
           AND (booking_id = ${bookingId}${wanted.length > 0 ? sql` OR id IN ${wanted}` : sql``})`,
  );
  const named = stops.filter((s) => wanted.includes(s.id));
  if (named.length < wanted.length) throw notFound("No such stop in this trip");
  if (named.some((s) => s.bookingId !== null && s.bookingId !== bookingId)) {
    throw conflict("A stop can have only one booking");
  }
  const link = async (ids: readonly string[], to: string | null) => {
    if (ids.length === 0) return;
    await run.tx.execute(sql`
      UPDATE app.stop SET booking_id = ${to}, version = version + 1, updated_at = now()
       WHERE trip_id = ${run.trip.id} AND id IN ${ids}`);
  };
  await link(
    stops.filter((s) => !wanted.includes(s.id)).map((s) => s.id),
    null,
  );
  await link(
    named.filter((s) => s.bookingId === null).map((s) => s.id),
    bookingId,
  );
}

async function removeCost(run: Run, bookingId: string): Promise<void> {
  await run.tx.execute(sql`
    UPDATE app.cost_item SET deleted_at = now(), updated_at = now()
     WHERE trip_id = ${run.trip.id} AND source = 'booking' AND source_id = ${bookingId}
       AND deleted_at IS NULL`);
}

/**
 * Gives a confirmed, priced booking its one live cost, and soft-deletes that cost otherwise.
 * `(source, source_id)` is unique over every trip, removed rows included, so counting again
 * revives the same row. A row of another trip is never changed: 409.
 */
async function syncCost(run: Run, booking: Booking): Promise<void> {
  const { price, paid } = booking.details;
  if (booking.status !== "confirmed" || price === null) return await removeCost(run, booking.id);
  const kind = COST_KIND[booking.type];
  const written = await rows<{ id: string }>(
    run.tx,
    sql`INSERT INTO app.cost_item AS c (trip_id, category, phase, status, amount_minor, currency,
                                        source, source_id)
        VALUES (${run.trip.id}, ${costCategoryOf(kind)}, ${costPhaseOf(kind)},
                ${paid ? "paid" : "booked_unpaid"}, ${price.amountMinor}, ${price.currency},
                'booking', ${booking.id})
        ON CONFLICT (source, source_id) DO UPDATE
           SET category = excluded.category, phase = excluded.phase, status = excluded.status,
               amount_minor = excluded.amount_minor, currency = excluded.currency,
               estimate_key = NULL, deleted_at = NULL, updated_at = now()
         WHERE c.trip_id = excluded.trip_id
        RETURNING c.id`,
  );
  if (written.length === 0) throw conflict("The booking's cost belongs to another trip");
}

export async function bookingAdd(run: Run, change: BookingAddChange): Promise<void> {
  await idUnused(run.tx, "booking", change.id);
  const details = BookingDetails.parse({
    title: change.title,
    parts: storedParts(change.parts),
    paid: change.paid ?? false,
    note: change.note ?? null,
    price: change.price ?? null,
  });
  checkBookingParts(change.bookingType, details.parts);
  const booking: Booking = {
    // The spelling Postgres prints, which `cost_item.source_id` must match as text.
    id: change.id.toLowerCase(),
    type: change.bookingType,
    status: change.status ?? "pending_confirm",
    provider: change.provider ?? null,
    confirmationCode: change.confirmationCode ?? null,
    details,
  };
  await run.tx.execute(sql`
    INSERT INTO app.booking (id, trip_id, type, status, provider, confirmation_code, details,
                             details_version, source, created_by)
    VALUES (${booking.id}, ${run.trip.id}, ${booking.type}, ${booking.status}, ${booking.provider},
            ${booking.confirmationCode}, ${JSON.stringify(details)}::jsonb,
            ${BOOKING_DETAILS_VERSION}, 'manual', ${run.userId})`);
  if (change.stopIds !== undefined) await replaceLinks(run, booking.id, change.stopIds);
  await syncCost(run, booking);
}

export async function bookingUpdate(run: Run, change: BookingUpdateChange): Promise<void> {
  const current = await liveBooking(run, change.bookingId);
  const stored = current.details;
  const details = BookingDetails.parse({
    title: change.title ?? stored.title,
    parts: change.parts === undefined ? stored.parts : storedParts(change.parts),
    paid: change.paid ?? stored.paid,
    note: change.note === undefined ? stored.note : change.note,
    price: change.price === undefined ? stored.price : change.price,
  });
  checkBookingParts(current.type, details.parts);
  const next: Booking = {
    ...current,
    status: change.status ?? current.status,
    provider: change.provider === undefined ? current.provider : change.provider,
    confirmationCode:
      change.confirmationCode === undefined ? current.confirmationCode : change.confirmationCode,
    details,
  };
  const cancelled = next.status === "cancelled";
  if (cancelled && change.stopIds !== undefined && change.stopIds.length > 0) {
    throw conflict("A cancelled booking covers no stops");
  }
  await run.tx.execute(sql`
    UPDATE app.booking
       SET status = ${next.status}, provider = ${next.provider},
           confirmation_code = ${next.confirmationCode},
           details = ${JSON.stringify(details)}::jsonb, updated_at = now()
     WHERE id = ${next.id}`);
  if (cancelled) await clearLinks(run, next.id);
  else if (change.stopIds !== undefined) await replaceLinks(run, next.id, change.stopIds);
  await syncCost(run, next);
}

export async function bookingRemove(run: Run, change: BookingRemoveChange): Promise<void> {
  await removeBookingFiles(run, change.bookingId);
  const [removed] = await rows<{ id: string }>(
    run.tx,
    sql`UPDATE app.booking SET deleted_at = now(), updated_at = now()
         WHERE id = ${change.bookingId} AND trip_id = ${run.trip.id} AND deleted_at IS NULL
        RETURNING id`,
  );
  if (removed === undefined) throw noSuchBooking();
  await clearLinks(run, removed.id);
  await removeCost(run, removed.id);
}
