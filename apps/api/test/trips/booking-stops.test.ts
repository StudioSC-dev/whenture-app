import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bookingAdd,
  expectRefused,
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tokyoKyoto,
  tripState,
} from "./harness.ts";

/* STU-932 AC6: linked stops. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

type StopRow = Record<string, unknown> & { booking_id: string | null; version: number };

/** Every column of a stop as stored, removed or not. */
async function stopRow(id: string): Promise<StopRow> {
  const [row] = await h.owner<{ row: StopRow }[]>`
    SELECT to_jsonb(s) AS row FROM app.stop s WHERE id = ${id}`;
  if (row === undefined) throw new Error("no stop row");
  return row.row;
}

async function plan() {
  const tripId = await h.createTrip(alice, tokyoKyoto());
  const [a, b, c] = [newId(), newId(), newId()] as [string, string, string];
  await h.apply(alice, tripId, [
    stopAdd({ id: a, fixedStartLocal: "09:30", tz: "America/New_York", note: "Mine" }),
    stopAdd({ id: b, afterStopId: a }),
    stopAdd({ id: c, afterStopId: b }),
  ]);
  return { tripId, a, b, c };
}

const update = (bookingId: string, fields: Record<string, unknown>) => ({
  type: "booking.update",
  bookingId,
  ...fields,
});

/** A booking linked to stops a and b, confirmed and priced. */
async function linked() {
  const p = await plan();
  const add = bookingAdd("flight", {
    status: "confirmed",
    price: { amountMinor: 1000, currency: "PHP" },
    stopIds: [p.a, p.b],
  });
  await h.apply(alice, p.tripId, [add]);
  return { ...p, id: add.id };
}

const stopIdsOf = async (tripId: string, id: string) =>
  (await h.bookings(alice, tripId)).find((b) => b.id === id)?.stopIds;

describe("linked stops", () => {
  it("linking changes only booking_id, version and updated_at; the same list again changes nothing", async () => {
    const { tripId, a, b, c } = await plan();
    const before = { a: await stopRow(a), b: await stopRow(b), c: await stopRow(c) };
    const add = bookingAdd("flight", { stopIds: [a, b.toUpperCase(), a.toUpperCase(), b] });
    await h.apply(alice, tripId, [add]);
    for (const [key, id] of [
      ["a", a],
      ["b", b],
    ] as const) {
      const after = await stopRow(id);
      expect(after).toEqual({
        ...before[key],
        booking_id: add.id,
        version: before[key].version + 1,
        updated_at: after.updated_at,
      });
      expect(Date.parse(String(after.updated_at))).toBeGreaterThan(
        Date.parse(String(before[key].updated_at)),
      );
    }
    expect(await stopRow(c)).toEqual(before.c);
    expect(await stopIdsOf(tripId, add.id)).toEqual([a, b].sort());

    const stops = (await tripState(h.owner, tripId)).stop_rows;
    await h.apply(alice, tripId, [update(add.id, { stopIds: [b, a.toUpperCase()] })]);
    expect((await tripState(h.owner, tripId)).stop_rows).toBe(stops);
  });

  it("leaving a stop out unlinks only that one, and an empty list unlinks the rest", async () => {
    const { tripId, a, b, c, id } = await linked();
    const before = { a: await stopRow(a), b: await stopRow(b), c: await stopRow(c) };
    await h.apply(alice, tripId, [update(id, { stopIds: [b] })]);
    expect(await stopRow(a)).toMatchObject({ booking_id: null, version: before.a.version + 1 });
    expect(await stopRow(b)).toEqual(before.b);
    expect(await stopRow(c)).toEqual(before.c);
    await h.apply(alice, tripId, [update(id, { stopIds: [] })]);
    expect((await stopRow(b)).booking_id).toBeNull();
    expect(await stopIdsOf(tripId, id)).toEqual([]);
  });

  it("a stop with another booking is 409; a removed, foreign or unknown one is 404", async () => {
    const { tripId, a, c, id } = await linked();
    const other = await plan();
    const gone = newId();
    await h.apply(alice, tripId, [stopAdd({ id: gone }), { type: "stop.remove", stopId: gone }]);
    const second = bookingAdd();
    await h.apply(alice, tripId, [second]);
    const trips = [tripId, other.tripId];
    const cases: [string[], number][] = [
      [[a], 409],
      [[c, a.toUpperCase()], 409],
      [[gone], 404],
      [[other.a], 404],
      [[c, newId()], 404],
    ];
    for (const [stopIds, status] of cases) {
      await expectRefused(h, alice, tripId, [bookingAdd("other", { stopIds })], status, trips);
      await expectRefused(h, alice, tripId, [update(second.id, { stopIds })], status, trips);
    }
    expect(await stopIdsOf(tripId, id)).toContain(a);
  });

  it("after a linked stop is removed it is not listed, and the booking and its cost are unchanged", async () => {
    const { tripId, a, b, id } = await linked();
    const before = await tripState(h.owner, tripId);
    await h.apply(alice, tripId, [{ type: "stop.remove", stopId: a }]);
    const after = await tripState(h.owner, tripId);
    expect(await stopIdsOf(tripId, id)).toEqual([b]);
    expect(after.booking_rows).toBe(before.booking_rows);
    expect(after.cost_rows).toBe(before.cost_rows);
    expect(after.live_costs).toBe(1);
  });

  it.each([
    ["cancelling", { type: "booking.update", status: "cancelled" }],
    ["removing", { type: "booking.remove" }],
  ])("%s clears every link, the removed stop's included", async (_what, change) => {
    const { tripId, a, b, c, id } = await linked();
    await h.apply(alice, tripId, [{ type: "stop.remove", stopId: a }]);
    // Another trip's stop that points at this booking is not the booking's to change.
    const foreign = (await plan()).a;
    await h.owner`UPDATE app.stop SET booking_id = ${id} WHERE id = ${foreign}`;
    const foreignBefore = await stopRow(foreign);
    const before = { a: await stopRow(a), b: await stopRow(b), c: await stopRow(c) };
    expect(before.a.booking_id).toBe(id);
    await h.apply(alice, tripId, [{ ...change, bookingId: id }]);
    const left = await h.owner`SELECT id FROM app.stop
                                WHERE booking_id = ${id} AND trip_id = ${tripId}`;
    expect(left).toHaveLength(0);
    expect(await stopRow(foreign)).toEqual(foreignBefore);
    for (const [key, stopId] of [
      ["a", a],
      ["b", b],
    ] as const) {
      const after = await stopRow(stopId);
      expect(after).toEqual({
        ...before[key],
        booking_id: null,
        version: before[key].version + 1,
        updated_at: after.updated_at,
      });
    }
    expect(await stopRow(c)).toEqual(before.c);
  });

  it("a cancelled booking takes an empty list only, and starts with no links when it comes back", async () => {
    const { tripId, a, b, id } = await linked();
    await h.apply(alice, tripId, [update(id, { status: "cancelled" })]);
    await expectRefused(h, alice, tripId, [update(id, { stopIds: [a] })], 409);
    await h.apply(alice, tripId, [update(id, { stopIds: [] })]);
    await h.apply(alice, tripId, [update(id, { status: "confirmed" })]);
    expect(await stopIdsOf(tripId, id)).toEqual([]);
    // Cancelling with a list in the same change is refused; with an empty one it is fine.
    await expectRefused(h, alice, tripId, [update(id, { status: "cancelled", stopIds: [a] })], 409);
    await h.apply(alice, tripId, [update(id, { status: "cancelled", stopIds: [] })]);
    await h.apply(alice, tripId, [update(id, { status: "confirmed", stopIds: [b, a] })]);
    expect(await stopIdsOf(tripId, id)).toEqual([a, b].sort());
  });
});
