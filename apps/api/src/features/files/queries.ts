import { decide } from "@whenture/core";
import { bookingFiles } from "@whenture/db";
import { sql } from "drizzle-orm";
import type { AppDeps } from "../../types.ts";
import { checkCanAddFiles, noSuchFile } from "../trips/service/index.ts";

type Db = AppDeps["db"];

/**
 * Checks, before anything is stored, what the write checks again under its locks: the trip, the
 * caller's role and the booking. Gives the trip's id as Postgres prints it.
 */
export async function checkUploadTarget(
  db: Db,
  userId: string,
  { tripId, bookingId }: { tripId: string; bookingId: string },
): Promise<string> {
  const [found] = (await db.execute(sql`
    SELECT t.id, m.role,
           EXISTS (SELECT 1 FROM app.booking b
                    WHERE b.id = ${bookingId} AND b.trip_id = t.id AND b.deleted_at IS NULL) AS booking
      FROM app.trip t
      JOIN app.trip_member m ON m.trip_id = t.id AND m.user_id = ${userId}
     WHERE t.id = ${tripId} AND t.deleted_at IS NULL`)) as unknown as {
    id: string;
    role: string;
    booking: boolean;
  }[];
  if (found === undefined) throw noSuchFile();
  const membership = { tripId, role: found.role };
  checkCanAddFiles({ userId, membership, shareLink: null }, tripId);
  if (!found.booking) throw noSuchFile();
  return found.id;
}

export type FileRow = { id: string; name: string; contentType: string; key: string };

/** A file of one of the trip's live bookings that the caller may open, or undefined. */
export async function fileToOpen(
  db: Db,
  userId: string,
  { tripId, fileId }: { tripId: string; fileId: string },
): Promise<FileRow | undefined> {
  const [found] = (await db.execute(sql`
    SELECT f.id, f.title AS name, f.mime AS "contentType", f.r2_key AS key, m.role, f.kind,
           f.sensitivity, f.owner_user_id AS "ownerUserId"
      FROM app.trip t
      JOIN app.trip_member m ON m.trip_id = t.id AND m.user_id = ${userId}
      JOIN (SELECT d.* FROM ${bookingFiles(tripId)} AND d.id = ${fileId}) f ON f.trip_id = t.id
     WHERE t.id = ${tripId} AND t.deleted_at IS NULL`)) as unknown as (FileRow & {
    role: string;
    kind: string;
    sensitivity: string;
    ownerUserId: string | null;
  })[];
  if (found === undefined) return undefined;
  const { role, kind, sensitivity, ownerUserId, ...file } = found;
  const actor = { userId, membership: { tripId, role }, shareLink: null };
  const document = { tripId, kind, sensitivity, ownerUserId };
  return decide(actor, "document.view", document).allowed ? file : undefined;
}
