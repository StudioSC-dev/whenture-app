import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, harness, newId, stopAdd, type TestUser } from "./harness.ts";

/* AC5: fixed local times stay put. The process runs in a zone far from the trip's. */

const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = "America/Los_Angeles";

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

describe("fixed local times stay put", () => {
  it("the test process really runs in America/Los_Angeles", () => {
    // Pacific standard time is UTC-8 in February.
    expect(new Date("2027-02-18T12:00:00Z").getTimezoneOffset()).toBe(480);
  });

  it("a Tokyo 19:30 reservation keeps its local time through every other change", async () => {
    const tokyo = newId();
    const tripId = await h.createTrip(alice, {
      startDate: "2027-02-15",
      endDate: "2027-02-25",
      cities: [
        {
          id: tokyo,
          name: "Tokyo",
          tz: "Asia/Tokyo",
          startDate: "2027-02-15",
          endDate: "2027-02-25",
        },
      ],
    });
    const dinner = newId();
    await h.apply(alice, tripId, [
      stopAdd({
        id: dinner,
        date: "2027-02-18",
        title: "Dinner",
        kind: "food",
        fixedStartLocal: "19:30",
        tz: "Asia/Tokyo",
      }),
    ]);
    const read = async () => {
      const itinerary = await h.itinerary(alice, tripId);
      const stop = itinerary.stops.find((s) => s.id === dinner);
      return { stop, json: JSON.stringify(itinerary.stops) };
    };
    const expectDinner = async (date: string) => {
      const { stop, json } = await read();
      expect(stop).toMatchObject({ date, fixedStartLocal: "19:30", tz: "Asia/Tokyo" });
      // No UTC instant for a planned stop anywhere in the stops.
      expect(json).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    };
    await expectDinner("2027-02-18");

    const before = newId();
    const after = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: before, date: "2027-02-18", title: "Before" }),
      stopAdd({ id: after, date: "2027-02-18", afterStopId: dinner, title: "After" }),
    ]);
    await expectDinner("2027-02-18");
    await h.apply(alice, tripId, [
      { type: "stop.move", stopId: after, date: "2027-02-18", afterStopId: null },
    ]);
    await expectDinner("2027-02-18");
    await h.apply(alice, tripId, [{ type: "stop.remove", stopId: before }]);
    await expectDinner("2027-02-18");

    // Its own move changes only its date.
    await h.apply(alice, tripId, [
      { type: "stop.move", stopId: dinner, date: "2027-02-20", afterStopId: null },
    ]);
    await expectDinner("2027-02-20");
    // The city's zone changing does not move a stop that already has its own.
    await h.apply(alice, tripId, [{ type: "city.update", cityId: tokyo, tz: "Asia/Seoul" }]);
    await expectDinner("2027-02-20");
    await h.apply(alice, tripId, [{ type: "trip.update", endDate: "2027-03-05" }]);
    await expectDinner("2027-02-20");
  });

  it("a 09:00 New York stop on the first day of daylight saving time reads back as 09:00", async () => {
    const tripId = await h.createTrip(alice, { startDate: "2027-03-12", endDate: "2027-03-16" });
    const brunch = newId();
    await h.apply(alice, tripId, [
      stopAdd({
        id: brunch,
        date: "2027-03-14",
        title: "Brunch",
        kind: "food",
        fixedStartLocal: "09:00",
        tz: "America/New_York",
      }),
    ]);
    const stop = (await h.itinerary(alice, tripId)).stops.find((s) => s.id === brunch);
    expect(stop).toMatchObject({
      date: "2027-03-14",
      fixedStartLocal: "09:00",
      tz: "America/New_York",
    });
  });
});
