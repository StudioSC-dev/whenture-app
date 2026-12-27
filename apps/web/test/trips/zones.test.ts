import { CreateTripRequest } from "@whenture/contracts";
import { afterEach, describe, expect, test } from "vitest";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import { tripEdit, tripValues } from "../../src/routes/trips/trip-edit.ts";
import {
  type CityValues,
  createTripBody,
  newCity,
  type TripValues,
  tooLong,
  tripErrors,
  tripSummary,
} from "../../src/routes/trips/trip-form.ts";
import {
  browserZones,
  cityZones,
  dayZone,
  followedZone,
  zoneMatches,
  zoneNamed,
  zoneNamedAfter,
} from "../../src/routes/trips/zones.ts";
import { BANGKOK, plan, stop, TOKYO } from "./plan.ts";

const ZONES = ["America/New_York", "America/Sao_Paulo", "Asia/Bangkok", "Asia/Tokyo"];
const auto = (name: string) => ({ name, zone: { kind: "auto" } as const });

function city(over: Partial<CityValues>): CityValues {
  return {
    key: over.name ?? "key",
    name: "Tokyo",
    zone: { kind: "auto" },
    startDate: "2027-10-04",
    endDate: "2027-10-08",
    ...over,
  };
}

const EXAMPLE: TripValues = {
  title: " Autumn test trip ",
  cities: [city({}), city({ name: "Bangkok", startDate: "2027-10-08", endDate: "2027-10-12" })],
};

describe("a city's zone fills itself in", () => {
  test("from a zone named after the city, whatever the case, spaces or accents", () => {
    expect(zoneNamedAfter("tokyo ", ZONES)).toBe("Asia/Tokyo");
    expect(zoneNamedAfter("New York", ZONES)).toBe("America/New_York");
    expect(zoneNamedAfter("São Paulo", ZONES)).toBe("America/Sao_Paulo");
    expect(zoneNamedAfter("Kyoto", ZONES)).toBeNull();
    expect(zoneNamedAfter("", ZONES)).toBeNull();
    expect(browserZones()).toContain("Asia/Tokyo");
  });

  test("otherwise from the city above, otherwise not at all", () => {
    const cities = [auto("Tokyo"), auto("Kyoto"), auto("Nara"), auto("Bangkok"), auto("Pattaya")];
    expect(cityZones(cities, ZONES)).toEqual([
      "Asia/Tokyo",
      "Asia/Tokyo",
      "Asia/Tokyo",
      "Asia/Bangkok",
      "Asia/Bangkok",
    ]);
    expect(cityZones([auto("Kyoto"), auto("Tokyo")], ZONES)).toEqual([null, "Asia/Tokyo"]);
  });

  test("a picked zone stays, and a field being searched stays empty", () => {
    const picked = { name: "Tokyo", zone: { kind: "picked", zone: "Asia/Bangkok" } as const };
    const cleared = { name: "Tokyo", zone: { kind: "cleared" } as const };
    expect(cityZones([picked, auto("Kyoto")], ZONES)).toEqual(["Asia/Bangkok", "Asia/Bangkok"]);
    expect(cityZones([cleared], ZONES)).toEqual([null]);
  });

  describe("never from the device", () => {
    const zone = process.env.TZ;
    afterEach(() => {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    });
    test("an unknown first city has no zone", () => {
      process.env.TZ = "America/Los_Angeles";
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("America/Los_Angeles");
      expect(cityZones([auto("Kyoto")], browserZones())).toEqual([null]);
    });
  });

  test("searching finds a zone by any part, with spaces or underscores", () => {
    const found = (typed: string) => ZONES.filter((zone) => zoneMatches(zone, typed));
    expect(found("new york")).toEqual(["America/New_York"]);
    expect(found("asia/")).toEqual(["Asia/Bangkok", "Asia/Tokyo"]);
    expect(found("")).toEqual(ZONES);
  });

  test("only a zone's whole name picks it", () => {
    for (const typed of ["America/New_York", "america/new york", " AMERICA/NEW_YORK "]) {
      expect(zoneNamed(typed, ZONES), typed).toBe("America/New_York");
    }
    for (const typed of ["", "New York", "America/New", "America/New_York2", "Asia/Manila"]) {
      expect(zoneNamed(typed, ZONES), typed).toBeNull();
    }
  });
});

describe("the create form", () => {
  test("a new city starts on the previous city's last day", () => {
    expect(newCity("b", city({}))).toMatchObject({ startDate: "2027-10-08", endDate: "" });
    expect(newCity("a")).toMatchObject({ startDate: "", zone: { kind: "auto" } });
  });

  test("the trip runs from the earliest first day to the latest last day", () => {
    expect(tripSummary(EXAMPLE.cities)).toBe("Oct 4 to 12, 8 nights");
    expect(tripSummary([...EXAMPLE.cities].reverse())).toBe("Oct 4 to 12, 8 nights");
    expect(tripSummary([city({}), city({ name: "x", endDate: "" })])).toBe("Oct 4 to 8, 4 nights");
    expect(tripSummary([city({ endDate: "" })])).toBeNull();
  });

  test("the request is one the API's schema accepts, with its own ids and the worked-out dates", () => {
    const zones = cityZones(EXAMPLE.cities, ZONES);
    expect(tripErrors(EXAMPLE, zones)).toBeNull();
    const body = createTripBody(EXAMPLE, zones, () => uuidv7());
    expect(CreateTripRequest.parse(body)).toEqual(body);
    expect(body).toMatchObject({
      title: "Autumn test trip",
      startDate: "2027-10-04",
      endDate: "2027-10-12",
      cities: [
        { name: "Tokyo", tz: "Asia/Tokyo", startDate: "2027-10-04", endDate: "2027-10-08" },
        { name: "Bangkok", tz: "Asia/Bangkok", startDate: "2027-10-08", endDate: "2027-10-12" },
      ],
    });
    expect(new Set([body.id, ...(body.cities ?? []).map(({ id }) => id)]).size).toBe(3);
  });

  test("each mistake is named on its own field", () => {
    const cities = [
      city({ key: "a", name: " ", startDate: "", endDate: "" }),
      city({ key: "b", startDate: "2027-10-08", endDate: "2027-10-07" }),
      city({ key: "c", name: "n".repeat(201), startDate: "20271-10-08" }),
    ];
    expect(tripErrors({ title: "", cities }, [null, "Asia/Tokyo", "Asia/Tokyo"])).toEqual({
      title: "Enter a title",
      cities: {
        a: {
          name: "Enter a city",
          zone: "Choose a time zone",
          startDate: "Choose the first day",
          endDate: "Choose the last day",
        },
        b: { endDate: "The last day is before the first day" },
        c: { name: "Keep the city to 200 characters", startDate: "Choose the first day" },
      },
    });
    expect(tripErrors({ title: "t".repeat(201), cities: [] }, [])?.title).toMatch(/200/);
  });

  test("180 days counting both ends is accepted, 181 is not, across cities too", () => {
    // 2027-01-01 is day 1, so day 180 is 2027-06-29.
    const days180 = [city({ startDate: "2027-01-01", endDate: "2027-06-29" })];
    const days181 = [
      city({ startDate: "2027-01-01", endDate: "2027-02-01" }),
      city({ name: "Bangkok", startDate: "2027-06-01", endDate: "2027-06-30" }),
    ];
    expect(tooLong(days180)).toBeUndefined();
    expect(tripErrors({ title: "Long", cities: days180 }, ["Asia/Tokyo"])).toBeNull();
    expect(tooLong(days181)).toBe("A trip can have up to 180 days. This one has 181.");
    expect(
      tripErrors({ title: "Long", cities: days181 }, ["Asia/Tokyo", "Asia/Bangkok"]),
    ).toMatchObject({ length: expect.stringContaining("181") });
  });
});

describe("a day's zone, as the API works it out", () => {
  test("the covering city's, and on a shared day the one that starts later", () => {
    expect(dayZone([TOKYO, BANGKOK], "2027-10-05")).toBe("Asia/Tokyo");
    expect(dayZone([TOKYO, BANGKOK], "2027-10-08")).toBe("Asia/Bangkok");
    expect(dayZone([BANGKOK, TOKYO], "2027-10-08")).toBe("Asia/Bangkok");
    expect(dayZone([TOKYO, BANGKOK], "2027-10-12")).toBe("Asia/Bangkok");
  });

  test("of two cities that start together, the later one in the list", () => {
    const osaka = { ...BANGKOK, startDate: TOKYO.startDate };
    expect(dayZone([TOKYO, osaka], "2027-10-05")).toBe("Asia/Bangkok");
    expect(dayZone([osaka, TOKYO], "2027-10-05")).toBe("Asia/Tokyo");
  });

  test("the first city's for a day with no city and for no day yet; none without cities", () => {
    expect(dayZone([TOKYO, BANGKOK], "2027-10-20")).toBe("Asia/Tokyo");
    expect(dayZone([BANGKOK, TOKYO], null)).toBe("Asia/Bangkok");
    expect(dayZone([], "2027-10-05")).toBeNull();
    expect(dayZone([], null)).toBeNull();
  });
});

describe("a stop's zone follows its day", () => {
  const custom = { tz: "Asia/Tokyo", place: null, bookingId: null };

  test("when it has the old day's zone and nothing else says where it is", () => {
    expect(followedZone(custom, "Asia/Tokyo", "Asia/Bangkok")).toBe("Asia/Bangkok");
    expect(followedZone(custom, "Asia/Tokyo", "Asia/Tokyo")).toBeNull();
    expect(followedZone({ ...custom, tz: "Asia/Manila" }, "Asia/Tokyo", "Asia/Bangkok")).toBeNull();
  });

  test("never when it has a place or a booking", () => {
    const place = { name: "Maisen" };
    expect(followedZone({ ...custom, place }, "Asia/Tokyo", "Asia/Bangkok")).toBeNull();
    const booked = { ...custom, bookingId: "0199c5a2-7b1e-7c3a-9d4f-0000000000b1" };
    expect(followedZone(booked, "Asia/Tokyo", "Asia/Bangkok")).toBeNull();
  });

  test("never when there is no zone before or after, because the trip has no city then", () => {
    expect(followedZone(custom, null, "Asia/Bangkok")).toBeNull();
    expect(followedZone(custom, "Asia/Tokyo", null)).toBeNull();
  });
});

describe("the zone rule in a city edit", () => {
  const place = {
    source: "custom",
    placeId: null,
    providerRef: null,
    name: "Maisen",
    kind: null,
    lat: null,
    lng: null,
    attribution: null,
  };
  const zoneChanges = (trip: ReturnType<typeof plan>, edit: (cities: CityValues[]) => void) => {
    const values = tripValues(trip);
    edit(values.cities);
    const zones = cityZones(values.cities, ZONES);
    const { changes } = tripEdit(trip, values, zones, () => uuidv7());
    return changes.filter(({ type }) => type === "stop.update");
  };
  const pick = (city: CityValues | undefined, zone: string) => {
    if (city) city.zone = { kind: "picked", zone };
  };

  test("a corrected city zone takes its days' stops with it, and those with no day yet", () => {
    const stops = [
      stop("tokyo"),
      stop("bangkok", { date: "2027-10-09", tz: "Asia/Bangkok" }),
      stop("manila", { tz: "Asia/Manila" }),
      stop("place", { place }),
      stop("booked", { bookingId: BANGKOK.id }),
      stop("someday", { date: null }),
    ];
    expect(zoneChanges(plan({ stops }), ([tokyo]) => pick(tokyo, "America/New_York"))).toEqual([
      { type: "stop.update", stopId: "tokyo", tz: "America/New_York" },
      { type: "stop.update", stopId: "someday", tz: "America/New_York" },
    ]);
  });

  test("a shared day that changes city takes the new city's zone", () => {
    const shared = stop("dinner", { date: "2027-10-08", tz: "Asia/Bangkok" });
    expect(
      zoneChanges(plan({ stops: [shared] }), ([, bangkok]) => {
        if (bangkok) bangkok.startDate = "2027-10-09";
      }),
    ).toEqual([{ type: "stop.update", stopId: "dinner", tz: "Asia/Tokyo" }]);
  });

  test("removing the first city changes the zone of stops with no day yet", () => {
    const someday = stop("someday", { date: null });
    expect(zoneChanges(plan({ stops: [someday] }), (cities) => cities.shift())).toEqual([
      { type: "stop.update", stopId: "someday", tz: "Asia/Bangkok" },
    ]);
  });

  test("a trip that had no city changes no stop", () => {
    const stops = [stop("a"), stop("b", { date: null })];
    const trip = plan({ stops, cities: [] });
    expect(
      zoneChanges(trip, (cities) => {
        cities.push(city({ startDate: "2027-10-04", endDate: "2027-10-12", name: "Bangkok" }));
      }),
    ).toEqual([]);
  });
});
