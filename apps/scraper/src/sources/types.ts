import type { Page } from "playwright";

export type SourceId = "google_flights" | "booking" | "agoda" | "stub";

/** Same values as the `prices.cabin` and `prices.fare_filter` enums in packages/db. */
export type Cabin = "economy" | "premium_economy" | "business" | "first";
export type FareFilter = "cheapest" | "preferred";

/** Dates are local calendar dates, `yyyy-mm-dd`. Airports are IATA codes. */
export type MonthCalendarQuery = {
  origin: string;
  dest: string;
  cabin: Cabin;
  filter: FareFilter;
  /** Trip length sampled; null for one way. */
  nights: number | null;
  /** First and last departure date the window covers (the scheduler uses 2-month windows). */
  windowStart: string;
  windowEnd: string;
};

export type ExactDatesQuery = {
  origin: string;
  dest: string;
  departDate: string;
  returnDate: string | null;
  cabin: Cabin;
  filter: FareFilter;
};

/** A hotel search records this many properties, in the source's default "recommended" order. */
export const HOTEL_RESULTS_LIMIT = 5;

export type HotelSearchQuery = {
  city: string;
  area: string;
  checkIn: string;
  nights: number;
  hotelClass: number;
  /** How many of the recommended properties to record (the first `limit`). */
  limit: number;
  pinnedProviderIds: string[];
};

export type RawResponse = {
  url: string;
  status: number;
  contentType: string;
  body: Uint8Array;
  capturedAt: string;
};

/**
 * One price per departure date from a date grid or price graph. Maps to `flight_price_obs`;
 * the runner adds route, source, run and observed time.
 */
export type FlightObservation = {
  origin: string;
  dest: string;
  departDate: string;
  returnDate: string | null;
  nights: number | null;
  cabin: Cabin;
  filter: FareFilter;
  carriers: string[] | null;
  stops: number | null;
  priceMinor: number;
  currency: string;
};

/** One itinerary from an exact-dates search. Maps to `flight_itinerary_obs`. */
export type FlightItineraryObservation = {
  origin: string;
  dest: string;
  departDate: string;
  returnDate: string | null;
  cabin: Cabin;
  carriers: string[];
  flightNumbers: string[] | null;
  priceMinor: number;
  currency: string;
  /** Google's "typical price" range, when shown. */
  typicalLowMinor: number | null;
  typicalHighMinor: number | null;
  /** Stops, times and anything else kept as-is in the `details` column. */
  details: Record<string, unknown> | null;
};

/** One property from a hotel search. Maps to `hotel_price_obs`; the runner adds the area. */
export type HotelObservation = {
  providerPropertyId: string;
  stars: number | null;
  checkIn: string;
  nights: number;
  totalMinor: number;
  currency: string;
  taxesIncluded: boolean | null;
  freeCancellation: boolean | null;
};

export type SourceResult<T> = {
  observations: T[];
  raw: RawResponse[];
  parserVersion: string;
  blocked: boolean;
};

export interface PriceSource {
  readonly id: SourceId;
  readonly capabilities: { monthCalendar: boolean; exactDates: boolean; hotelSearch: boolean };
  /** False only for sources that never open a page (the stub); the runner then launches no browser. */
  readonly needsPage: boolean;
  /**
   * True for a real site that blocks a steady rhythm (Google Flights). Its page loads are capped
   * per Manila day (SCRAPER_DAILY_JOB_CAP) and at least `PACED_GAP_MS` apart, across all job
   * kinds, and its month calendars are queued by rotation (jobs/rotation.ts) instead of all at
   * once. Absent: not paced.
   */
  readonly paced?: boolean;
  /**
   * Why this source cannot run a month-calendar query yet (a cabin or filter it has no proven way
   * to ask for), or null when it can. The scheduler queues no job this returns a reason for.
   * Absent: every query is supported.
   */
  monthCalendarUnsupported?(q: MonthCalendarQuery): string | null;
  monthCalendar?(page: Page, q: MonthCalendarQuery): Promise<SourceResult<FlightObservation>>;
  exactDates?(page: Page, q: ExactDatesQuery): Promise<SourceResult<FlightItineraryObservation>>;
  hotelSearch?(page: Page, q: HotelSearchQuery): Promise<SourceResult<HotelObservation>>;
}

/** What capture mode searches for: one route and dates, as given on the command line. */
export type CaptureQuery = {
  from: string;
  to: string;
  depart: string;
  return: string | null;
  /** Words appended to the plain-language search (exploring, e.g. `business class`). */
  qExtra?: string;
};

export type CaptureStepResult = {
  name: string;
  ok: boolean;
  /** Responses recorded while this step ran (shows whether a view made its own requests). */
  newResponses: number;
  note?: string;
};

/** Helpers capture mode hands to a source's page steps. */
export type CaptureContext = {
  log: (line: string) => void;
  /** Runs one named step, records how many responses it produced, and never throws. */
  step: (name: string, fn: () => Promise<string | undefined>) => Promise<boolean>;
  /** Marks the capture as blocked (consent wall, block page or CAPTCHA). Later steps are skipped. */
  markBlocked: (reason: string) => void;
};

/** Capture mode for one source: opens a search like a person and walks its views. */
export type CaptureTarget = {
  readonly source: SourceId;
  /** The page the search starts from (also saved in index.json). */
  startUrl(q: CaptureQuery): string;
  run(page: Page, q: CaptureQuery, ctx: CaptureContext): Promise<void>;
};
