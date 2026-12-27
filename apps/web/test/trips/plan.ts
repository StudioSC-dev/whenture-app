import type { BookingList, Itinerary } from "../../src/api/trips.ts";

/*
 * The example trip as the API would return it, for unit tests: Tokyo Oct 4 to 8 2027, then Bangkok
 * (two hours behind) Oct 8 to 12.
 */

export const TOKYO = {
  id: "0199c5a2-7b1e-7c3a-9d4f-000000000001",
  name: "Tokyo",
  tz: "Asia/Tokyo",
  startDate: "2027-10-04",
  endDate: "2027-10-08",
};
export const BANGKOK = {
  id: "0199c5a2-7b1e-7c3a-9d4f-000000000002",
  name: "Bangkok",
  tz: "Asia/Bangkok",
  startDate: "2027-10-08",
  endDate: "2027-10-12",
};

export function stop(
  id: string,
  over: Partial<Itinerary["stops"][number]> = {},
): Itinerary["stops"][number] {
  return {
    id,
    date: "2027-10-05",
    sortKey: "i",
    title: id,
    kind: "food",
    durationMin: 60,
    fixedStartLocal: null,
    tz: "Asia/Tokyo",
    note: null,
    bookingId: null,
    version: 1,
    place: null,
    costInput: null,
    details: null,
    ...over,
  };
}

export function plan(over: Partial<Itinerary> = {}): Itinerary {
  const days = ["04", "05", "06", "07", "08", "09", "10", "11", "12"].map((day) => ({
    date: `2027-10-${day}`,
    cityId: day < "08" ? TOKYO.id : BANGKOK.id,
    theme: null,
    notes: null,
    startLocal: null,
    paceOverride: null,
  }));
  return {
    trip: {
      id: "0199c5a2-7b1e-7c3a-9d4f-000000000000",
      title: "Autumn test trip",
      status: "planning",
      startDate: "2027-10-04",
      endDate: "2027-10-12",
      homeCurrency: "PHP",
      paceOverride: null,
      role: "admin",
      version: 1,
    },
    cities: [TOKYO, BANGKOK],
    days,
    stops: [],
    legs: [],
    ...over,
  };
}

type Booking = BookingList["bookings"][number];
type End = Booking["parts"][number]["start"];

/** One printed end: `at("2027-10-04 23:50", "Asia/Manila")`, or only a date. */
export function at(when: string, tz: string, over: Partial<End> = {}): End {
  const [date = "", time = null] = when.split(" ");
  return { date, time, tz, name: null, airport: null, terminal: null, address: null, ...over };
}

/** A pending booking as the API would return it. */
export function booking(
  id: string,
  bookingType: string,
  parts: [start: End, end?: End][],
  over: Partial<Booking> = {},
): Booking {
  return {
    id,
    bookingType,
    status: "pending_confirm",
    title: id,
    provider: null,
    confirmationCode: null,
    note: null,
    parts: parts.map(([start, end = null]) => ({ number: null, start, end })),
    paid: false,
    price: null,
    stopIds: [],
    files: [],
    ...over,
  };
}
