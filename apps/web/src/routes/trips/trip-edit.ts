import type { Itinerary, TripChange } from "../../api/trips.ts";
import { type Stop, stopsOn } from "./days.ts";
import { dateRange, nightsBetween, nightsLabel } from "./labels.ts";
import {
  type CityValues,
  MAX_TRIP_DAYS,
  type TripErrors,
  type TripValues,
  tripDates,
  tripSummary,
} from "./trip-form.ts";
import { dayZone, followedZone } from "./zones.ts";

/*
 * Editing a trip's title and cities: what the form opens with, and the one batch that saves it. A
 * city on the form whose key is a saved city's id is that city; any other is new.
 */

/** The most changes one request can carry. The API has the same limit. */
const MAX_CHANGES = 100;

type City = Itinerary["cities"][number];
type Dates = { startDate: string; endDate: string };

function cityValues({ id, name, tz, startDate, endDate }: City): CityValues {
  return { key: id, name, zone: { kind: "picked", zone: tz }, savedZone: tz, startDate, endDate };
}

/** The form for a trip as it is saved now. */
export function tripValues(plan: Itinerary): TripValues {
  return { title: plan.trip.title, cities: plan.cities.map(cityValues) };
}

/**
 * The form after the plan was read again, from the form's values for the plan `before` and `after`:
 * what was typed stays, and everything else follows the new plan. A city removed elsewhere goes, unless it was typed in: then saving adds it again.
 */
export function followPlan(values: TripValues, before: TripValues, after: TripValues): TripValues {
  const was = new Map(before.cities.map((city) => [city.key, city]));
  const typed = new Map(values.cities.map((city) => [city.key, city]));
  const same = (one: unknown, two: unknown) => JSON.stringify(one) === JSON.stringify(two);
  const latest = after.cities;

  const saved = latest.flatMap((now) => {
    const [mine, old] = [typed.get(now.key), was.get(now.key)];
    if (mine === undefined) return old === undefined ? [now] : [];
    if (old === undefined) return [mine];
    return [
      {
        ...now,
        ...(mine.name === old.name ? {} : { name: mine.name }),
        ...(same(mine.zone, old.zone) ? {} : { zone: mine.zone }),
        ...(mine.startDate === old.startDate ? {} : { startDate: mine.startDate }),
        ...(mine.endDate === old.endDate ? {} : { endDate: mine.endDate }),
      },
    ];
  });
  const others = values.cities.filter(
    (city) => !latest.some(({ key }) => key === city.key) && !same(city, was.get(city.key)),
  );
  const cities = [...saved, ...others];
  const next = {
    title: values.title === before.title ? after.title : values.title,
    // Everything the traveler kept was removed elsewhere, but a trip keeps at least one city.
    cities: cities.length === 0 ? latest : cities,
  };
  return same(next, values) ? values : next;
}

/** Whether a city is added, removed or redated. Only then are the trip's dates worked out again. */
function redated(plan: Itinerary, { cities }: TripValues): boolean {
  return (
    cities.length !== plan.cities.length ||
    cities.some(({ key, startDate, endDate }) => {
      const saved = plan.cities.find(({ id }) => id === key);
      return saved?.startDate !== startDate || saved.endDate !== endDate;
    })
  );
}

/** The dates the trip has now, or null. */
function savedDates({ trip: { startDate, endDate } }: Itinerary): Dates | null {
  return startDate === null || endDate === null ? null : { startDate, endDate };
}

/** The dates the trip will have, as the create form says them, or null for none. */
export function editSummary(plan: Itinerary, values: TripValues): string | null {
  if (redated(plan, values)) return tripSummary(values.cities);
  const dates = savedDates(plan);
  if (dates === null) return null;
  const { startDate, endDate } = dates;
  return `${dateRange(startDate, endDate)}, ${nightsLabel(nightsBetween(startDate, endDate))}`;
}

/** The dates that cover the trip's old and new dates, which the cities are changed inside. */
function widened(old: Dates | null, next: Dates): Dates {
  if (old === null) return next;
  // ISO dates sort as text.
  const [startDate = next.startDate] = [old.startDate, next.startDate].sort();
  const [, endDate = next.endDate] = [old.endDate, next.endDate].sort();
  return { startDate, endDate };
}

export interface TripEdit {
  /** Empty when nothing changed. */
  changes: TripChange[];
  /** The stops on days that go, in itinerary order. They move to "No day yet". */
  displaced: Stop[];
}

/**
 * The one batch that saves the form: the title, and dates wide enough for old and new; the cities;
 * the stops; then the dates narrowed. The API checks each change against the ones before it, so a
 * city never falls outside the trip on the way, and no stop is left on a day that goes.
 * `zones` are the form's cities' zones. Call it for a form with no mistakes.
 */
export function tripEdit(
  plan: Itinerary,
  values: TripValues,
  zones: readonly (string | null)[],
  newId: () => string,
): TripEdit {
  const old = savedDates(plan);
  const next = redated(plan, values) ? tripDates(values.cities) : null;
  const wide = next === null ? null : widened(old, next);

  const cities: TripChange[] = [];
  const after: City[] = [];
  for (const city of plan.cities) {
    const at = values.cities.findIndex(({ key }) => key === city.id);
    const typed = values.cities[at];
    if (typed === undefined) {
      cities.push({ type: "city.remove", cityId: city.id });
      continue;
    }
    const { startDate, endDate } = typed;
    const now = { name: typed.name.trim(), tz: zones[at] ?? city.tz, startDate, endDate };
    const changed = {
      ...(now.name === city.name ? {} : { name: now.name }),
      ...(now.tz === city.tz ? {} : { tz: now.tz }),
      ...(startDate === city.startDate ? {} : { startDate }),
      ...(endDate === city.endDate ? {} : { endDate }),
    };
    if (Object.keys(changed).length > 0) {
      cities.push({ type: "city.update", cityId: city.id, ...changed });
    }
    after.push({ id: city.id, ...now });
  }
  values.cities.forEach(({ key, name, startDate, endDate }, index) => {
    if (plan.cities.some(({ id }) => id === key)) return;
    const added = { id: newId(), name: name.trim(), tz: zones[index] ?? "", startDate, endDate };
    cities.push({ type: "city.add", ...added });
    after.push(added);
  });

  const goes = (date: string | null) =>
    next !== null && date !== null && (date < next.startDate || date > next.endDate);
  const displaced = plan.days.flatMap(({ date }) => (goes(date) ? stopsOn(plan, date) : []));
  const stops: TripChange[] = [];
  let last = stopsOn(plan, null).at(-1)?.id ?? null;
  const follow = (stop: Stop, date: string | null) => {
    const tz = followedZone(stop, dayZone(plan.cities, stop.date), dayZone(after, date));
    if (tz !== null) stops.push({ type: "stop.update", stopId: stop.id, tz });
  };
  for (const stop of displaced) {
    stops.push({ type: "stop.move", stopId: stop.id, date: null, afterStopId: last });
    last = stop.id;
    follow(stop, null);
  }
  for (const stop of plan.stops) if (!goes(stop.date)) follow(stop, stop.date);

  const title = values.title.trim();
  const different = (one: Dates | null, two: Dates) =>
    one?.startDate !== two.startDate || one.endDate !== two.endDate;
  const first = {
    ...(title === plan.trip.title ? {} : { title }),
    ...(wide !== null && different(old, wide) ? wide : {}),
  };
  const changes: TripChange[] = [
    ...(Object.keys(first).length === 0 ? [] : [{ type: "trip.update" as const, ...first }]),
    ...cities,
    ...stops,
    ...(next !== null && different(wide, next) ? [{ type: "trip.update" as const, ...next }] : []),
  ];
  return { changes, displaced };
}

/** Why the API would refuse this batch whatever the plan is, or null. */
export function editErrors(
  plan: Itinerary,
  values: TripValues,
  changes: readonly TripChange[],
): TripErrors | null {
  const old = savedDates(plan);
  const next = redated(plan, values) ? tripDates(values.cities) : null;
  if (next !== null) {
    const { startDate, endDate } = widened(old, next);
    const days = nightsBetween(startDate, endDate) + 1;
    if (days > MAX_TRIP_DAYS) {
      return {
        cities: {},
        length: `The old and new dates together cover ${days} days. One save can cover up to ${MAX_TRIP_DAYS}, so move the trip in smaller steps.`,
      };
    }
  }
  return changes.length > MAX_CHANGES
    ? {
        cities: {},
        tooMany: `This needs ${changes.length} changes, and one save can hold ${MAX_CHANGES}. Save some of your edits first.`,
      }
    : null;
}
