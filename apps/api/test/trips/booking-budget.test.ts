import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BookingTypeName,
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

/* STU-932: AC7 a confirmed price replaces the estimate once, AC8 the cost row is the booking's
 * own. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

const php = (amountMinor: number, basis = "per_group") => ({ amountMinor, currency: "PHP", basis });
const price = (amountMinor: number, currency = "PHP") => ({ amountMinor, currency });
const update = (bookingId: string, fields: Record<string, unknown>) => ({
  type: "booking.update",
  bookingId,
  ...fields,
});
const flightStop = (id: string, costInput: unknown) => stopAdd({ id, kind: "flight", costInput });

type CostRow = Record<string, unknown> & { id: string; deleted_at: string | null };

/** The cost rows whose key is the booking's, in any trip, removed ones included. */
async function bookingCosts(bookingId: string): Promise<CostRow[]> {
  const found = await h.owner<{ row: CostRow }[]>`
    SELECT to_jsonb(c) AS row FROM app.cost_item c
     WHERE source = 'booking' AND source_id = ${bookingId.toLowerCase()}`;
  return found.map((r) => r.row);
}

async function onlyCost(bookingId: string): Promise<CostRow> {
  const found = await bookingCosts(bookingId);
  expect(found).toHaveLength(1);
  return found[0] as CostRow;
}

/** The trip AC7 describes, with its booking still pending. */
async function plan() {
  const tripId = await h.createTrip(alice, tokyoKyoto());
  await h.addMember(tripId, await h.user(), "traveler");
  const group = newId();
  const person = newId();
  const unlinked = newId();
  const id = newId();
  await h.apply(alice, tripId, [
    flightStop(group, php(2_000_001)),
    flightStop(person, php(1_250_001, "per_person")),
    flightStop(unlinked, php(300_007)),
    {
      type: "cost.add",
      id: newId(),
      category: "food",
      phase: "in_trip",
      status: "paid",
      ...price(10_003),
    },
    bookingAdd("flight", {
      id: id.toUpperCase(),
      price: price(4_100_001),
      stopIds: [group, person],
    }),
  ]);
  const total = async () => (await h.budget(alice, tripId)).projected;
  return { tripId, id, group, person, total };
}

const complete = (amountMinor: number) => ({
  currency: "PHP",
  amountMinor,
  unconverted: [],
  incomplete: false,
});

describe("a confirmed price replaces the estimate once", () => {
  it("counts the price instead of both linked estimates, and nothing while pending", async () => {
    const { tripId, id, total } = await plan();
    const flights = async () =>
      (await h.budget(alice, tripId)).categories.find((c) => c.category === "flights");
    expect(await total()).toEqual(complete(4_810_013));
    expect(await bookingCosts(id)).toEqual([]);

    await h.apply(alice, tripId, [update(id, { status: "confirmed" })]);
    expect(await total()).toEqual(complete(4_410_011));
    expect(await flights()).toEqual({
      category: "flights",
      estimate: [price(4_800_010)],
      actual: [price(4_100_001)],
      projected: [price(4_400_008)],
    });

    await h.apply(alice, tripId, [update(id, { price: price(3_999_999) })]);
    expect(await total()).toEqual(complete(4_310_009));
    await h.apply(alice, tripId, [update(id, { price: price(0) })]);
    expect(await total()).toEqual(complete(310_010));

    await h.apply(alice, tripId, [update(id, { price: price(120_001, "JPY") })]);
    expect(await total()).toEqual({
      currency: "PHP",
      amountMinor: 310_010,
      unconverted: [price(120_001, "JPY")],
      incomplete: true,
    });
    expect(await bookingCosts(id)).toHaveLength(1);
  });

  it.each([
    ["un-confirming", { type: "booking.update", status: "pending_confirm" }],
    ["cancelling", { type: "booking.update", status: "cancelled" }],
    ["clearing the price", { type: "booking.update", price: null }],
    ["removing", { type: "booking.remove" }],
  ])("%s brings the estimates back", async (_what, change) => {
    const { tripId, id, total } = await plan();
    await h.apply(alice, tripId, [update(id, { status: "confirmed" })]);
    expect(await total()).toEqual(complete(4_410_011));
    await h.apply(alice, tripId, [{ ...change, bookingId: id }]);
    expect(await total()).toEqual(complete(4_810_013));
    expect((await onlyCost(id)).deleted_at).not.toBeNull();
  });

  it("paid changes the cost's status and no total; a saved baseline does not change", async () => {
    const { tripId, id, total } = await plan();
    await h.apply(alice, tripId, [{ type: "budget.lock" }]);
    const { baseline } = await h.budget(alice, tripId);
    expect(baseline?.total.amountMinor).toBe(4_800_010);
    await h.apply(alice, tripId, [update(id, { status: "confirmed" })]);
    for (const [paid, status] of [
      [true, "paid"],
      [false, "booked_unpaid"],
    ] as const) {
      await h.apply(alice, tripId, [update(id, { paid })]);
      expect((await onlyCost(id)).status).toBe(status);
      expect(await total()).toEqual(complete(4_410_011));
    }
    expect((await h.budget(alice, tripId)).baseline).toEqual(baseline);
  });
});

describe("the cost row is the booking's own", () => {
  it.each([
    ["flight", "flights", "pre_trip"],
    ["hotel", "hotels", "pre_trip"],
    ["train", "transport", "in_trip"],
    ["restaurant", "food", "in_trip"],
    ["activity", "activities", "in_trip"],
    ["other", "other", "in_trip"],
  ] as [BookingTypeName, string, string][])(
    "a %s costs under %s, %s, and keeps its row when it stops and starts counting",
    async (type, category, phase) => {
      const tripId = await h.createTrip(alice, tokyoKyoto());
      const id = newId();
      await h.apply(alice, tripId, [
        bookingAdd(type, {
          id: id.toUpperCase(),
          status: "confirmed",
          price: price(700_001, "JPY"),
        }),
      ]);
      const cost = await onlyCost(id);
      expect(cost).toMatchObject({
        trip_id: tripId,
        source: "booking",
        source_id: id,
        category,
        phase,
        status: "booked_unpaid",
        amount_minor: 700_001,
        currency: "JPY",
        estimate_key: null,
        deleted_at: null,
      });

      const costChanges = [
        { type: "cost.update", costId: cost.id, amountMinor: 1 },
        { type: "cost.remove", costId: cost.id },
      ];
      for (const change of costChanges) await expectRefused(h, alice, tripId, [change], 409);
      await h.apply(alice, tripId, [update(id, { status: "pending_confirm" })]);
      expect((await onlyCost(id)).deleted_at).not.toBeNull();
      for (const change of costChanges) await expectRefused(h, alice, tripId, [change], 404);

      await h.apply(alice, tripId, [update(id, { status: "confirmed", price: price(5) })]);
      expect(await onlyCost(id)).toMatchObject({
        id: cost.id,
        deleted_at: null,
        amount_minor: 5,
        currency: "PHP",
      });
    },
  );

  it("a key already taken by another trip's cost is 409 and changes neither trip", async () => {
    const { tripId, id } = await plan();
    const other = await h.createTrip(alice, tokyoKyoto());
    const take = (deleted: boolean) => h.owner`
      INSERT INTO app.cost_item (trip_id, category, phase, status, amount_minor, currency, source,
                                 source_id, deleted_at)
      VALUES (${other}, 'other', 'in_trip', 'paid', 7, 'PHP', 'booking', ${id},
              ${deleted ? new Date() : null})`;
    for (const deleted of [false, true]) {
      await h.owner`DELETE FROM app.cost_item WHERE source = 'booking' AND source_id = ${id}`;
      await take(deleted);
      await expectRefused(h, alice, tripId, [update(id, { status: "confirmed" })], 409, [
        tripId,
        other,
      ]);
      // A change that needs no cost leaves the other trip's row alone and goes through.
      const before = await tripState(h.owner, other);
      await h.apply(alice, tripId, [update(id, { note: "Still pending" })]);
      expect(await tripState(h.owner, other)).toEqual(before);
    }
    await h.apply(alice, tripId, [{ type: "booking.remove", bookingId: id }]);
    expect((await onlyCost(id)).trip_id).toBe(other);
  });

  it("only this trip's live confirmed booking replaces an estimate", async () => {
    const { tripId, id, group, person, total } = await plan();
    const owned = async (sourceId: string) => {
      await h.owner`
        INSERT INTO app.cost_item (trip_id, category, phase, status, amount_minor, currency, source, source_id)
        VALUES (${tripId}, 'flights', 'pre_trip', 'paid', 1, 'PHP', 'booking', ${sourceId})`;
    };
    // No booking has this id: the cost counts and replaces nothing.
    await owned(randomUUID());
    expect(await total()).toEqual(complete(4_810_014));

    // Another trip's booking, with this trip's stop pointing at it.
    const otherTrip = await h.createTrip(alice, tokyoKyoto());
    const foreign = bookingAdd("flight", { status: "confirmed" });
    await h.apply(alice, otherTrip, [foreign]);
    await owned(foreign.id);
    await h.owner`UPDATE app.stop SET booking_id = ${foreign.id} WHERE id = ${group}`;
    expect(await total()).toEqual(complete(4_810_015));
    await h.owner`UPDATE app.stop SET booking_id = ${id} WHERE id = ${group}`;

    // This trip's own booking, linked to both stops, but pending and then removed.
    await owned(id);
    expect(await total()).toEqual(complete(4_810_016));
    await h.owner`UPDATE app.booking SET status = 'confirmed', deleted_at = now() WHERE id = ${id}`;
    expect(await total()).toEqual(complete(4_810_016));
    // Live and confirmed: both estimates go.
    await h.owner`UPDATE app.booking SET deleted_at = NULL WHERE id = ${id}`;
    expect(await total()).toEqual(complete(4_810_016 - 4_500_003));
    // Its cost does not count: they come back.
    await h.owner`UPDATE app.cost_item SET status = 'refunded' WHERE source_id = ${id}`;
    expect(await total()).toEqual(complete(4_810_015));
    // The stop list of the read keeps to the trip as well.
    const foreignStop = stopAdd();
    await h.apply(alice, otherTrip, [foreignStop]);
    await h.owner`UPDATE app.stop SET booking_id = ${id} WHERE id = ${foreignStop.id}`;
    expect((await h.bookings(alice, tripId))[0]?.stopIds).toEqual([group, person].sort());
  });

  it("a manual cost with a linked stop's key still replaces that estimate once the booking is gone", async () => {
    const { tripId, id, group, total } = await plan();
    await h.apply(alice, tripId, [
      update(id, { status: "confirmed" }),
      {
        type: "cost.add",
        id: newId(),
        category: "flights",
        phase: "pre_trip",
        status: "paid",
        estimateKey: `stop:${group}`,
        ...price(1_900_000),
      },
    ]);
    expect(await total()).toEqual(complete(4_410_011 + 1_900_000));
    await h.apply(alice, tripId, [{ type: "booking.remove", bookingId: id }]);
    expect(await total()).toEqual(complete(4_810_013 - 2_000_001 + 1_900_000));
  });

  it("refuses with 409 a booking change that leaves a figure beyond a safe integer", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    await h.owner`
      INSERT INTO app.cost_item (trip_id, category, phase, status, amount_minor, currency, source, source_id)
      VALUES (${tripId}, 'flights', 'pre_trip', 'paid', ${Number.MAX_SAFE_INTEGER - 1_000_001},
              'PHP', 'manual', ${randomUUID()})`;
    const stop = newId();
    await h.apply(alice, tripId, [flightStop(stop, php(600_001))]);
    const add = (amountMinor: number, id: string) =>
      bookingAdd("flight", {
        id,
        status: "confirmed",
        price: price(amountMinor),
        stopIds: [stop],
      });
    const id = newId();
    await expectRefused(h, alice, tripId, [add(1_000_002, id)], 409);
    await h.apply(alice, tripId, [add(1_000_001, id)]);
    await expectRefused(h, alice, tripId, [update(id, { price: price(1_000_002) })], 409);
    // On its own this stop's estimate would not fit; linked in the same batch it is replaced.
    const second = newId();
    const addSecond = flightStop(second, php(2_000_001));
    await expectRefused(h, alice, tripId, [addSecond], 409);
    await h.apply(alice, tripId, [addSecond, update(id, { stopIds: [stop, second] })]);
    expect((await h.budget(alice, tripId)).projected.amountMinor).toBe(Number.MAX_SAFE_INTEGER);
    await expectRefused(h, alice, tripId, [{ type: "booking.remove", bookingId: id }], 409);
  });
});
