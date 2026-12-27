import {
  FlightLegSide,
  FlightLookupFailure,
  FlightLookupRequest,
  MAX_FLIGHT_LEGS,
} from "@whenture/contracts";
import type { ApiClient } from "../../api/client.ts";
import { type AirportTable, airportTyped, chosenAirport, zoneAccepted } from "./airports.ts";
import type { EndValues, PartValues } from "./booking-form.ts";
import { uuidv7 } from "./ids.ts";

/*
 * The flight form's lookup of a flight by its number and date (docs/adr/0007-flight-lookups.md):
 * what a tap sends, how the answer is polled, and what a leg fills in. No React here.
 */

/** The longest a lookup is waited for, from the tap. */
export const LOOKUP_LIMIT_MS = 30_000;

export type LookupReason = (typeof FlightLookupFailure.options)[number];

export const ASK_FIRST = "Enter the flight number and the departure date first.";
export const FAILED: Readonly<Record<LookupReason, string>> = {
  not_found: "No flight found for that number and date. Fill in the details by hand.",
  unavailable: "Flight data is not available right now. Fill in the details by hand.",
  limit_reached: "Flight lookups are paused for now. Fill in the details by hand.",
  bad_request: ASK_FIRST,
};
export const BUSY = "Many lookups today. They pause once the week's allowance is used.";
export const FILLED_ALL = "Filled from flight data. Check the times.";
export const FILLED_SOME = "Filled what the flight data has. Fill in the rest.";

/**
 * One end of a leg. Each field is null when the answer did not give it, or gave one that fails the
 * contract's check. The zone is kept as sent: the fill checks it in this browser.
 */
export interface LegSide {
  airport: string | null;
  airportName: string | null;
  date: string | null;
  time: string | null;
  tz: string | null;
  terminal: string | null;
}

export interface Leg {
  departure: LegSide;
  arrival: LegSide;
}

/** The line to show with the data, and the address it links to (null: plain text). */
export interface LookupSource {
  attribution: string;
  attributionUrl: string | null;
}

export type LookupOutcome =
  | ({ kind: "done"; legs: Leg[]; busyToday: boolean } & LookupSource)
  | { kind: "failed"; reason: LookupReason; busyToday: boolean };

/** The request a tap sends, or null when the number or the date is missing or refused. */
export function lookupRequest(number: string, date: string): FlightLookupRequest | null {
  const parsed = FlightLookupRequest.safeParse({ id: uuidv7(), flightNumber: number, date });
  return parsed.success ? parsed.data : null;
}

/** One end of a flight after a leg's side filled what it holds (scope rule 7). */
export function fillEnd(
  end: EndValues,
  side: LegSide,
  table: AirportTable | null,
  accepts: (zone: string) => boolean = zoneAccepted,
): EndValues {
  const next = { ...end };
  if (side.date !== null) next.date = side.date;
  if (side.time !== null) next.time = side.time;
  if (side.terminal !== null) next.terminal = side.terminal;
  if (side.airport === null) return next;
  const row = chosenAirport(table, side.airport);
  const tz =
    row !== null && accepts(row.zone)
      ? row.zone
      : side.tz !== null && accepts(side.tz)
        ? side.tz
        : end.tz;
  // A changed code moves the name as a typed one does; the same code leaves it. An empty one then
  // takes the leg's.
  const same = side.airport.trim().toUpperCase() === end.airport.trim().toUpperCase();
  const { name } = same ? end : airportTyped(end, table, side.airport, accepts);
  return {
    ...next,
    airport: side.airport,
    tz,
    name: name === "" && side.airportName !== null ? side.airportName : name,
  };
}

/** A flight after a leg filled both its ends. Its dates are as given: nothing follows them. */
export function fillPart(
  part: PartValues,
  leg: Leg,
  table: AirportTable | null,
  accepts: (zone: string) => boolean = zoneAccepted,
): PartValues {
  return {
    ...part,
    start: fillEnd(part.start, leg.departure, table, accepts),
    end: part.end === null ? null : fillEnd(part.end, leg.arrival, table, accepts),
  };
}

/**
 * The date and time fields a leg fills, as `BookingErrors` names them under `at` (the part's key):
 * a half-typed entry marked at Save is replaced there, so its message goes.
 */
export function filledTimes(at: string, leg: Leg): string[] {
  const sides = [
    ["start", leg.departure],
    ["end", leg.arrival],
  ] as const;
  return sides.flatMap(([name, side]) =>
    (["date", "time"] as const)
      .filter((field) => side[field] !== null)
      .map((field) => `${at}.${name}.${field}`),
  );
}

/** The ends a leg gives a terminal: their "More details" opens. */
export function sidesOpened(leg: Leg): { start: boolean; end: boolean } {
  return { start: leg.departure.terminal !== null, end: leg.arrival.terminal !== null };
}

/** Whether a leg held the airport, the date and the time of both ends. */
export function legComplete(leg: Leg): boolean {
  return [leg.departure, leg.arrival].every(
    (side) => side.airport !== null && side.date !== null && side.time !== null,
  );
}

/** What the part says after a fill from `leg`. */
export const filledText = (leg: Leg) => (legComplete(leg) ? FILLED_ALL : FILLED_SOME);

/** A leg as its row reads: `MNL 09:40 to HKG 11:55`. */
export function legText({ departure, arrival }: Leg): string {
  const side = (one: LegSide) => `${one.airport ?? "not given"} ${one.time ?? "not given"}`;
  return `${side(departure)} to ${side(arrival)}`;
}

/** The message for a failed lookup, and whether the allowance line shows under it. */
export function failedText(reason: LookupReason, busyToday: boolean) {
  return { message: FAILED[reason], busy: busyToday && reason !== "limit_reached" };
}

const field = <T>(check: { safeParse: (value: unknown) => { success: boolean } }, value: T) =>
  typeof value === "string" && check.safeParse(value).success ? value : null;

function sideOf(raw: unknown): LegSide {
  const side = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const shape = FlightLegSide.shape;
  return {
    airport: field(shape.airport, side.airport),
    airportName: field(shape.airportName, side.airportName),
    date: field(shape.date, side.date),
    time: field(shape.time, side.time),
    tz: typeof side.tz === "string" && side.tz !== "" ? side.tz : null,
    terminal: field(shape.terminal, side.terminal),
  };
}

/** An address to link to: an https one the URL parser takes, otherwise none. */
function linkOf(value: unknown): string | null {
  return typeof value === "string" && value.startsWith("https://") && URL.canParse(value)
    ? value
    : null;
}

/** A poll's answer: finished, or null while it is not (a status this app doesn't know included). */
export function readAnswer(body: unknown): LookupOutcome | null {
  const answer = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const busyToday = answer.busyToday === true;
  if (answer.status === "done") {
    const legs = Array.isArray(answer.legs) ? answer.legs.slice(0, MAX_FLIGHT_LEGS) : [];
    if (legs.length === 0) return { kind: "failed", reason: "not_found", busyToday };
    return {
      kind: "done",
      legs: legs.map((leg: unknown) => {
        const { departure, arrival } = (leg ?? {}) as Record<string, unknown>;
        return { departure: sideOf(departure), arrival: sideOf(arrival) };
      }),
      attribution: typeof answer.attribution === "string" ? answer.attribution : "",
      attributionUrl: linkOf(answer.attributionUrl),
      busyToday,
    };
  }
  if (answer.status === "failed") {
    const known = FlightLookupFailure.safeParse(answer.reason);
    return { kind: "failed", reason: known.success ? known.data : "unavailable", busyToday };
  }
  return null;
}

/** How long `Retry-After` asks to wait, in milliseconds; a second when it says nothing usable. */
export function retryAfterMs(header: string | null): number {
  const seconds = header === null ? Number.NaN : Number(header.trim());
  return Number.isInteger(seconds) && seconds >= 0 ? seconds * 1000 : 1000;
}

/** Waits `ms`, or rejects as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/** `promise`, or a rejection as soon as `signal` aborts. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

const UNAVAILABLE: LookupOutcome = { kind: "failed", reason: "unavailable", busyToday: false };

/**
 * Loads the client, sends one lookup and polls it until it is done or failed, waiting before each
 * poll as long as the answer's `Retry-After` says. After `LOOKUP_LIMIT_MS` from the call, the
 * client's loading and a request still in flight included, it sends nothing more and answers
 * `unavailable`; a client that fails to load answers `unavailable` too. The clock is read before
 * each send and before an answer is taken, so a late timer lets nothing through. Answers null once
 * `dropped` aborts: then nothing more is sent and nothing is answered.
 */
export async function runLookup(
  load: () => Promise<ApiClient>,
  request: FlightLookupRequest,
  dropped: AbortSignal,
): Promise<LookupOutcome | null> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), LOOKUP_LIMIT_MS);
  const signal = AbortSignal.any([dropped, limit.signal]);
  // A clock a correction of the device's time does not move.
  const deadline = performance.now() + LOOKUP_LIMIT_MS;
  const over = () => signal.aborted || performance.now() >= deadline;
  try {
    const client = await until(load(), signal);
    if (over()) return dropped.aborted ? null : UNAVAILABLE;
    const posted = await client.POST("/v1/flight-lookups", {
      params: { header: { "idempotency-key": uuidv7() } },
      body: request,
      signal,
    });
    if (over()) return dropped.aborted ? null : UNAVAILABLE;
    if (!posted.response.ok) return UNAVAILABLE;
    let wait = 0;
    for (;;) {
      if (wait > 0) await pause(wait, signal);
      if (over()) return dropped.aborted ? null : UNAVAILABLE;
      const { data, response } = await client.GET("/v1/flight-lookups/{lookupId}", {
        params: { path: { lookupId: request.id } },
        signal,
      });
      if (over()) return dropped.aborted ? null : UNAVAILABLE;
      if (!response.ok) return UNAVAILABLE;
      const outcome = readAnswer(data);
      if (outcome !== null) return outcome;
      wait = retryAfterMs(response.headers.get("Retry-After"));
    }
  } catch {
    return dropped.aborted ? null : UNAVAILABLE;
  } finally {
    clearTimeout(timer);
  }
}
