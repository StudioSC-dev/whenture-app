import { createHash } from "node:crypto";
import type { Db } from "@whenture/db";
import { sql } from "drizzle-orm";
import { applyTripChanges, createTrip } from "../features/trips/service/index.ts";
import { reserveIdempotencyKey, storeIdempotentResponse } from "../idempotency.ts";
import type { TripImportSource } from "./sources.ts";

/** The service takes at most this many changes per call. */
const CHANGES_PER_CALL = 100;

export type ImportOutcome = { outcome: "applied" | "replayed"; tripId: string };

/** An import that cannot start: an unknown source or user. */
export class ImportError extends Error {
  override name = "ImportError";
}

/**
 * Imports one file for one user. In one transaction it reserves the idempotency key
 * `import:<source>:<sha256 of the file>` for the user, then calls `createTrip` and
 * `applyTripChanges` with origin `import`. The same file again replays the stored answer and
 * writes nothing, however long after the first import. Any error rolls the whole import back.
 */
export async function importTrip(
  db: Db,
  sources: ReadonlyMap<string, TripImportSource>,
  input: { source: string; file: Uint8Array; userId: string },
): Promise<ImportOutcome> {
  const source = sources.get(input.source);
  if (source === undefined) {
    const names = [...sources.keys()].sort();
    throw new ImportError(
      `Unknown source "${input.source}". Registered sources: ${names.length === 0 ? "none" : names.join(", ")}`,
    );
  }
  const { trip, changes } = source.parse(input.file);
  const digest = createHash("sha256").update(input.file).digest("hex");
  const key = `import:${input.source}:${digest}`;
  const context = { userId: input.userId, origin: "import" } as const;

  return await db.transaction(async (tx) => {
    const [user] = await tx.execute(sql`
      SELECT id FROM app.app_user
       WHERE id::text = ${input.userId} AND deleted_at IS NULL`);
    if (user === undefined) throw new ImportError(`Unknown user "${input.userId}"`);
    // Import keys never expire: the same file must replay, not import again, at any later date.
    const reservation = await reserveIdempotencyKey(tx, input.userId, key, digest, {
      expires: false,
    });
    if (reservation.kind === "replay") {
      return { outcome: "replayed", tripId: (reservation.body as { tripId: string }).tripId };
    }
    let result = await createTrip(tx, context, trip);
    for (let i = 0; i < changes.length; i += CHANGES_PER_CALL) {
      result = await applyTripChanges(
        tx,
        context,
        result.tripId,
        changes.slice(i, i + CHANGES_PER_CALL),
      );
    }
    await storeIdempotentResponse(tx, input.userId, key, 201, result);
    return { outcome: "applied", tripId: result.tripId };
  });
}
