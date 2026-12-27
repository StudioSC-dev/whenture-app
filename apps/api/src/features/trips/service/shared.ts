import type { Actor } from "@whenture/core";
import { type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Tx } from "../../../idempotency.ts";
import { ProblemError } from "../../../problem.ts";

export type { Tx };

/** Who is writing, and through what. Permissions depend only on `userId`. */
export type ServiceContext = {
  userId: string;
  origin: "api" | "import";
};

/** Runs raw SQL inside the caller's transaction and returns its rows. */
export async function rows<T>(tx: Tx, query: SQL): Promise<T[]> {
  return (await tx.execute(query)) as unknown as T[];
}

export type TripState = {
  id: string;
  title: string;
  status: string;
  startDate: string | null;
  endDate: string | null;
  homeCurrency: string;
  paceOverride: string | null;
  version: number;
};

/**
 * Locks the live trip row `FOR UPDATE`, so writes to one trip are serialized, and loads the
 * caller's membership `FOR SHARE`. Not a live member of a live trip: 404.
 */
export async function lockTrip(
  tx: Tx,
  context: ServiceContext,
  tripId: string,
): Promise<{ trip: TripState; actor: Actor }> {
  const [trip] = await rows<TripState>(
    tx,
    sql`SELECT id, title, status, start_date::text AS "startDate", end_date::text AS "endDate",
               home_currency AS "homeCurrency", pace_override AS "paceOverride", version
          FROM app.trip WHERE id = ${tripId} AND deleted_at IS NULL
           FOR UPDATE`,
  );
  if (trip === undefined) throw notFound("No such trip");
  const [member] = await rows<{ role: string }>(
    tx,
    sql`SELECT role FROM app.trip_member WHERE trip_id = ${tripId} AND user_id = ${context.userId}
           FOR SHARE`,
  );
  if (member === undefined) throw notFound("No such trip");
  const membership = { tripId, role: member.role };
  return { trip, actor: { userId: context.userId, membership, shareLink: null } };
}

/** Adds one to the trip's version and returns the new one. */
export async function bumpVersion(tx: Tx, trip: TripState): Promise<number> {
  const [bumped] = await rows<{ version: number }>(
    tx,
    sql`UPDATE app.trip SET version = version + 1, updated_at = now() WHERE id = ${trip.id}
        RETURNING version`,
  );
  return bumped?.version ?? trip.version + 1;
}

/** A file whose row was removed. Its object is the caller's to delete, after the commit. */
export type RemovedFile = { id: string; key: string };

/** One batch of changes being applied. */
export type Run = {
  tx: Tx;
  userId: string;
  trip: TripState;
  /** The version the trip will have after this batch. */
  nextVersion: number;
  deleted: boolean;
  removedFiles: RemovedFile[];
};

/** A new row's id must be free everywhere, removed rows included. */
export async function idUnused(
  tx: Tx,
  table: "stop" | "trip_city" | "cost_item" | "booking" | "document",
  id: string,
): Promise<void> {
  const used = await rows<{ id: string }>(
    tx,
    sql`SELECT id FROM ${sql.raw(`app.${table}`)} WHERE id = ${id}`,
  );
  if (used.length > 0) throw conflict("The id is already used");
}

export function notFound(detail: string): ProblemError {
  return new ProblemError("not_found", { detail });
}

export function conflict(detail: string): ProblemError {
  return new ProblemError("conflict", { detail });
}

/** A body that fails its schema: 400 `invalid_request` naming the first fields. */
export function invalidRequest(error: z.ZodError): ProblemError {
  const fields = [...new Set(error.issues.map((issue) => issue.path.join(".")))].filter(Boolean);
  return new ProblemError("invalid_request", {
    detail: `Invalid field: ${fields.slice(0, 5).join(", ") || "request"}`,
  });
}

/** Postgres `unique_violation`, possibly wrapped by the query builder. */
export function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 3; depth++) {
    if (typeof e === "object" && "code" in e && (e as { code: unknown }).code === "23505") {
      return true;
    }
    e = typeof e === "object" && "cause" in e ? (e as { cause: unknown }).cause : undefined;
  }
  return false;
}

/** A race on a client-made id ends in a unique-key error: that is 409, not 500. */
export async function mapUniqueViolation<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict("An id in this request is already used");
    throw error;
  }
}

const DAY_MS = 86_400_000;

function utcDay(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1);
}

/** Number of dates from `start` to `end`, both included. */
export function dateSpan(start: string, end: string): number {
  return Math.round((utcDay(end) - utcDay(start)) / DAY_MS) + 1;
}

/** `date` plus `days`, as `YYYY-MM-DD`. */
export function addDays(date: string, days: number): string {
  return new Date(utcDay(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The most dates a trip can have. */
export const MAX_TRIP_DAYS = 180;

/** Trip date rules: both or neither, start not after end, at most 180 dates. */
export function checkTripDates(start: string | null, end: string | null): void {
  if ((start === null) !== (end === null)) {
    throw conflict("A trip has both a start and an end date, or neither");
  }
  if (start === null || end === null) return;
  if (start > end) throw conflict("The trip starts after it ends");
  if (dateSpan(start, end) > MAX_TRIP_DAYS) {
    throw conflict(`A trip has at most ${MAX_TRIP_DAYS} days`);
  }
}

/** City date rules: start not after end, and inside the trip dates. */
export function checkCityDates(
  city: { startDate: string; endDate: string },
  trip: { startDate: string | null; endDate: string | null },
): void {
  if (city.startDate > city.endDate) throw conflict("A city starts after it ends");
  if (
    trip.startDate === null ||
    trip.endDate === null ||
    city.startDate < trip.startDate ||
    city.endDate > trip.endDate
  ) {
    throw conflict("A city's dates must be inside the trip dates");
  }
}

/** A scheduled date must be inside the trip dates. */
export function checkInsideTrip(
  date: string,
  trip: { startDate: string | null; endDate: string | null },
  what: string,
): void {
  if (
    trip.startDate === null ||
    trip.endDate === null ||
    date < trip.startDate ||
    date > trip.endDate
  ) {
    throw conflict(`${what} must be inside the trip dates`);
  }
}

/** `HH:MM` for a Postgres `time` value (`HH:MM:SS`), or null. */
export function localTime(value: string | null): string | null {
  return value === null ? null : value.slice(0, 5);
}
