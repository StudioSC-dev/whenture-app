import { TripChangesRequest } from "@whenture/contracts";
import { describe, expect, test } from "vitest";
import type { Itinerary, TripChange } from "../../src/api/trips.ts";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import {
  editErrors,
  editSummary,
  followPlan,
  tripEdit,
  tripValues,
} from "../../src/routes/trips/trip-edit.ts";
import type { CityValues, TripValues } from "../../src/routes/trips/trip-form.ts";
import { cityZones } from "../../src/routes/trips/zones.ts";
import { BANGKOK, plan, stop, TOKYO } from "./plan.ts";

const NEW_ID = uuidv7();
const STOP_IDS = ["a", "b", "c", "d"].map(() => uuidv7());
const [A = "", B = "", C = "", D = ""] = STOP_IDS;

function edit(trip: Itinerary, change: (values: TripValues) => void) {
  const values = tripValues(trip);
  change(values);
  const zones = cityZones(values.cities, ["Asia/Bangkok", "Asia/Tokyo"]);
  return { values, ...tripEdit(trip, values, zones, () => NEW_ID) };
}

/** Moves the dates of the city at `index`. */
const redate = (values: TripValues, index: number, over: Partial<CityValues>) =>
  Object.assign(values.cities[index] ?? {}, over);

const added = (over: Partial<CityValues>): CityValues => ({
  key: "new",
  name: "Kyoto",
  zone: { kind: "auto" },
  startDate: "",
  endDate: "",
  ...over,
});

/**
 * The API's date rules, applied one change at a time: a city and a scheduled stop are always inside
 * the trip, and no trip is over 180 days. Throws where the API would answer 409.
 */
function replay(trip: Itinerary, changes: readonly TripChange[]) {
  TripChangesRequest.parse({ changes });
  let { startDate: start, endDate: end } = trip.trip;
  const cities = new Map(trip.cities.map((city) => [city.id, { ...city }]));
  const dates = new Map(trip.stops.map(({ id, date }) => [id, date]));
  const inside = (date: string) => start !== null && end !== null && start <= date && date <= end;
  for (const change of changes) {
    if (change.type === "trip.update") {
      start = change.startDate ?? start;
      end = change.endDate ?? end;
    } else if (change.type === "city.add") cities.set(change.id, change);
    else if (change.type === "city.remove") cities.delete(change.cityId);
    else if (change.type === "city.update") {
      Object.assign(cities.get(change.cityId) ?? {}, change);
    } else if (change.type === "stop.move") {
      if (change.afterStopId !== null && dates.get(change.afterStopId) !== change.date) {
        throw new Error("placed after a stop on another day");
      }
      dates.set(change.stopId, change.date);
    }
    for (const city of cities.values()) {
      if (!inside(city.startDate) || !inside(city.endDate)) throw new Error(`${city.name} outside`);
    }
    for (const date of dates.values()) {
      if (date !== null && !inside(date)) throw new Error("a stop outside");
    }
  }
  return { start, end, cities: [...cities.values()].map(({ name }) => name) };
}

describe("one batch, in an order the API accepts", () => {
  test("nothing changed sends nothing", () => {
    expect(edit(plan(), () => {}).changes).toEqual([]);
    expect(edit(plan(), (values) => (values.title += "  ")).changes).toEqual([]);
  });

  test("a title, a city's name or its zone sends no trip dates", () => {
    expect(edit(plan(), (values) => (values.title = " Cherry trees ")).changes).toEqual([
      { type: "trip.update", title: "Cherry trees" },
    ]);
    expect(edit(plan(), (values) => redate(values, 0, { name: "Kyoto" })).changes).toEqual([
      { type: "city.update", cityId: TOKYO.id, name: "Kyoto" },
    ]);
    const zone = { kind: "picked", zone: "Asia/Seoul" } as const;
    expect(edit(plan(), (values) => redate(values, 0, { zone })).changes).toEqual([
      { type: "city.update", cityId: TOKYO.id, tz: "Asia/Seoul" },
    ]);
  });

  test("longer: the dates come first", () => {
    const { changes } = edit(plan(), (values) => redate(values, 1, { endDate: "2027-10-14" }));
    expect(changes).toEqual([
      { type: "trip.update", startDate: "2027-10-04", endDate: "2027-10-14" },
      { type: "city.update", cityId: BANGKOK.id, endDate: "2027-10-14" },
    ]);
    replay(plan(), changes);
  });

  test("shorter: the dates come last, after the stops they would leave outside", () => {
    const trip = plan({
      stops: [
        stop(A, { date: "2027-10-11", tz: "Asia/Bangkok" }),
        stop(B, { date: "2027-10-12", tz: "Asia/Bangkok", fixedStartLocal: "19:30" }),
        stop(C, { date: null }),
        stop(D, { date: null }),
      ],
    });
    const { changes, displaced } = edit(trip, (values) =>
      redate(values, 1, { endDate: "2027-10-10" }),
    );
    expect(changes).toEqual([
      { type: "city.update", cityId: BANGKOK.id, endDate: "2027-10-10" },
      { type: "stop.move", stopId: A, date: null, afterStopId: D },
      { type: "stop.update", stopId: A, tz: "Asia/Tokyo" },
      { type: "stop.move", stopId: B, date: null, afterStopId: A },
      { type: "stop.update", stopId: B, tz: "Asia/Tokyo" },
      { type: "trip.update", startDate: "2027-10-04", endDate: "2027-10-10" },
    ]);
    expect(displaced.map(({ id }) => id)).toEqual([A, B]);
    replay(trip, changes);
  });

  test("later, and earlier: wide enough for both first, narrowed last", () => {
    const shift = (first: string, shared: string, last: string) => (values: TripValues) => {
      redate(values, 0, { startDate: first, endDate: shared });
      redate(values, 1, { startDate: shared, endDate: last });
    };
    const later = edit(plan(), shift("2027-10-15", "2027-10-19", "2027-10-23")).changes;
    expect(later).toEqual([
      { type: "trip.update", startDate: "2027-10-04", endDate: "2027-10-23" },
      {
        type: "city.update",
        cityId: TOKYO.id,
        startDate: "2027-10-15",
        endDate: "2027-10-19",
      },
      {
        type: "city.update",
        cityId: BANGKOK.id,
        startDate: "2027-10-19",
        endDate: "2027-10-23",
      },
      { type: "trip.update", startDate: "2027-10-15", endDate: "2027-10-23" },
    ]);
    expect(replay(plan(), later)).toMatchObject({ start: "2027-10-15", end: "2027-10-23" });

    const earlier = edit(plan(), shift("2027-09-01", "2027-09-05", "2027-09-09")).changes;
    expect(earlier[0]).toMatchObject({ startDate: "2027-09-01", endDate: "2027-10-12" });
    expect(replay(plan(), earlier)).toMatchObject({ start: "2027-09-01", end: "2027-09-09" });
  });

  test("the title goes with the first dates, in one change", () => {
    const { changes } = edit(plan(), (values) => {
      values.title = "Longer";
      redate(values, 1, { endDate: "2027-10-14" });
    });
    expect(changes[0]).toEqual({
      type: "trip.update",
      title: "Longer",
      startDate: "2027-10-04",
      endDate: "2027-10-14",
    });
    expect(changes).toHaveLength(2);
  });

  test("a city added before the others and one removed at the end", () => {
    const { changes } = edit(plan(), (values) => {
      values.cities.pop();
      values.cities.push(added({ startDate: "2027-10-01", endDate: "2027-10-04" }));
    });
    expect(changes).toEqual([
      { type: "trip.update", startDate: "2027-10-01", endDate: "2027-10-12" },
      { type: "city.remove", cityId: BANGKOK.id },
      {
        type: "city.add",
        id: NEW_ID,
        name: "Kyoto",
        tz: "Asia/Tokyo",
        startDate: "2027-10-01",
        endDate: "2027-10-04",
      },
      { type: "trip.update", startDate: "2027-10-01", endDate: "2027-10-08" },
    ]);
    expect(replay(plan(), changes).cities).toEqual(["Tokyo", "Kyoto"]);
  });

  test("a trip with no dates gets its city's", () => {
    const none = plan({ cities: [], days: [] });
    Object.assign(none.trip, { startDate: null, endDate: null });
    const { changes } = edit(none, (values) =>
      values.cities.push(added({ name: "Tokyo", startDate: "2027-10-04", endDate: "2027-10-08" })),
    );
    expect(changes.map(({ type }) => type)).toEqual(["trip.update", "city.add"]);
    expect(replay(none, changes)).toMatchObject({ start: "2027-10-04", end: "2027-10-08" });
    expect(edit(none, (values) => (values.title = "Later")).changes).toHaveLength(1);
  });

  test("stops keep their date when the trip still covers it", () => {
    const trip = plan({ stops: [stop(A, { date: "2027-10-07" })] });
    const { changes, displaced } = edit(trip, (values) =>
      redate(values, 0, { startDate: "2027-10-06" }),
    );
    expect(displaced).toEqual([]);
    expect(changes.filter(({ type }) => type.startsWith("stop."))).toEqual([]);
  });
});

describe("what can't be saved at once", () => {
  const check = (trip: Itinerary, change: (values: TripValues) => void) => {
    const { values, changes } = edit(trip, change);
    return editErrors(trip, values, changes);
  };

  test("old and new dates together: 180 days pass and 181 don't", () => {
    // Oct 4 is day 1, so day 180 is 2028-03-31.
    const only = plan({ cities: [TOKYO] });
    const to = (startDate: string, endDate: string) => (values: TripValues) =>
      redate(values, 0, { startDate, endDate });
    expect(check(only, to("2028-03-27", "2028-03-31"))).toBeNull();
    expect(check(only, to("2028-03-27", "2028-04-01"))?.length).toMatch(/cover 181 days/);
    expect(check(only, (values) => (values.title = "Renamed"))).toBeNull();
  });

  test("100 changes pass and 101 don't", () => {
    const trip = (stops: number) =>
      plan({ stops: Array.from({ length: stops }, () => stop(uuidv7())) });
    const zone = { kind: "picked", zone: "Asia/Seoul" } as const;
    const rezone = (values: TripValues) => redate(values, 0, { zone });
    expect(edit(trip(99), rezone).changes).toHaveLength(100);
    expect(check(trip(99), rezone)).toBeNull();
    expect(check(trip(100), rezone)?.tooMany).toMatch(/needs 101 changes/);
  });
});

describe("the dates the form shows", () => {
  test("the trip's own until a city is added, removed or redated", () => {
    const wide = plan();
    Object.assign(wide.trip, { startDate: "2027-10-01", endDate: "2027-10-20" });
    const values = tripValues(wide);
    expect(editSummary(wide, values)).toBe("Oct 1 to 20, 19 nights");
    redate(values, 1, { endDate: "2027-10-13" });
    expect(editSummary(wide, values)).toBe("Oct 4 to 13, 9 nights");
  });
});

describe("the plan is read again while the form is open", () => {
  const follow = (values: TripValues, before: Itinerary, after: Itinerary) =>
    followPlan(values, tripValues(before), tripValues(after));
  const osaka = { ...BANGKOK, id: uuidv7(), name: "Osaka", tz: "Asia/Tokyo" };

  test("nothing new leaves the form as it is", () => {
    const values = tripValues(plan());
    expect(follow(values, plan(), plan({ stops: [stop(A)] }))).toBe(values);
  });

  test("typed fields stay and the others follow", () => {
    const values = tripValues(plan());
    values.title = "Mine";
    redate(values, 1, { endDate: "2027-10-10" });
    const after = plan({
      cities: [
        { ...TOKYO, name: "Edo" },
        { ...BANGKOK, name: "Krung Thep", endDate: "2027-10-11" },
        osaka,
      ],
    });
    after.trip.title = "Theirs";
    const next = follow(values, plan(), after);
    expect(next.title).toBe("Mine");
    expect(next.cities.map(({ name, endDate }) => [name, endDate])).toEqual([
      ["Edo", "2027-10-08"],
      ["Krung Thep", "2027-10-10"],
      ["Osaka", "2027-10-12"],
    ]);
  });

  test("a city removed elsewhere goes, unless it was typed in; a city removed here stays gone", () => {
    const after = plan({ cities: [TOKYO] });
    expect(follow(tripValues(plan()), plan(), after).cities).toHaveLength(1);

    const typed = tripValues(plan());
    redate(typed, 1, { name: "Phuket" });
    const kept = follow(typed, plan(), after);
    expect(kept.cities.map(({ name }) => name)).toEqual(["Tokyo", "Phuket"]);
    const { changes } = tripEdit(after, kept, ["Asia/Tokyo", "Asia/Bangkok"], () => NEW_ID);
    expect(changes).toContainEqual(expect.objectContaining({ type: "city.add", name: "Phuket" }));

    const without = { ...tripValues(plan()), cities: tripValues(plan()).cities.slice(0, 1) };
    expect(follow(without, plan(), plan()).cities).toHaveLength(1);
    expect(follow(without, plan(), plan({ cities: [BANGKOK] })).cities).toHaveLength(1);
  });
});
