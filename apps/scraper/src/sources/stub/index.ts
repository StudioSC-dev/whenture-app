import { addDays, daysBetween } from "../../dates.ts";
import { PREFERRED_AIRLINE_CODES } from "../../watchlist/preferred-airlines.ts";
import type {
  Cabin,
  ExactDatesQuery,
  FlightItineraryObservation,
  FlightObservation,
  HotelObservation,
  HotelSearchQuery,
  MonthCalendarQuery,
  PriceSource,
  RawResponse,
  SourceResult,
} from "../types.ts";

export const STUB_PARSER_VERSION = "stub-1";

/** FNV-1a: a stable 32-bit hash, so the same query always gives the same prices. */
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const CABIN_FACTOR: Record<Cabin, number> = {
  economy: 1,
  premium_economy: 2,
  business: 4,
  first: 7,
};

/** PHP minor units, rounded to whole pesos. */
function price(seed: string, baseMinor: number, spreadMinor: number, cabin: Cabin): number {
  const raw = (baseMinor + (hash32(seed) % spreadMinor)) * CABIN_FACTOR[cabin];
  return Math.round(raw / 100) * 100;
}

function firstAirport(dest: string): string {
  return dest.split(",")[0] ?? dest;
}

function rawJson(url: string, doc: unknown, capturedAt: string): RawResponse {
  return {
    url,
    status: 200,
    contentType: "application/json",
    body: new TextEncoder().encode(JSON.stringify(doc)),
    capturedAt,
  };
}

/**
 * A fake source for tests and dry runs of `run` mode. It never touches the page it is given (the
 * runner passes one that throws if used), so no browser starts. Observations are deterministic for
 * a query; only `capturedAt` follows the clock. Raw responses use the reserved `.invalid` domain.
 */
export function createStubSource(opts: { now?: () => Date } = {}): PriceSource {
  const now = opts.now ?? (() => new Date());

  async function monthCalendar(
    _page: unknown,
    q: MonthCalendarQuery,
  ): Promise<SourceResult<FlightObservation>> {
    const dest = firstAirport(q.dest);
    const days = daysBetween(q.windowStart, q.windowEnd);
    const observations: FlightObservation[] = [];
    for (let i = 0; i <= days; i++) {
      const departDate = addDays(q.windowStart, i);
      const seed = `${q.origin}-${dest}-${q.cabin}-${q.filter}-${departDate}`;
      const h = hash32(seed);
      observations.push({
        origin: q.origin,
        dest,
        departDate,
        returnDate: q.nights === null ? null : addDays(departDate, q.nights),
        nights: q.nights,
        cabin: q.cabin,
        filter: q.filter,
        carriers:
          q.filter === "preferred"
            ? [PREFERRED_AIRLINE_CODES[h % PREFERRED_AIRLINE_CODES.length] ?? "PR"]
            : null,
        stops: h % 2,
        priceMinor: price(seed, 900_000, 1_200_000, q.cabin),
        currency: "PHP",
      });
    }
    const url = `https://stub.invalid/month-calendar?origin=${q.origin}&dest=${dest}&cabin=${q.cabin}&filter=${q.filter}&from=${q.windowStart}&to=${q.windowEnd}`;
    return {
      observations,
      raw: [rawJson(url, { observations }, now().toISOString())],
      parserVersion: STUB_PARSER_VERSION,
      blocked: false,
    };
  }

  async function exactDates(
    _page: unknown,
    q: ExactDatesQuery,
  ): Promise<SourceResult<FlightItineraryObservation>> {
    const dest = firstAirport(q.dest);
    const observations: FlightItineraryObservation[] = [0, 1, 2].map((i) => {
      const seed = `${q.origin}-${dest}-${q.cabin}-${q.departDate}-${q.returnDate}-${i}`;
      const carrier = PREFERRED_AIRLINE_CODES[i % PREFERRED_AIRLINE_CODES.length] ?? "PR";
      return {
        origin: q.origin,
        dest,
        departDate: q.departDate,
        returnDate: q.returnDate,
        cabin: q.cabin,
        carriers: [carrier],
        flightNumbers: [`${carrier}${100 + (hash32(seed) % 800)}`],
        priceMinor: price(seed, 1_500_000, 1_000_000, q.cabin),
        currency: "PHP",
        typicalLowMinor: price(`${seed}-low`, 1_200_000, 200_000, q.cabin),
        typicalHighMinor: price(`${seed}-high`, 2_200_000, 400_000, q.cabin),
        details: { stops: i, stub: true },
      };
    });
    const url = `https://stub.invalid/exact-dates?origin=${q.origin}&dest=${dest}&cabin=${q.cabin}&depart=${q.departDate}`;
    return {
      observations,
      raw: [rawJson(url, { observations }, now().toISOString())],
      parserVersion: STUB_PARSER_VERSION,
      blocked: false,
    };
  }

  async function hotelSearch(
    _page: unknown,
    q: HotelSearchQuery,
  ): Promise<SourceResult<HotelObservation>> {
    const observations: HotelObservation[] = Array.from({ length: q.limit }, (_, i) => {
      const seed = `${q.city}-${q.area}-${q.checkIn}-${q.nights}-${i}`;
      return {
        providerPropertyId: `stub-${hash32(`${q.city}-${q.area}-${i}`).toString(16)}`,
        stars: q.hotelClass,
        checkIn: q.checkIn,
        nights: q.nights,
        totalMinor: price(seed, 600_000, 900_000, "economy") * q.nights,
        currency: "PHP",
        taxesIncluded: i % 2 === 0,
        freeCancellation: i % 3 === 0,
      };
    });
    const url = `https://stub.invalid/hotels?checkin=${q.checkIn}&nights=${q.nights}`;
    return {
      observations,
      raw: [rawJson(url, { observations }, now().toISOString())],
      parserVersion: STUB_PARSER_VERSION,
      blocked: false,
    };
  }

  return {
    id: "stub",
    capabilities: { monthCalendar: true, exactDates: true, hotelSearch: true },
    needsPage: false,
    monthCalendar,
    exactDates,
    hotelSearch,
  };
}

export const stubSource: PriceSource = createStubSource();
