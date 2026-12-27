import { CreateTripRequest, IsoDate } from "@whenture/contracts";
import type { NewTrip } from "../../api/trips.ts";
import { dateRange, nightsBetween, nightsLabel } from "./labels.ts";
import type { ZoneChoice } from "./zones.ts";

/** The most days a trip can have, counting both ends. The API has the same limit. */
export const MAX_TRIP_DAYS = 180;
/** The most cities one new trip can have. */
export const MAX_CITIES = 20;

/** One city on the form, as typed. Dates are `YYYY-MM-DD` or empty. */
export interface CityValues {
  /** Tells the blocks on the form apart. Never sent. */
  key: string;
  name: string;
  zone: ZoneChoice;
  /** The zone of a city that is already saved. An emptied zone field goes back to it. */
  savedZone?: string;
  startDate: string;
  endDate: string;
}

export interface TripValues {
  title: string;
  cities: CityValues[];
}

export interface CityErrors {
  name?: string;
  zone?: string;
  startDate?: string;
  endDate?: string;
}

export interface TripErrors {
  title?: string;
  cities: Record<string, CityErrors>;
  /** The trip is too long. Shown by the date summary. */
  length?: string;
  /** One save can't hold all the changes. No single field is to blame. */
  tooMany?: string;
}

/** A new city block. It starts on the previous city's last day: the shared travel day. */
export function newCity(key: string, previous?: CityValues): CityValues {
  return { key, name: "", zone: { kind: "auto" }, startDate: previous?.endDate ?? "", endDate: "" };
}

/**
 * The cities after `change` to the city `key`. When its last day changes to another date, the next
 * city's first day becomes that date too, if it was empty or the same as the old last day. Nothing
 * else moves. It looks only at the values, so a first day typed by hand or restored follows as well.
 */
export function changeCity(
  cities: readonly CityValues[],
  key: string,
  change: Partial<CityValues>,
): CityValues[] {
  const index = cities.findIndex((city) => city.key === key);
  const changed = cities.map((city, at) => (at === index ? { ...city, ...change } : city));
  const before = cities[index];
  const next = changed[index + 1];
  const endDate = change.endDate;
  if (
    before !== undefined &&
    next !== undefined &&
    endDate !== undefined &&
    endDate !== before.endDate &&
    IsoDate.safeParse(endDate).success &&
    (next.startDate === "" || next.startDate === before.endDate)
  ) {
    changed[index + 1] = { ...next, startDate: endDate };
  }
  return changed;
}

/** The cities without the city `key`. The others keep every date. */
export function withoutCity(cities: readonly CityValues[], key: string): CityValues[] {
  return cities.filter((city) => city.key !== key);
}

/** The trip's dates: the earliest first day to the latest last day of the cities that have both. */
export function tripDates(
  cities: readonly CityValues[],
): { startDate: string; endDate: string } | null {
  const dated = cities.filter(
    ({ startDate, endDate }) =>
      IsoDate.safeParse(startDate).success &&
      IsoDate.safeParse(endDate).success &&
      startDate <= endDate,
  );
  if (dated.length === 0) return null;
  // ISO dates sort as text.
  const starts = dated.map((city) => city.startDate).sort();
  const ends = dated.map((city) => city.endDate).sort();
  return { startDate: starts[0] ?? "", endDate: ends.at(-1) ?? "" };
}

/** `Oct 4 to 12, 8 nights`, or null until a city has both days. */
export function tripSummary(cities: readonly CityValues[]): string | null {
  const dates = tripDates(cities);
  if (dates === null) return null;
  const { startDate, endDate } = dates;
  return `${dateRange(startDate, endDate)}, ${nightsLabel(nightsBetween(startDate, endDate))}`;
}

/** The message for a trip over the limit, or undefined. */
export function tooLong(cities: readonly CityValues[]): string | undefined {
  const dates = tripDates(cities);
  if (dates === null) return undefined;
  const days = nightsBetween(dates.startDate, dates.endDate) + 1;
  return days > MAX_TRIP_DAYS
    ? `A trip can have up to ${MAX_TRIP_DAYS} days. This one has ${days}.`
    : undefined;
}

function nameError(name: string, empty: string, long: string): string | undefined {
  if (CreateTripRequest.shape.title.safeParse(name).success) return undefined;
  return name.trim() === "" ? empty : long;
}

function cityErrors(city: CityValues, zone: string | null): CityErrors {
  const errors: CityErrors = {};
  const name = nameError(city.name, "Enter a city", "Keep the city to 200 characters");
  if (name !== undefined) errors.name = name;
  if (zone === null) errors.zone = "Choose a time zone";
  if (!IsoDate.safeParse(city.startDate).success) errors.startDate = "Choose the first day";
  if (!IsoDate.safeParse(city.endDate).success) errors.endDate = "Choose the last day";
  else if (errors.startDate === undefined && city.endDate < city.startDate) {
    errors.endDate = "The last day is before the first day";
  }
  return errors;
}

/** What has to be fixed before the trip can be saved, or null. `zones` are the cities' zones. */
export function tripErrors(
  values: TripValues,
  zones: readonly (string | null)[],
): TripErrors | null {
  const errors: TripErrors = { cities: {} };
  const title = nameError(values.title, "Enter a title", "Keep the title to 200 characters");
  if (title !== undefined) errors.title = title;
  values.cities.forEach((city, index) => {
    const found = cityErrors(city, zones[index] ?? null);
    if (Object.keys(found).length > 0) errors.cities[city.key] = found;
  });
  const length = tooLong(values.cities);
  if (length !== undefined) errors.length = length;
  return title === undefined && length === undefined && Object.keys(errors.cities).length === 0
    ? null
    : errors;
}

/** The request for a form `tripErrors` found nothing wrong with. `newId` makes a new id each time. */
export function createTripBody(
  values: TripValues,
  zones: readonly (string | null)[],
  newId: () => string,
): NewTrip {
  return {
    id: newId(),
    title: values.title.trim(),
    ...tripDates(values.cities),
    cities: values.cities.map(({ name, startDate, endDate }, index) => ({
      id: newId(),
      name: name.trim(),
      tz: zones[index] ?? "",
      startDate,
      endDate,
    })),
  };
}
