import { describe, expect, test } from "vitest";
import { currentPlace, moveStop, othersOn, startPlace } from "../../src/routes/trips/move-stop.ts";
import { neighbours } from "../../src/routes/trips/position.ts";
import { plan, stop } from "./plan.ts";

const breakfast = stop("breakfast");
const lunch = stop("lunch", { fixedStartLocal: "12:00" });
const dinner = stop("dinner", { fixedStartLocal: "19:30" });
const bangkok = stop("bangkok", {
  date: "2027-10-09",
  tz: "Asia/Bangkok",
  fixedStartLocal: "15:00",
});
const someday = stop("someday", { date: null });
const trip = plan({ stops: [breakfast, lunch, dinner, bangkok, someday] });

describe("where a stop goes", () => {
  test("it opens where the stop is, and an unchanged move is nothing", () => {
    expect(currentPlace(trip, breakfast)).toEqual({ date: "2027-10-05", afterStopId: null });
    expect(currentPlace(trip, dinner)).toEqual({ date: "2027-10-05", afterStopId: "lunch" });
    for (const one of trip.stops) expect(moveStop(trip, one, currentPlace(trip, one))).toEqual([]);
  });

  test("a chosen day starts where a new stop would go, the stop itself left out", () => {
    expect(startPlace(trip, lunch, "2027-10-09").afterStopId).toBeNull();
    expect(startPlace(trip, dinner, "2027-10-09").afterStopId).toBe("bangkok");
    expect(startPlace(trip, breakfast, "2027-10-05").afterStopId).toBe("dinner");
    expect(startPlace(trip, breakfast, null).afterStopId).toBe("someday");
    expect(othersOn(trip, lunch, "2027-10-05").map(({ id }) => id)).toEqual([
      "breakfast",
      "dinner",
    ]);
  });

  test("within one zone it is one change; into another zone the zone goes with it", () => {
    expect(moveStop(trip, dinner, { date: "2027-10-05", afterStopId: null })).toEqual([
      { type: "stop.move", stopId: "dinner", date: "2027-10-05", afterStopId: null },
    ]);
    expect(moveStop(trip, dinner, { date: "2027-10-09", afterStopId: "bangkok" })).toEqual([
      { type: "stop.move", stopId: "dinner", date: "2027-10-09", afterStopId: "bangkok" },
      { type: "stop.update", stopId: "dinner", tz: "Asia/Bangkok" },
    ]);
    // "No day yet" has the first city's zone.
    expect(moveStop(trip, bangkok, { date: null, afterStopId: null })).toContainEqual({
      type: "stop.update",
      stopId: "bangkok",
      tz: "Asia/Tokyo",
    });
  });

  test("a stop with a booking, or a zone of its own, keeps its zone", () => {
    const to = { date: "2027-10-09", afterStopId: null };
    expect(moveStop(trip, { ...dinner, bookingId: "booking" }, to)).toHaveLength(1);
    expect(moveStop(trip, { ...dinner, tz: "Asia/Manila" }, to)).toHaveLength(1);
  });
});

test("focus goes to the next stops, then back through the previous ones", () => {
  expect(neighbours(trip.stops, "lunch")).toEqual(["dinner", "bangkok", "someday", "breakfast"]);
  expect(neighbours(trip.stops, "someday")[0]).toBe("bangkok");
  expect(neighbours([lunch], "lunch")).toEqual([]);
});
