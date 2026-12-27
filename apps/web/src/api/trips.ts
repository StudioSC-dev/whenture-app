import { TripProblem, TripWriteResponse } from "@whenture/contracts";
import type { ApiClient } from "./client.ts";
import type { components } from "./schema.gen.ts";

export type TripList = components["schemas"]["TripListResponse"];
export type Itinerary = components["schemas"]["ItineraryResponse"];
export type BookingList = components["schemas"]["BookingsResponse"];
export type BookingFile = components["schemas"]["BookingFile"];
export type NewTrip = components["schemas"]["CreateTripRequest"];
export type TripChanges = components["schemas"]["TripChangesRequest"];
export type TripChange = TripChanges["changes"][number];

/** The list shows this many trips, the most one request may ask for. */
export const TRIP_LIST_LIMIT = 100;

/** The hosted app may have to wake up first. */
const READ_TIMEOUT_MS = 30_000;

/** Give up on an upload after this long: 10 MB takes a while on a hotel's Wi-Fi. */
export const UPLOAD_TIMEOUT_MS = 120_000;

/** A failed trip read. `code` stays plain text because `TripProblem.code` is an open list. */
export class TripReadError extends Error {
  /** The HTTP status, or null when no usable answer arrived. */
  readonly status: number | null;
  readonly code: string | null;

  constructor(status: number | null, code: string | null) {
    super(code ?? "request failed");
    this.name = "TripReadError";
    this.status = status;
    this.code = code;
  }
}

function problemCode(body: unknown): string | null {
  const parsed = TripProblem.pick({ code: true }).safeParse(body);
  return parsed.success ? parsed.data.code : null;
}

async function read<T>(
  call: (signal: AbortSignal) => Promise<{ data?: T; error?: unknown; response: Response }>,
  signal: AbortSignal,
): Promise<T> {
  let result: Awaited<ReturnType<typeof call>>;
  try {
    result = await call(AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]));
  } catch {
    throw new TripReadError(null, null);
  }
  if (result.data !== undefined) return result.data;
  throw new TripReadError(result.response.status, problemCode(result.error));
}

/** The traveler's newest trips. */
export function listTrips(client: ApiClient, signal: AbortSignal): Promise<TripList> {
  return read(
    (combined) =>
      client.GET("/v1/trips", {
        params: { query: { limit: TRIP_LIST_LIMIT } },
        signal: combined,
      }),
    signal,
  );
}

/** The whole itinerary of one trip. */
export function readTrip(
  client: ApiClient,
  tripId: string,
  signal: AbortSignal,
): Promise<Itinerary> {
  return read(
    (combined) =>
      client.GET("/v1/trips/{tripId}", { params: { path: { tripId } }, signal: combined }),
    signal,
  );
}

/** Every booking of one trip, cancelled ones included, in the order they start. */
export function readBookings(
  client: ApiClient,
  tripId: string,
  signal: AbortSignal,
): Promise<BookingList> {
  return read(
    (combined) =>
      client.GET("/v1/trips/{tripId}/bookings", {
        params: { path: { tripId } },
        signal: combined,
      }),
    signal,
  );
}

/** The bytes of a booking's file. A download that isn't as long as the file is a failed read. */
export async function readBookingFile(
  client: ApiClient,
  tripId: string,
  { id, sizeBytes }: Pick<BookingFile, "id" | "sizeBytes">,
  signal: AbortSignal,
): Promise<Blob> {
  const blob = await read(
    (combined) =>
      client.GET("/v1/trips/{tripId}/files/{fileId}", {
        params: { path: { tripId, fileId: id } },
        parseAs: "blob",
        signal: combined,
      }),
    signal,
  );
  if (blob.size !== sizeBytes) throw new TripReadError(null, null);
  return blob;
}

/**
 * One trip write: what it is for, the path's ids and the exact body. All plain data, except the
 * `file` of an upload, which is in memory and can't be stored.
 */
export type TripWrite =
  | { kind: "create"; body: NewTrip }
  | { kind: "changes"; tripId: string; body: TripChanges }
  | { kind: "file"; tripId: string; bookingId: string; id: string; file: File };

/** What came back for a write. `status` is null when no usable answer arrived. */
export interface WriteAnswer {
  status: number | null;
  code: string | null;
}

function post(client: ApiClient, write: TripWrite, key: string, signal: AbortSignal) {
  const header = { "idempotency-key": key };
  switch (write.kind) {
    case "create":
      return client.POST("/v1/trips", { params: { header }, body: write.body, signal });
    case "changes":
      return client.POST("/v1/trips/{tripId}/changes", {
        params: { header, path: { tripId: write.tripId } },
        body: write.body,
        signal,
      });
    case "file": {
      const { tripId, bookingId, id, file } = write;
      const form = new FormData();
      form.append("id", id);
      form.append("file", file, file.name);
      return client.POST("/v1/trips/{tripId}/bookings/{bookingId}/files", {
        params: { header, path: { tripId, bookingId } },
        // The generated type has text for the file; the form is what is sent.
        body: { id, file: file.name },
        bodySerializer: () => form,
        signal,
      });
    }
  }
}

/** Sends one write once. It never throws and never sends again. */
export async function sendTripWrite(
  client: ApiClient,
  write: TripWrite,
  key: string,
  signal: AbortSignal,
): Promise<WriteAnswer> {
  try {
    const { data, error, response } = await post(client, write, key, signal);
    if (!response.ok) return { status: response.status, code: problemCode(error) };
    // A success that isn't the API's answer (a hotel's Wi-Fi page, say) tells us nothing.
    return TripWriteResponse.safeParse(data).success
      ? { status: response.status, code: null }
      : { status: null, code: null };
  } catch {
    return { status: null, code: null };
  }
}
