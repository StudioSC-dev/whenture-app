/**
 * One end of a flight as a schedule source gives it. Every field is null when the source did not
 * give it. `date` and `time` are the local wall date and time at that airport, never converted.
 */
export interface FlightSide {
  /** The 3-letter airport code, upper case. */
  readonly airport: string | null;
  readonly airportName: string | null;
  /** `YYYY-MM-DD`, local. */
  readonly date: string | null;
  /** `HH:MM`, local. */
  readonly time: string | null;
  /** The airport's IANA time zone as the source names it. */
  readonly tz: string | null;
  readonly terminal: string | null;
}

/** One flight from one airport to the next. */
export interface FlightLeg {
  readonly departure: FlightSide;
  readonly arrival: FlightSide;
}

export type FlightSchedulesErrorReason =
  | "not_found"
  | "unavailable"
  | "rate_limited"
  | "bad_request";

/** The only error a `FlightSchedules` implementation throws. No vendor error leaks through the port. */
export class FlightSchedulesError extends Error {
  readonly reason: FlightSchedulesErrorReason;

  constructor(reason: FlightSchedulesErrorReason, message?: string) {
    super(message ?? reason);
    this.name = "FlightSchedulesError";
    this.reason = reason;
  }
}

/**
 * A flight's schedule by its number and a local date. Every call is one call to the source; the
 * caller decides when a call may be made.
 *
 * The call takes an optional Web `AbortSignal`. Once it aborts, the call stops its I/O and rejects.
 */
export interface FlightSchedules {
  /** The line to show next to data from this source. */
  readonly attribution: string;
  /** The address the attribution line links to: an `https` address, or null for none. */
  readonly attributionUrl: string | null;
  /**
   * The legs the source has for `flightNumber` (as `ZZ428`) on the local date `date`
   * (`YYYY-MM-DD`), in the source's order. Choosing among them is the caller's work. Rejects with
   * `not_found` when the source has none.
   */
  legs(flightNumber: string, date: string, signal?: AbortSignal): Promise<FlightLeg[]>;
}
