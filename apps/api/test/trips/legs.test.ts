import { WalkingEstimateRouting } from "@whenture/adapters/walking-routing";
import { ItineraryResponse } from "@whenture/contracts";
import type { LatLng, RouteOptions, RouteResult, TravelMode } from "@whenture/ports";
import { FakeRouting, type RouteFixture } from "@whenture/ports/fakes";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { routingFor } from "../../src/main.ts";
import {
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tokyoKyoto,
  tripState,
} from "./harness.ts";

/* AC11: legs. */

/** FakeRouting that records every call. */
class CountingRouting extends FakeRouting {
  readonly calls: { from: LatLng; to: LatLng; mode: TravelMode }[] = [];
  override async estimate(
    from: LatLng,
    to: LatLng,
    mode: TravelMode,
    options?: RouteOptions,
  ): Promise<RouteResult> {
    this.calls.push({ from, to, mode });
    return await super.estimate(from, to, mode, options);
  }
}

const A = { lat: 35.7148, lng: 139.7967 };
const B = { lat: 35.7101, lng: 139.8107 };
const C = { lat: 35.6764, lng: 139.6993 };

const FIXTURES: RouteFixture[] = [
  { from: A, to: B, mode: "walking", result: { kind: "estimate", minutes: 17, meters: 120.4 } },
  { from: B, to: C, mode: "walking", result: { kind: "estimate", minutes: 140, meters: 120.6 } },
  { from: C, to: A, mode: "walking", result: { kind: "estimate", minutes: 150, meters: 12000 } },
  { from: A, to: C, mode: "walking", result: { kind: "estimate", minutes: 150, meters: 12000 } },
  { from: C, to: B, mode: "walking", result: { kind: "estimate", minutes: 140, meters: 11200 } },
  { from: B, to: A, mode: "walking", result: { kind: "estimate", minutes: 17, meters: 1350 } },
];

const routing = new CountingRouting(FIXTURES);
let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness({ routing });
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

beforeEach(() => {
  routing.calls.length = 0;
});

const at = (where: LatLng, name: string) => ({ source: "custom", name, ...where });

type Day = { tripId: string; a: string; b: string; c: string };

/** Three stops with coordinates on 2027-02-18, in order a, b, c. */
async function day(): Promise<Day> {
  const tripId = await h.createTrip(alice, tokyoKyoto());
  const a = newId();
  const b = newId();
  const c = newId();
  await h.apply(alice, tripId, [
    stopAdd({ id: a, title: "A", place: at(A, "A") }),
    stopAdd({ id: b, afterStopId: a, title: "B", place: at(B, "B") }),
    stopAdd({ id: c, afterStopId: b, title: "C", place: at(C, "C") }),
  ]);
  return { tripId, a, b, c };
}

async function legRows(tripId: string) {
  return await h.owner<
    { from_stop_id: string; to_stop_id: string; mode: string; options: unknown }[]
  >`
    SELECT from_stop_id, to_stop_id, mode, options FROM app.leg
     WHERE trip_id = ${tripId} ORDER BY from_stop_id, to_stop_id`;
}

describe("legs", () => {
  it("consecutive stops with coordinates get the fixture estimate rounded to whole metres, one routing call per pair", async () => {
    const d = await day();
    routing.calls.length = 0;
    const reply = await h.call(alice, "GET", `/v1/trips/${d.tripId}`);
    expect(reply.status).toBe(200);
    const parsed = ItineraryResponse.safeParse(reply.body);
    expect(parsed.success).toBe(true);
    // Fixture distances 120.4 and 120.6 metres read back as 120 and 121.
    expect(parsed.data?.legs).toEqual([
      { fromStopId: d.a, toStopId: d.b, kind: "estimate", mode: "walk", minutes: 17, meters: 120 },
      { fromStopId: d.b, toStopId: d.c, kind: "estimate", mode: "walk", minutes: 140, meters: 121 },
    ]);
    expect(routing.calls).toEqual([
      { from: A, to: B, mode: "walking" },
      { from: B, to: C, mode: "walking" },
    ]);
  });

  it("leg.set train 25 is manual; a mode without minutes stores [] options; leg.clear restores the estimate", async () => {
    const d = await day();
    await h.apply(alice, d.tripId, [
      { type: "leg.set", fromStopId: d.a, toStopId: d.b, mode: "train", minutes: 25 },
    ]);
    let legs = (await h.itinerary(alice, d.tripId)).legs;
    expect(legs[0]).toEqual({
      fromStopId: d.a,
      toStopId: d.b,
      kind: "manual",
      mode: "train",
      minutes: 25,
      meters: null,
    });

    await h.apply(alice, d.tripId, [
      { type: "leg.set", fromStopId: d.b, toStopId: d.c, mode: "bus" },
    ]);
    legs = (await h.itinerary(alice, d.tripId)).legs;
    expect(legs[1]).toEqual({
      fromStopId: d.b,
      toStopId: d.c,
      kind: "manual",
      mode: "bus",
      minutes: null,
      meters: null,
    });
    const stored = (await legRows(d.tripId)).find((l) => l.from_stop_id === d.b);
    expect(stored?.options).toEqual([]);

    await h.apply(alice, d.tripId, [{ type: "leg.clear", fromStopId: d.a, toStopId: d.b }]);
    legs = (await h.itinerary(alice, d.tripId)).legs;
    expect(legs[0]).toEqual({
      fromStopId: d.a,
      toStopId: d.b,
      kind: "estimate",
      mode: "walk",
      minutes: 17,
      meters: 120,
    });
  });

  it("leg.set across days is 409; a pair without coordinates gets no leg", async () => {
    const d = await day();
    const other = newId();
    const bare = newId();
    await h.apply(alice, d.tripId, [
      stopAdd({ id: other, date: "2027-02-19", title: "Next day", place: at(A, "A") }),
      stopAdd({ id: bare, afterStopId: d.c, title: "No place" }),
    ]);
    const before = await tripState(h.owner, d.tripId);
    const legsBefore = await legRows(d.tripId);
    const reply = await h.change(alice, d.tripId, [
      { type: "leg.set", fromStopId: d.c, toStopId: other, mode: "walk" },
    ]);
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe("conflict");
    expect(await tripState(h.owner, d.tripId)).toEqual(before);
    expect(await legRows(d.tripId)).toEqual(legsBefore);
    const legs = (await h.itinerary(alice, d.tripId)).legs;
    expect(legs.map((l) => [l.fromStopId, l.toStopId])).toEqual([
      [d.a, d.b],
      [d.b, d.c],
    ]);
  });

  it("after a move a stored leg for a pair no longer consecutive is not returned", async () => {
    const d = await day();
    await h.apply(alice, d.tripId, [
      { type: "leg.set", fromStopId: d.a, toStopId: d.b, mode: "train", minutes: 25 },
    ]);
    // Order becomes a, c, b.
    await h.apply(alice, d.tripId, [
      { type: "stop.move", stopId: d.c, date: "2027-02-18", afterStopId: d.a },
    ]);
    const legs = (await h.itinerary(alice, d.tripId)).legs;
    expect(legs.find((l) => l.fromStopId === d.a && l.toStopId === d.b)).toBeUndefined();
    expect(legs.map((l) => [l.fromStopId, l.toStopId, l.kind])).toEqual([
      [d.a, d.c, "estimate"],
      [d.c, d.b, "estimate"],
    ]);
    expect(await legRows(d.tripId)).toHaveLength(1);
  });

  it("a nonconsecutive same-day pair is stored but omitted; an unscheduled endpoint or the same stop twice is 409", async () => {
    const d = await day();
    await h.apply(alice, d.tripId, [
      { type: "leg.set", fromStopId: d.a, toStopId: d.c, mode: "taxi", minutes: 12 },
    ]);
    expect((await legRows(d.tripId)).map((l) => [l.from_stop_id, l.to_stop_id])).toEqual([
      [d.a, d.c],
    ]);
    const legs = (await h.itinerary(alice, d.tripId)).legs;
    expect(legs.find((l) => l.fromStopId === d.a && l.toStopId === d.c)).toBeUndefined();
    expect(legs.every((l) => l.kind === "estimate")).toBe(true);

    const unscheduled = newId();
    await h.apply(alice, d.tripId, [
      stopAdd({ id: unscheduled, date: null, title: "Someday", tz: "Asia/Tokyo" }),
    ]);
    const before = await tripState(h.owner, d.tripId);
    const legsBefore = await legRows(d.tripId);
    for (const change of [
      { type: "leg.set", fromStopId: d.a, toStopId: unscheduled, mode: "walk" },
      { type: "leg.set", fromStopId: unscheduled, toStopId: d.a, mode: "walk", minutes: 3 },
      { type: "leg.set", fromStopId: d.b, toStopId: d.b, mode: "walk" },
    ]) {
      const reply = await h.change(alice, d.tripId, [change]);
      expect(reply.status, JSON.stringify(change)).toBe(409);
      expect(reply.body.code).toBe("conflict");
    }
    expect(await tripState(h.owner, d.tripId)).toEqual(before);
    expect(await legRows(d.tripId)).toEqual(legsBefore);
  });

  it("walking estimates are returned as whole meters that parse with ItineraryResponse", async () => {
    const walking = harness({ routing: new WalkingEstimateRouting() });
    try {
      const bob = await walking.user();
      const tripId = await walking.createTrip(bob, tokyoKyoto());
      const a = newId();
      const b = newId();
      await walking.apply(bob, tripId, [
        stopAdd({ id: a, title: "A", place: at(A, "A") }),
        stopAdd({ id: b, afterStopId: a, title: "B", place: at(B, "B") }),
      ]);
      const itinerary = await walking.itinerary(bob, tripId);
      const raw = await new WalkingEstimateRouting().estimate(A, B, "walking");
      expect(Number.isInteger(raw.meters)).toBe(false);
      expect(ItineraryResponse.safeParse(itinerary).success).toBe(true);
      expect(itinerary.legs).toEqual([
        {
          fromStopId: a,
          toStopId: b,
          kind: "estimate",
          mode: "walk",
          minutes: raw.minutes,
          meters: Math.round(raw.meters),
        },
      ]);
    } finally {
      await walking.close();
    }
  });

  it("leg.set from a stop to itself is 409 even when the two ids differ only in case", async () => {
    const d = await day();
    const before = await tripState(h.owner, d.tripId);
    const legsBefore = await legRows(d.tripId);
    for (const to of [d.a, d.a.toUpperCase()]) {
      const reply = await h.change(alice, d.tripId, [
        { type: "leg.set", fromStopId: d.a, toStopId: to, mode: "train", minutes: 5 },
      ]);
      expect(reply.status, to).toBe(409);
      expect(reply.body.code).toBe("conflict");
    }
    expect(await tripState(h.owner, d.tripId)).toEqual(before);
    expect(await legRows(d.tripId)).toEqual(legsBefore);
  });

  it("main.ts passes WalkingEstimateRouting in both profiles", () => {
    expect(routingFor("home")).toBeInstanceOf(WalkingEstimateRouting);
    expect(routingFor("cloud")).toBeInstanceOf(WalkingEstimateRouting);
  });
});
