import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tokyoKyoto,
  tripState,
} from "./harness.ts";

/* AC6: trip, city and day changes. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

async function rejects(tripId: string, changes: unknown[], status = 409) {
  const before = await tripState(h.owner, tripId);
  const reply = await h.change(alice, tripId, changes);
  expect(reply.status, JSON.stringify(reply.body)).toBe(status);
  if (status === 409) expect(reply.body.code).toBe("conflict");
  expect(await tripState(h.owner, tripId)).toEqual(before);
}

describe("trip, city and day changes", () => {
  it("trip.update changes title, status, dates, home currency and pace override", async () => {
    const tripId = await h.createTrip(alice, { startDate: "2027-02-17", endDate: "2027-02-20" });
    await h.apply(alice, tripId, [
      {
        type: "trip.update",
        title: "Renamed",
        status: "booked",
        startDate: "2027-02-16",
        endDate: "2027-02-22",
        homeCurrency: "JPY",
        paceOverride: "packed",
      },
    ]);
    const read = await h.itinerary(alice, tripId);
    expect(read.trip).toMatchObject({
      title: "Renamed",
      status: "booked",
      startDate: "2027-02-16",
      endDate: "2027-02-22",
      homeCurrency: "JPY",
      paceOverride: "packed",
      version: 2,
    });
    expect(read.days).toHaveLength(7);
  });

  it("shrinking the dates past a live scheduled stop or a live city is 409 and changes nothing", async () => {
    const plan = tokyoKyoto();
    const tripId = await h.createTrip(alice, plan);
    await h.apply(alice, tripId, [stopAdd({ date: "2027-02-18" })]);
    // The stop on the 18th falls outside.
    await rejects(tripId, [{ type: "trip.update", startDate: "2027-02-19" }]);
    // Kyoto runs to the 27th.
    await rejects(tripId, [{ type: "trip.update", endDate: "2027-02-25" }]);
  });

  it("city.add with reversed or outside dates is 409; city.remove hides the city", async () => {
    const plan = tokyoKyoto();
    const [tokyo] = plan.cities;
    const tripId = await h.createTrip(alice, plan);
    const city = (startDate: string, endDate: string) => ({
      type: "city.add",
      id: newId(),
      name: "Osaka",
      tz: "Asia/Tokyo",
      startDate,
      endDate,
    });
    await rejects(tripId, [city("2027-02-24", "2027-02-22")]);
    await rejects(tripId, [city("2027-02-25", "2027-03-02")]);
    await h.apply(alice, tripId, [{ type: "city.remove", cityId: tokyo.id }]);
    const read = await h.itinerary(alice, tripId);
    expect(read.cities.map((c) => c.id)).not.toContain(tokyo.id);
    expect(read.days[0]?.cityId).toBeNull();
  });

  it("day.set creates the row, round-trips its fields and deletes it when all are null", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    await h.apply(alice, tripId, [{ type: "day.set", date: "2027-02-19", theme: "Museums" }]);
    const rows = () => h.owner`SELECT * FROM app.trip_day WHERE trip_id = ${tripId}`;
    expect(await rows()).toHaveLength(1);
    await h.apply(alice, tripId, [
      {
        type: "day.set",
        date: "2027-02-19",
        theme: "Museums",
        notes: "Closed Mondays",
        startLocal: "08:30",
        paceOverride: "easy",
      },
    ]);
    const day = (await h.itinerary(alice, tripId)).days.find((d) => d.date === "2027-02-19");
    expect(day).toMatchObject({
      theme: "Museums",
      notes: "Closed Mondays",
      startLocal: "08:30",
      paceOverride: "easy",
    });
    await h.apply(alice, tripId, [
      {
        type: "day.set",
        date: "2027-02-19",
        theme: null,
        notes: null,
        startLocal: null,
        paceOverride: null,
      },
    ]);
    expect(await rows()).toHaveLength(0);
    const cleared = (await h.itinerary(alice, tripId)).days.find((d) => d.date === "2027-02-19");
    expect(cleared).toMatchObject({
      theme: null,
      notes: null,
      startLocal: null,
      paceOverride: null,
    });
  });

  it("180 dates read back 180 days; 181, reversed or one cleared date are 409 and change nothing", async () => {
    const tripId = await h.createTrip(alice, { startDate: "2027-01-01", endDate: "2027-06-29" });
    expect((await h.itinerary(alice, tripId)).days).toHaveLength(180);
    await rejects(tripId, [{ type: "trip.update", endDate: "2027-06-30" }]);
    await rejects(tripId, [{ type: "trip.update", startDate: "2027-07-01" }]);
    await rejects(tripId, [{ type: "trip.update", endDate: null }]);
    await rejects(tripId, [{ type: "trip.update", startDate: null }]);
  });

  it("city.update to reversed or outside dates is 409; a valid update shows in the itinerary", async () => {
    const plan = tokyoKyoto();
    const [tokyo] = plan.cities;
    const tripId = await h.createTrip(alice, plan);
    await rejects(tripId, [
      { type: "city.update", cityId: tokyo.id, startDate: "2027-02-20", endDate: "2027-02-18" },
    ]);
    await rejects(tripId, [{ type: "city.update", cityId: tokyo.id, startDate: "2027-02-10" }]);
    await h.apply(alice, tripId, [
      { type: "city.update", cityId: tokyo.id, name: "Tokyo East", endDate: "2027-02-20" },
    ]);
    const city = (await h.itinerary(alice, tripId)).cities.find((c) => c.id === tokyo.id);
    expect(city).toMatchObject({ name: "Tokyo East", endDate: "2027-02-20" });
  });

  it("trip.delete removes the trip from the list; read, budget and later changes are 404", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    await h.apply(alice, tripId, [{ type: "trip.delete" }]);
    expect((await h.list(alice)).trips.map((t) => t.id)).not.toContain(tripId);
    expect((await h.call(alice, "GET", `/v1/trips/${tripId}`)).status).toBe(404);
    expect((await h.call(alice, "GET", `/v1/trips/${tripId}/budget`)).status).toBe(404);
    const later = await h.change(alice, tripId, [{ type: "trip.update", title: "Back" }]);
    expect(later.status).toBe(404);
    expect(later.body.code).toBe("not_found");
  });

  it("an override outside the shrunk dates is kept, hidden, refused by day.set and restored", async () => {
    const tripId = await h.createTrip(alice, { startDate: "2027-02-17", endDate: "2027-02-27" });
    await h.apply(alice, tripId, [{ type: "day.set", date: "2027-02-26", theme: "Last walk" }]);
    await h.apply(alice, tripId, [{ type: "trip.update", endDate: "2027-02-24" }]);
    const shrunk = await h.itinerary(alice, tripId);
    expect(shrunk.days.map((d) => d.date)).not.toContain("2027-02-26");
    const [row] = await h.owner`
      SELECT theme FROM app.trip_day WHERE trip_id = ${tripId} AND date = '2027-02-26'`;
    expect(row).toEqual({ theme: "Last walk" });
    await rejects(tripId, [{ type: "day.set", date: "2027-02-26", theme: "Changed" }]);
    await h.apply(alice, tripId, [{ type: "trip.update", endDate: "2027-02-27" }]);
    const restored = await h.itinerary(alice, tripId);
    expect(restored.days.find((d) => d.date === "2027-02-26")?.theme).toBe("Last walk");
  });
});
