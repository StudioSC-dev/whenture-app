import { describe, expect, test } from "vitest";
import { canEditTrip, shownDay } from "../../src/routes/trips/days.ts";
import { BANGKOK, plan, stop, TOKYO } from "./plan.ts";

describe("the day on screen", () => {
  test("is the URL's day, with its number, city, zone and stops in the API's order", () => {
    const trip = plan({ stops: [stop("b"), stop("a"), stop("c", { date: "2027-10-06" })] });
    const day = shownDay(trip, "2027-10-05");
    expect(day).toMatchObject({ kind: "day", number: 2, city: "Tokyo", zone: "Asia/Tokyo" });
    expect(day.kind === "day" && day.stops.map(({ id }) => id)).toEqual(["b", "a"]);
  });

  test("on a shared travel day the API's city decides", () => {
    expect(shownDay(plan(), "2027-10-08")).toMatchObject({ city: "Bangkok", zone: "Asia/Bangkok" });
  });

  test("a missing, malformed or outside day is the first day", () => {
    for (const wanted of [undefined, "", "x", "2030-01-01", "2027-10-5", "unscheduled"]) {
      expect(shownDay(plan(), wanted), String(wanted)).toMatchObject({ number: 1 });
    }
  });

  test("a day between cities has no city and takes the first city's zone", () => {
    const gap = plan();
    gap.days = gap.days.map((day) => (day.date === "2027-10-08" ? { ...day, cityId: null } : day));
    expect(shownDay(gap, "2027-10-08")).toMatchObject({ city: null, zone: "Asia/Tokyo" });
    expect(shownDay({ ...gap, cities: [BANGKOK, TOKYO] }, "2027-10-08")).toMatchObject({
      zone: "Asia/Bangkok",
    });
    expect(shownDay({ ...gap, cities: [] }, "2027-10-08")).toMatchObject({ zone: null });
  });

  test("stops with no day: shown when asked for, or when the trip has no dated days", () => {
    const loose = stop("loose", { date: null });
    expect(shownDay(plan({ stops: [loose] }), "unscheduled")).toMatchObject({
      kind: "unscheduled",
      zone: "Asia/Tokyo",
      stops: [{ id: "loose" }],
    });
    expect(shownDay(plan({ stops: [loose] }), undefined).kind).toBe("day");
    const undated = { days: [], cities: [] };
    expect(shownDay(plan({ ...undated, stops: [loose] }), undefined)).toMatchObject({
      kind: "unscheduled",
      zone: null,
    });
    expect(shownDay(plan(undated), undefined)).toEqual({ kind: "none" });
  });
});

test("only an admin or a co-admin edits; every other role, known or not, reads", () => {
  const roles = ["admin", "co_admin", "traveler", "viewer", "guest", ""];
  expect(roles.map(canEditTrip)).toEqual([true, true, false, false, false, false]);
});
