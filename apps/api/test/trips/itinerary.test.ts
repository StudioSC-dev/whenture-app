import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dataQueries,
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tokyoKyoto,
} from "./harness.ts";

/* AC3: itinerary read. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

/** A trip with `count` scheduled stops spread over its 11 days, plus two unscheduled ones. */
async function tripWithStops(count: number) {
  const plan = tokyoKyoto();
  const tripId = await h.createTrip(alice, plan);
  const changes = [];
  for (let i = 0; i < count; i++) {
    const date = `2027-02-${String(17 + (i % 11)).padStart(2, "0")}`;
    changes.push(
      stopAdd({
        date,
        title: `S${i}`,
        place: { source: "custom", name: `P${i}`, lat: 35.6 + i * 0.001, lng: 139.7 },
      }),
    );
  }
  changes.push(
    stopAdd({ date: null, title: "Later A" }),
    stopAdd({ date: null, title: "Later B" }),
  );
  await h.apply(alice, tripId, changes);
  return tripId;
}

async function countedRead(tripId: string) {
  h.resetQueries();
  const reply = await h.call(alice, "GET", `/v1/trips/${tripId}`);
  expect(reply.status).toBe(200);
  return dataQueries(h.queries).length;
}

describe("itinerary read", () => {
  it("returns the trip, live cities, days with covering city and theme, then stops in order", async () => {
    const plan = tokyoKyoto();
    const [tokyo, kyoto] = plan.cities;
    const tripId = await h.createTrip(alice, { title: "Japan", ...plan });
    const b = newId();
    const a = newId();
    const c = newId();
    const later1 = newId();
    const later2 = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: b, date: "2027-02-19", title: "B" }),
      stopAdd({ id: a, date: "2027-02-18", title: "A" }),
      stopAdd({ id: c, date: "2027-02-19", afterStopId: b, title: "C" }),
      stopAdd({ id: later1, date: null, title: "Later 1" }),
      stopAdd({ id: later2, date: null, afterStopId: later1, title: "Later 2" }),
      { type: "day.set", date: "2027-02-21", theme: "Travel day", notes: "Shinkansen" },
    ]);

    const it1 = await h.itinerary(alice, tripId);
    expect(it1.trip).toMatchObject({
      id: tripId,
      title: "Japan",
      role: "admin",
      startDate: "2027-02-17",
      endDate: "2027-02-27",
      version: 2,
    });
    expect(it1.cities.map((x) => x.id)).toEqual([tokyo.id, kyoto.id]);
    expect(it1.days).toHaveLength(11);
    expect(it1.days[0]).toMatchObject({ date: "2027-02-17", cityId: tokyo.id, theme: null });
    // The shared travel day belongs to the city that starts later.
    expect(it1.days[4]).toEqual({
      date: "2027-02-21",
      cityId: kyoto.id,
      theme: "Travel day",
      notes: "Shinkansen",
      startLocal: null,
      paceOverride: null,
    });
    expect(it1.days[10]?.cityId).toBe(kyoto.id);
    expect(it1.stops.map((s) => s.id)).toEqual([a, b, c, later1, later2]);
    expect(it1.stops.map((s) => s.date)).toEqual([
      "2027-02-18",
      "2027-02-19",
      "2027-02-19",
      null,
      null,
    ]);
  });

  it("uses the same number of queries, at most five, for 5 stops and for 50", async () => {
    const small = await tripWithStops(5);
    const large = await tripWithStops(50);
    const smallCount = await countedRead(small);
    const largeCount = await countedRead(large);
    expect(smallCount).toBe(largeCount);
    expect(largeCount).toBeLessThanOrEqual(5);
    expect((await h.itinerary(alice, large)).stops).toHaveLength(52);
  });

  it("omits soft-deleted cities and stops; a trip with no dates has no days", async () => {
    const plan = tokyoKyoto();
    const [, kyoto] = plan.cities;
    const tripId = await h.createTrip(alice, plan);
    const keep = newId();
    const gone = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: keep, title: "Keep" }),
      stopAdd({ id: gone, afterStopId: keep, title: "Gone" }),
    ]);
    await h.apply(alice, tripId, [
      { type: "stop.remove", stopId: gone },
      { type: "city.remove", cityId: kyoto.id },
    ]);
    const read = await h.itinerary(alice, tripId);
    expect(read.stops.map((s) => s.id)).toEqual([keep]);
    expect(read.cities.map((x) => x.id)).not.toContain(kyoto.id);
    expect(read.days.find((d) => d.date === "2027-02-25")?.cityId).toBeNull();

    const undated = await h.createTrip(alice, { title: "Someday" });
    const idea = newId();
    await h.apply(alice, undated, [
      stopAdd({ id: idea, date: null, title: "Idea", tz: "Asia/Tokyo" }),
    ]);
    const someday = await h.itinerary(alice, undated);
    expect(someday.days).toEqual([]);
    expect(someday.stops.map((s) => [s.id, s.date])).toEqual([[idea, null]]);
  });

  it("is private, no-cache with an ETag, and a repeat with If-None-Match is 304", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const first = await h.call(alice, "GET", `/v1/trips/${tripId}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("private, no-cache");
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^W\//);
    const again = await h.call(alice, "GET", `/v1/trips/${tripId}`, undefined, {
      headers: { "If-None-Match": etag as string },
    });
    expect(again.status).toBe(304);
  });
});
