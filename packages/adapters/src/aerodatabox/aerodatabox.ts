import {
  type FlightLeg,
  type FlightSchedules,
  FlightSchedulesError,
  type FlightSide,
} from "@whenture/ports";

/*
 * AeroDataBox, through its RapidAPI gateway: a flight's schedule by number and local date. One
 * GET per call, `/flights/number/{number}/{localDate}`, with the key and the host as headers and
 * none of the optional extras (aircraft image, location, flight plan). The answer is a list of
 * flights; each becomes a leg, in the answer's order. Choosing among them is the caller's work.
 *
 * No error carries the key, the URL or the answer: the port's typed error holds a reason and, at
 * most, an HTTP status.
 */

export const AERODATABOX_DEFAULTS = Object.freeze({
  baseUrl: "https://aerodatabox.p.rapidapi.com",
});

/** The line the free plan's terms ask to be shown with its data. */
export const AERODATABOX_ATTRIBUTION = "Flight data by AeroDataBox";

/** The site the attribution line links to, as the same terms ask where feasible. */
export const AERODATABOX_ATTRIBUTION_URL = "https://aerodatabox.com/";

export interface AeroDataBoxOptions {
  /** The RapidAPI key, from the deployment's secret store. */
  readonly key: string;
  /** Default `AERODATABOX_DEFAULTS.baseUrl`. Its host is sent as `X-RapidAPI-Host`. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
}

/** `2027-02-17 23:50+08:00`: the wall date and time as written, the offset ignored. */
const LOCAL_TIME =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** One side of a flight. Anything missing or not in the expected shape is null. */
function sideOf(raw: unknown): FlightSide {
  const side = record(raw);
  const airport = record(side?.airport);
  const iata = text(airport?.iata);
  const code = iata !== null && /^[A-Za-z]{3}$/.test(iata) ? iata.toUpperCase() : null;
  const local = LOCAL_TIME.exec(text(record(side?.scheduledTime)?.local) ?? "");
  return {
    airport: code,
    airportName: code === null ? null : text(airport?.name),
    date: local?.[1] ?? null,
    time: local?.[2] ?? null,
    tz: text(airport?.timeZone),
    terminal: text(side?.terminal),
  };
}

/** The flight schedules port over AeroDataBox. */
export class AeroDataBoxFlightSchedules implements FlightSchedules {
  readonly attribution = AERODATABOX_ATTRIBUTION;
  readonly attributionUrl = AERODATABOX_ATTRIBUTION_URL;
  readonly #key: string;
  readonly #baseUrl: string;
  readonly #host: string;
  readonly #fetch: typeof fetch;

  constructor(options: AeroDataBoxOptions) {
    this.#key = options.key;
    const base = new URL(options.baseUrl ?? AERODATABOX_DEFAULTS.baseUrl);
    this.#baseUrl = base.toString().replace(/\/+$/, "");
    this.#host = base.host;
    this.#fetch = options.fetch ?? fetch;
  }

  async legs(flightNumber: string, date: string, signal?: AbortSignal): Promise<FlightLeg[]> {
    const url = `${this.#baseUrl}/flights/number/${encodeURIComponent(flightNumber)}/${encodeURIComponent(date)}`;
    // The adapter's own abort, linked to the caller's: on every path that does not read the answer
    // to its end, it lets go of the connection itself.
    const own = new AbortController();
    const letGo = () => own.abort();
    if (signal?.aborted) letGo();
    signal?.addEventListener("abort", letGo, { once: true });
    try {
      return await this.#call(url, own, signal);
    } finally {
      signal?.removeEventListener("abort", letGo);
    }
  }

  async #call(url: string, own: AbortController, signal?: AbortSignal): Promise<FlightLeg[]> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        headers: {
          "X-RapidAPI-Key": this.#key,
          "X-RapidAPI-Host": this.#host,
          Accept: "application/json",
        },
        // One call is one GET, and the key never goes to another host: a redirect is a failure.
        redirect: "error",
        signal: own.signal,
      });
    } catch {
      // A refused connection, a refused redirect or a call cut off. The cause can name the URL,
      // so it is dropped.
      own.abort();
      throw new FlightSchedulesError("unavailable", "request failed");
    }
    if (!response.ok || response.status === 204) {
      // An answer that is not read is let go, so its connection is not held open.
      own.abort();
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 204 || response.status === 404) {
        throw new FlightSchedulesError("not_found");
      }
      if (response.status === 400) throw new FlightSchedulesError("bad_request");
      if (response.status === 429) throw new FlightSchedulesError("rate_limited");
      throw new FlightSchedulesError("unavailable", `HTTP ${response.status}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      own.abort();
      throw new FlightSchedulesError("unavailable", "unreadable answer");
    }
    if (signal?.aborted) throw new FlightSchedulesError("unavailable", "request aborted");
    if (!Array.isArray(body)) throw new FlightSchedulesError("unavailable", "unreadable answer");
    if (body.length === 0) throw new FlightSchedulesError("not_found");
    return body.map((flight) => {
      const raw = record(flight);
      return { departure: sideOf(raw?.departure), arrival: sideOf(raw?.arrival) };
    });
  }
}
