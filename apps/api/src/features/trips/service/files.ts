import {
  type BookingFileResponse,
  type BookingFileType,
  type FileRemoveChange,
  MAX_BOOKING_FILES,
} from "@whenture/contracts";
import { type Actor, type DocumentKind, decide } from "@whenture/core";
import { bookingFiles } from "@whenture/db";
import { type SQL, sql } from "drizzle-orm";
import { ProblemError } from "../../../problem.ts";
import { bookingFileOf, type StoredFile } from "../queries.ts";
import {
  bumpVersion,
  conflict,
  idUnused,
  lockTrip,
  mapUniqueViolation,
  notFound,
  type RemovedFile,
  type Run,
  rows,
  type ServiceContext,
  type Tx,
} from "./shared.ts";

/*
 * The rows behind a booking's files. The objects are the routes' to store before and to delete
 * after the transaction (docs/adr/0005-booking-files.md).
 */

/** Every 404 about a file is the one for an unknown trip, so it tells nobody what exists. */
export const noSuchFile = () => notFound("No such trip");

export function checkCanAddFiles(actor: Actor, tripId: string): void {
  if (decide(actor, "plan.edit", { tripId }).allowed) return;
  throw new ProblemError("forbidden", { detail: "Your role cannot add files" });
}

/** By the stored type, which can be one the API never writes, such as an imported `car`. */
const DOCUMENT_KIND: ReadonlyMap<string, DocumentKind> = new Map([
  ["flight", "ticket"],
  ["train", "ticket"],
  ["hotel", "hotel"],
]);

export type NewFile = {
  id: string;
  name: string;
  type: BookingFileType;
  sizeBytes: number;
  sha256: string;
  key: string;
};

/**
 * Adds the row of a stored file to a live booking and one to the trip's version, in the caller's
 * transaction. The trip's lock makes uploads to it wait for each other, so the count holds.
 */
export async function addBookingFile(
  tx: Tx,
  context: ServiceContext,
  { tripId, bookingId }: { tripId: string; bookingId: string },
  file: NewFile,
): Promise<BookingFileResponse> {
  return await mapUniqueViolation(async () => {
    const { trip, actor } = await lockTrip(tx, context, tripId);
    checkCanAddFiles(actor, tripId);
    const [booking] = await rows<{ id: string; type: string }>(
      tx,
      sql`SELECT id, type FROM app.booking
           WHERE id = ${bookingId} AND trip_id = ${tripId} AND deleted_at IS NULL`,
    );
    if (booking === undefined) throw noSuchFile();
    await idUnused(tx, "document", file.id);
    const [live] = await rows<{ n: number }>(
      tx,
      sql`SELECT count(*)::int AS n FROM ${bookingFiles(tripId)} AND d.booking_id = ${booking.id}`,
    );
    if ((live?.n ?? 0) >= MAX_BOOKING_FILES) {
      throw conflict(`A booking has at most ${MAX_BOOKING_FILES} files`);
    }
    const kind = DOCUMENT_KIND.get(booking.type) ?? "other";
    const [added] = await rows<StoredFile>(
      tx,
      sql`INSERT INTO app.document (id, trip_id, booking_id, kind, title, r2_key, mime, size_bytes,
                                    sha256, sensitivity, source)
          VALUES (${file.id}, ${trip.id}, ${booking.id}, ${kind}, ${file.name},
                  ${file.key}, ${file.type}, ${file.sizeBytes}, ${file.sha256}, 'normal', 'upload')
          RETURNING id, title AS name, mime AS "contentType", size_bytes::int AS "sizeBytes",
                    to_json(created_at) #>> '{}' AS "addedAt"`,
    );
    const tripVersion = await bumpVersion(tx, trip);
    return { tripId: trip.id, tripVersion, file: bookingFileOf(added as StoredFile) };
  });
}

/** Soft-deletes the trip's files that also meet `which`, over `d`, and hands their keys on. */
async function removeWhere(run: Run, which: SQL): Promise<number> {
  const removed = await rows<RemovedFile>(
    run.tx,
    sql`UPDATE app.document SET deleted_at = now()
         WHERE id IN (SELECT d.id FROM ${bookingFiles(run.trip.id)} AND ${which})
        RETURNING id, r2_key AS key`,
  );
  run.removedFiles.push(...removed);
  return removed.length;
}

export async function fileRemove(run: Run, change: FileRemoveChange): Promise<void> {
  if ((await removeWhere(run, sql`d.id = ${change.fileId}`)) === 0) throw noSuchFile();
}

/** Removes every file of a booking. Only a live booking has files, so this comes before its own removal. */
export async function removeBookingFiles(run: Run, bookingId: string): Promise<void> {
  await removeWhere(run, sql`d.booking_id = ${bookingId}`);
}
