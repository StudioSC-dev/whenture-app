import { TripChange } from "@whenture/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHANGE_ACTIONS } from "../../src/features/trips/service/index.ts";
import {
  bookingAdd,
  type Harness,
  harness,
  newId,
  seedFile,
  stopAdd,
  type TestUser,
  tripState,
} from "./harness.ts";

/* AC7: permissions and cross-trip access. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

type Fixture = {
  tripId: string;
  city: string;
  s1: string;
  s2: string;
  cost: string;
  booking: string;
  file: string;
};

/** A trip owned by `owner` with a city, two stops on one day, a leg between them, a cost and a booking with a file. */
async function fixture(owner: TestUser = alice): Promise<Fixture> {
  const city = newId();
  const tripId = await h.createTrip(owner, {
    startDate: "2027-02-17",
    endDate: "2027-02-27",
    cities: [
      { id: city, name: "Tokyo", tz: "Asia/Tokyo", startDate: "2027-02-17", endDate: "2027-02-27" },
    ],
  });
  const s1 = newId();
  const s2 = newId();
  const cost = newId();
  const booking = newId();
  await h.apply(owner, tripId, [
    stopAdd({ id: s1, title: "One" }),
    stopAdd({ id: s2, afterStopId: s1, title: "Two" }),
    { type: "leg.set", fromStopId: s1, toStopId: s2, mode: "walk", minutes: 5 },
    {
      type: "cost.add",
      id: cost,
      category: "food",
      phase: "in_trip",
      status: "paid",
      amountMinor: 1000,
      currency: "JPY",
    },
    bookingAdd("flight", { id: booking, stopIds: [s1] }),
  ]);
  const { id: file } = await seedFile(h, tripId, booking);
  return { tripId, city, s1, s2, cost, booking, file };
}

/** One valid change of every type against a fixture. */
function validChange(type: string, f: Fixture): unknown {
  const changes: Record<string, unknown> = {
    "trip.update": { type, title: "Renamed" },
    "trip.delete": { type },
    "city.add": {
      type,
      id: newId(),
      name: "Osaka",
      tz: "Asia/Tokyo",
      startDate: "2027-02-22",
      endDate: "2027-02-23",
    },
    "city.update": { type, cityId: f.city, name: "Edo" },
    "city.remove": { type, cityId: f.city },
    "day.set": { type, date: "2027-02-18", theme: "Temples" },
    "stop.add": stopAdd(),
    "stop.update": { type, stopId: f.s1, title: "First" },
    "stop.move": { type, stopId: f.s1, date: "2027-02-19", afterStopId: null },
    "stop.remove": { type, stopId: f.s1 },
    "leg.set": { type, fromStopId: f.s1, toStopId: f.s2, mode: "train", minutes: 9 },
    "leg.clear": { type, fromStopId: f.s1, toStopId: f.s2 },
    "cost.add": {
      type,
      id: newId(),
      category: "food",
      phase: "in_trip",
      status: "paid",
      amountMinor: 5,
      currency: "JPY",
    },
    "cost.update": { type, costId: f.cost, amountMinor: 2000 },
    "cost.remove": { type, costId: f.cost },
    "budget.lock": { type },
    "booking.add": bookingAdd("restaurant", { stopIds: [f.s2] }),
    "booking.update": { type, bookingId: f.booking, status: "confirmed" },
    "booking.remove": { type, bookingId: f.booking },
    "file.remove": { type, fileId: f.file },
  };
  return changes[type];
}

const TYPES = Object.keys(CHANGE_ACTIONS);

describe("permissions and cross-trip access", () => {
  it("covers every change type in the contract", () => {
    const contractTypes = TripChange.options.map((o) => o.shape.type.value).sort();
    expect([...TYPES].sort()).toEqual(contractTypes);
    for (const type of TYPES) {
      expect(
        TripChange.safeParse(
          validChange(type, {
            tripId: newId(),
            city: newId(),
            s1: newId(),
            s2: newId(),
            cost: newId(),
            booking: newId(),
            file: newId(),
          }),
        ).success,
        type,
      ).toBe(true);
    }
  });

  describe.each(TYPES)("%s", (type) => {
    it.each(["viewer", "traveler"])("a %s gets 403 forbidden and nothing changes", async (role) => {
      const f = await fixture();
      const member = await h.user();
      await h.addMember(f.tripId, member, role);
      const before = await tripState(h.owner, f.tripId);
      const reply = await h.change(member, f.tripId, [validChange(type, f)]);
      expect(reply.status).toBe(403);
      expect(reply.body.code).toBe("forbidden");
      expect(await tripState(h.owner, f.tripId)).toEqual(before);
    });

    it.each(["admin", "co_admin"])("an %s succeeds", async (role) => {
      const f = await fixture();
      const member = await h.user();
      await h.addMember(f.tripId, member, role);
      const reply = await h.change(member, f.tripId, [validChange(type, f)]);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect(reply.body.tripVersion).toBe(3);
    });
  });

  it("a non-member gets the same 404 as for an unknown trip, for the reads and every change", async () => {
    const f = await fixture();
    const stranger = await h.user();
    const unknown = newId();
    const pairs: [string, string, unknown?][] = [
      ["GET", ""],
      ["GET", "/budget"],
      ["GET", "/bookings"],
      ...TYPES.map((type): [string, string, unknown] => [
        "POST",
        "/changes",
        { changes: [validChange(type, f)] },
      ]),
    ];
    const before = await tripState(h.owner, f.tripId);
    for (const [method, suffix, body] of pairs) {
      const member = await h.call(stranger, method, `/v1/trips/${f.tripId}${suffix}`, body);
      const missing = await h.call(stranger, method, `/v1/trips/${unknown}${suffix}`, body);
      expect(member.status, `${method} ${suffix}`).toBe(404);
      expect(member.body).toEqual(missing.body);
      expect(member.body.code).toBe("not_found");
    }
    expect(await tripState(h.owner, f.tripId)).toEqual(before);
  });

  it("an admin of two trips cannot reach trip B's rows through trip A", async () => {
    const a = await fixture();
    const b = await fixture();
    const beforeA = await tripState(h.owner, a.tripId);
    const beforeB = await tripState(h.owner, b.tripId);
    const crossings = [
      { type: "stop.update", stopId: b.s1, title: "Hijack" },
      { type: "stop.move", stopId: b.s1, date: "2027-02-19", afterStopId: null },
      { type: "stop.remove", stopId: b.s1 },
      { type: "city.update", cityId: b.city, name: "Hijack" },
      { type: "city.remove", cityId: b.city },
      { type: "cost.update", costId: b.cost, amountMinor: 1 },
      { type: "cost.remove", costId: b.cost },
      { type: "booking.update", bookingId: b.booking, note: "Hijack" },
      { type: "booking.remove", bookingId: b.booking },
      { type: "file.remove", fileId: b.file },
      bookingAdd("other", { stopIds: [b.s1] }),
      stopAdd({ afterStopId: b.s1 }),
      { type: "stop.move", stopId: a.s1, date: "2027-02-18", afterStopId: b.s1 },
      {
        type: "cost.add",
        id: newId(),
        category: "food",
        phase: "in_trip",
        status: "paid",
        amountMinor: 1,
        currency: "JPY",
        estimateKey: `stop:${b.s1}`,
      },
      { type: "leg.set", fromStopId: a.s1, toStopId: b.s2, mode: "walk" },
      { type: "leg.clear", fromStopId: b.s1, toStopId: b.s2 },
    ];
    for (const change of crossings) {
      const reply = await h.change(alice, a.tripId, [change]);
      expect(reply.status, JSON.stringify(change)).toBe(404);
      expect(reply.body.code).toBe("not_found");
    }
    expect(await tripState(h.owner, a.tripId)).toEqual(beforeA);
    expect(await tripState(h.owner, b.tripId)).toEqual(beforeB);
  });

  it("soft-deleted rows, another trip's leg endpoint and a paidBy from another trip are 404", async () => {
    const f = await fixture();
    const other = await fixture();
    const outsider = await h.user();
    const outsiderTrip = await fixture(outsider);
    expect(outsiderTrip.tripId).not.toBe(f.tripId);
    const gone = newId();
    const goneCity = newId();
    const goneCost = newId();
    await h.apply(alice, f.tripId, [
      stopAdd({ id: gone, title: "Gone" }),
      {
        type: "city.add",
        id: goneCity,
        name: "Gone",
        tz: "Asia/Tokyo",
        startDate: "2027-02-20",
        endDate: "2027-02-21",
      },
      {
        type: "cost.add",
        id: goneCost,
        category: "food",
        phase: "in_trip",
        status: "paid",
        amountMinor: 1,
        currency: "JPY",
      },
    ]);
    await h.apply(alice, f.tripId, [
      { type: "stop.remove", stopId: gone },
      { type: "city.remove", cityId: goneCity },
      { type: "cost.remove", costId: goneCost },
    ]);
    const before = await tripState(h.owner, f.tripId);
    const cases = [
      { type: "stop.update", stopId: gone, title: "Back" },
      { type: "city.update", cityId: goneCity, name: "Back" },
      { type: "cost.update", costId: goneCost, amountMinor: 3 },
      { type: "leg.set", fromStopId: f.s1, toStopId: other.s2, mode: "walk" },
      {
        type: "cost.add",
        id: newId(),
        category: "food",
        phase: "in_trip",
        status: "paid",
        amountMinor: 1,
        currency: "JPY",
        paidBy: outsider.id,
      },
      { type: "cost.update", costId: f.cost, paidBy: outsider.id },
    ];
    for (const change of cases) {
      const reply = await h.change(alice, f.tripId, [change]);
      expect(reply.status, JSON.stringify(change)).toBe(404);
    }
    expect(await tripState(h.owner, f.tripId)).toEqual(before);
  });

  it("requests without a bearer stay 401", async () => {
    const f = await fixture();
    for (const [method, path] of [
      ["GET", "/v1/trips"],
      ["POST", "/v1/trips"],
      ["GET", `/v1/trips/${f.tripId}`],
      ["POST", `/v1/trips/${f.tripId}/changes`],
      ["GET", `/v1/trips/${f.tripId}/budget`],
      ["GET", `/v1/trips/${f.tripId}/bookings`],
      ["POST", "/v1/place-searches"],
      ["GET", `/v1/place-searches/${newId()}`],
    ] as const) {
      const reply = await h.call(null, method, path, method === "POST" ? {} : undefined);
      expect(reply.status, `${method} ${path}`).toBe(401);
    }
  });

  it("a viewer and a traveler can list the trip and read its itinerary and budget", async () => {
    const f = await fixture();
    for (const role of ["viewer", "traveler"]) {
      const member = await h.user();
      await h.addMember(f.tripId, member, role);
      const list = await h.list(member);
      expect(list.trips.map((t) => [t.id, t.role])).toEqual([[f.tripId, role]]);
      expect((await h.itinerary(member, f.tripId)).trip.role).toBe(role);
      expect((await h.budget(member, f.tripId)).homeCurrency).toBe("PHP");
    }
  });
});
