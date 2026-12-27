import {
  type FlightLeg,
  type FlightSchedules,
  FlightSchedulesError,
  type FlightSchedulesErrorReason,
  type FlightSide,
} from "../flights.ts";

/** The line the fake's data carries. */
export const FAKE_FLIGHTS_ATTRIBUTION = "Flight data by a test source";
/** The address the fake's attribution line links to. */
export const FAKE_FLIGHTS_ATTRIBUTION_URL = "https://flights.example/";

const MNL = { airport: "MNL", airportName: "Manila Ninoy Aquino", tz: "Asia/Manila" } as const;
const HND = { airport: "HND", airportName: "Tokyo Haneda", tz: "Asia/Tokyo" } as const;
const HKG = {
  airport: "HKG",
  airportName: "Hong Kong Chek Lap Kok",
  tz: "Asia/Hong_Kong",
} as const;
const NRT = { airport: "NRT", airportName: "Tokyo Narita", tz: "Asia/Tokyo" } as const;

const NOTHING: FlightSide = {
  airport: null,
  airportName: null,
  date: null,
  time: null,
  tz: null,
  terminal: null,
};

/** The day after `date` (`YYYY-MM-DD`). */
function dayAfter(date: string): string {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/** The made-up flights, for a lookup on `date`. */
function flightsOn(date: string): Readonly<Record<string, FlightLeg[]>> {
  return {
    ZZ428: [
      {
        departure: { ...MNL, date, time: "23:50", terminal: "3" },
        arrival: { ...HND, date: dayAfter(date), time: "05:10", terminal: "2" },
      },
    ],
    ZZ500: [
      {
        departure: { ...MNL, date, time: "09:40", terminal: "3" },
        arrival: { ...HKG, date, time: "11:55", terminal: "1" },
      },
      {
        departure: { ...HKG, date, time: "14:10", terminal: "1" },
        arrival: { ...NRT, date, time: "19:30", terminal: "2" },
      },
    ],
    ZZ900: [{ departure: NOTHING, arrival: { ...HKG, date, time: "13:15", terminal: "1" } }],
  };
}

/**
 * Made-up flight schedules for tests and dev. For a lookup on date D: `ZZ428` is one leg from
 * Manila at 23:50 to Haneda at 05:10 the day after; `ZZ500` is two legs on D, Manila to Hong Kong
 * to Narita; `ZZ900` is one leg with the arrival side only. Every other number is `not_found`.
 * `failWith` makes every later call throw the given typed error until it is called with `null`.
 */
export class FakeFlightSchedules implements FlightSchedules {
  readonly attribution = FAKE_FLIGHTS_ATTRIBUTION;
  readonly attributionUrl = FAKE_FLIGHTS_ATTRIBUTION_URL;
  #failure: FlightSchedulesErrorReason | null = null;

  failWith(reason: FlightSchedulesErrorReason | null): void {
    this.#failure = reason;
  }

  async legs(flightNumber: string, date: string): Promise<FlightLeg[]> {
    if (this.#failure) throw new FlightSchedulesError(this.#failure);
    const found = flightsOn(date)[flightNumber];
    if (found === undefined) throw new FlightSchedulesError("not_found");
    return found;
  }
}
