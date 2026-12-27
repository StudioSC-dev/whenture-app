/*
 * Time zones for the cities on a trip form. A zone fills itself in until the traveler picks one.
 * The phone's own zone is never used.
 */

/** Read once: the list has about 400 names. */
let known: readonly string[] | null = null;

/** The zones this browser knows, for example `Asia/Tokyo`. */
export function browserZones(): readonly string[] {
  known ??= Intl.supportedValuesOf("timeZone");
  return known;
}

/** For comparing names: no case, no accents, spaces for underscores. */
function plain(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replaceAll("_", " ")
    .trim()
    .toLowerCase();
}

/** The zone whose last part is the city's name, if there is one. */
export function zoneNamedAfter(city: string, zones: readonly string[]): string | null {
  const name = plain(city);
  if (name === "") return null;
  return zones.find((zone) => plain(zone.split("/").at(-1) ?? "") === name) ?? null;
}

/** The zone whose whole name was typed, in any case and with spaces or underscores. */
export function zoneNamed(typed: string, zones: readonly string[]): string | null {
  return zones.find((zone) => plain(zone) === plain(typed)) ?? null;
}

/** Whether a zone matches what was typed in the search field: `new york` finds `America/New_York`. */
export function zoneMatches(zone: string, typed: string): boolean {
  return plain(zone).includes(plain(typed));
}

/**
 * How a city's zone is chosen. `cleared` is a field the traveler has emptied to search again: it
 * must not fill itself while they type. It goes back to `auto` when they leave it empty.
 */
export type ZoneChoice = { kind: "auto" } | { kind: "picked"; zone: string } | { kind: "cleared" };

/** Each city's zone: the picked one, else one named after the city, else the city above's. */
export function cityZones(
  cities: readonly { name: string; zone: ZoneChoice }[],
  zones: readonly string[],
): (string | null)[] {
  const result: (string | null)[] = [];
  for (const { name, zone } of cities) {
    if (zone.kind === "picked") result.push(zone.zone);
    else if (zone.kind === "cleared") result.push(null);
    else result.push(zoneNamedAfter(name, zones) ?? result.at(-1) ?? null);
  }
  return result;
}

/**
 * The zone the API gives a stop on `date` (null: no day yet): the covering city's, else the first
 * city's. On a shared day the city that starts later covers it, then the later one in the list.
 * `cities` are in the API's order. Null for a trip with no cities.
 */
export function dayZone<City extends { tz: string; startDate: string; endDate: string }>(
  cities: readonly City[],
  date: string | null,
): string | null {
  let covering: City | undefined;
  for (const city of cities) {
    if (date === null || date < city.startDate || date > city.endDate) continue;
    if (covering === undefined || city.startDate >= covering.startDate) covering = city;
  }
  return (covering ?? cities[0])?.tz ?? null;
}

/**
 * The new zone for a stop whose day goes from the zone `before` to `after`, or null when it keeps its
 * own. Only a stop that has the old day's zone, and no place or booking to say otherwise, changes.
 * Its clock time never does.
 */
export function followedZone(
  stop: { tz: string; place: unknown; bookingId: string | null },
  before: string | null,
  after: string | null,
): string | null {
  const follows = stop.place === null && stop.bookingId === null && stop.tz === before;
  return follows && after !== null && after !== before ? after : null;
}
