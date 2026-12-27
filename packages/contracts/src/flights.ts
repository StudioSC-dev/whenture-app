import { z } from "zod";
import { BookingPartInput } from "./bookings.ts";
import { IanaZone, IsoDate, LocalTime, OriginCode, openList, UuidV7 } from "./common.ts";

/*
 * A flight lookup is queued, not a proxy, like a place search: the request stores the lookup and
 * returns at once; a runner outside every request asks the source; the client polls.
 */

/**
 * A flight number as typed: an airline code (two letters or digits with at least one letter, or
 * three letters), one to four digits and at most one letter, in Latin letters of either case, with
 * spaces anywhere. Once its spaces are removed and its letters capitalised, it is the same check
 * on `ZZ746`.
 */
const FLIGHT_NUMBER_AS_TYPED =
  /^\s*(?:[A-Za-z]\s*[A-Za-z0-9]|[0-9]\s*[A-Za-z]|[A-Za-z]\s*[A-Za-z]\s*[A-Za-z])\s*[0-9](?:\s*[0-9]){0,3}(?:\s*[A-Za-z])?\s*$/;

/**
 * A flight number. The request carries it as typed (`zz 746`); the API stores it with its spaces
 * removed and its letters capitalised (`ZZ746`). The published document describes the text as
 * typed, so it accepts what the endpoint accepts.
 */
export const FlightNumber = z
  .string()
  .regex(FLIGHT_NUMBER_AS_TYPED, "expected an airline code, 1 to 4 digits and at most one letter")
  .transform((value) => value.replace(/\s+/g, "").toUpperCase())
  .describe(
    "Flight number, for example ZZ746, zz 746, 5J5054 or CPA906; spaces and case are ignored",
  );
export type FlightNumber = z.infer<typeof FlightNumber>;

/** `POST /v1/flight-lookups`. `date` is the flight's local date of departure. */
export const FlightLookupRequest = z.object({
  id: UuidV7,
  flightNumber: FlightNumber,
  date: IsoDate,
});
export type FlightLookupRequest = z.infer<typeof FlightLookupRequest>;

/** `GET /v1/flight-lookups/{lookupId}`, path. */
export const FlightLookupPath = z.object({ lookupId: z.uuid() });
export type FlightLookupPath = z.infer<typeof FlightLookupPath>;

export const FlightLookupStatus = z.enum(["queued", "running", "done", "failed"]);
export type FlightLookupStatus = z.infer<typeof FlightLookupStatus>;

export const FlightLookupFailure = z.enum([
  "not_found",
  "unavailable",
  "limit_reached",
  "bad_request",
]);
export type FlightLookupFailure = z.infer<typeof FlightLookupFailure>;

/** The booking form's checks for one end: a leg's fields pass them or are null. */
const bookingEnd = BookingPartInput.shape.start.shape;

/** One end of a leg. Every field is null when the source did not give it. */
export const FlightLegSide = z.object({
  airport: OriginCode.nullable(),
  airportName: bookingEnd.name.unwrap(),
  date: IsoDate.nullable().describe("Local date at the airport"),
  time: LocalTime.nullable().describe("Local time at the airport"),
  tz: IanaZone.nullable().describe("The airport's zone as the source names it; a fallback only"),
  terminal: bookingEnd.terminal.unwrap(),
});
export type FlightLegSide = z.infer<typeof FlightLegSide>;

/** One flight from one airport to the next. */
export const FlightLeg = z.object({ departure: FlightLegSide, arrival: FlightLegSide });
export type FlightLeg = z.infer<typeof FlightLeg>;

/** The most legs a done lookup carries. */
export const MAX_FLIGHT_LEGS = 4;

/** `POST /v1/flight-lookups`, 202: always `queued`. */
export const FlightLookupQueued = z.object({
  id: z.uuid(),
  status: z.literal("queued"),
});
export type FlightLookupQueued = z.infer<typeof FlightLookupQueued>;

/**
 * An address the URL parser accepts, written as `https://` in small letters. The same two checks
 * run here and are published: `format: uri` and the pattern `^https://`.
 */
const HTTPS_SCHEME = "^https://";
const HttpsUrl = z
  .url({ protocol: /^https$/, error: "must be an https address" })
  .regex(new RegExp(HTTPS_SCHEME), "must start with https:// in small letters")
  .meta({ format: "uri", pattern: HTTPS_SCHEME });

/** JSON Schema `then` is spelled through a constant: Biome rejects a literal `then` key. */
const THEN = "then";

/** The JSON Schema clause "when `status` is `status`, `fields` are required". */
function requiredWhenStatus(status: string, fields: string[]): Record<string, unknown> {
  return {
    if: { properties: { status: { const: status } } },
    [THEN]: { required: fields },
  };
}

/**
 * `GET /v1/flight-lookups/{lookupId}`. `queued` and `running` come with `Retry-After: 1`; `done`
 * carries the `legs` (at most 4), the `attribution` to show with them, the address it links to
 * (`attributionUrl`, or null) and `busyToday`; `failed` carries the `reason` and `busyToday`.
 * `status` and `reason` are open lists: a client treats a status it does not know as not
 * finished, and a reason it does not know as `unavailable`.
 */
export const FlightLookupResult = z
  .object({
    id: z.uuid(),
    status: openList(FlightLookupStatus.options),
    legs: z
      .array(FlightLeg)
      .max(MAX_FLIGHT_LEGS)
      .optional()
      .describe("Present when status is done"),
    attribution: z.string().optional().describe("Present when status is done"),
    attributionUrl: HttpsUrl.nullable()
      .optional()
      .describe("Present when status is done: the address the attribution line links to, or null"),
    busyToday: z
      .boolean()
      .optional()
      .describe("Present when status is done or failed: many lookups were made in the last day"),
    reason: openList(FlightLookupFailure.options)
      .optional()
      .describe("Present when status is failed"),
  })
  .superRefine((result, ctx) => {
    const need = (field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [field], message });
    if (result.status === "done") {
      if (result.legs === undefined) need("legs", "done carries legs");
      if (result.attribution === undefined) need("attribution", "done carries the attribution");
      if (result.attributionUrl === undefined) {
        need("attributionUrl", "done carries the attribution's address or null");
      }
      if (result.busyToday === undefined) need("busyToday", "done carries busyToday");
    }
    if (result.status === "failed") {
      if (result.reason === undefined) need("reason", "failed carries a reason");
      if (result.busyToday === undefined) need("busyToday", "failed carries busyToday");
    }
  })
  .meta({
    // `status` stays an open list, so a status other than these two imposes nothing.
    allOf: [
      requiredWhenStatus("done", ["legs", "attribution", "attributionUrl", "busyToday"]),
      requiredWhenStatus("failed", ["reason", "busyToday"]),
    ],
  });
export type FlightLookupResult = z.infer<typeof FlightLookupResult>;
