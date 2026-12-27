import type { BudgetSummary } from "@whenture/contracts";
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

/* AC10: working budget. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

type Plan = { tripId: string; activity: string; food: string };

/**
 * A PHP-home trip with two members, a `per_person` 3,000 JPY activity stop and a `per_group`
 * 1,200 PHP food stop.
 */
async function plan(): Promise<Plan> {
  const tripId = await h.createTrip(alice, tokyoKyoto());
  const second = await h.user();
  await h.addMember(tripId, second, "traveler");
  const activity = newId();
  const food = newId();
  await h.apply(alice, tripId, [
    stopAdd({
      id: activity,
      kind: "activity",
      title: "Tea ceremony",
      costInput: { amountMinor: 3000, currency: "JPY", basis: "per_person" },
    }),
    stopAdd({
      id: food,
      afterStopId: activity,
      kind: "food",
      title: "Ramen",
      costInput: { amountMinor: 1200, currency: "PHP", basis: "per_group" },
    }),
  ]);
  return { tripId, activity, food };
}

function cost(fields: Record<string, unknown>) {
  return {
    type: "cost.add",
    id: newId(),
    category: "food",
    phase: "in_trip",
    status: "paid",
    amountMinor: 1000,
    currency: "PHP",
    ...fields,
  };
}

function category(summary: BudgetSummary, name: string) {
  return summary.categories.find((c) => c.category === name);
}

async function rowText(table: string, id: string): Promise<string> {
  const [row] = await h.owner.unsafe<{ t: string }[]>(
    `SELECT t::text AS t FROM app.${table} t WHERE id = $1`,
    [id],
  );
  return row?.t ?? "";
}

describe("working budget", () => {
  it("with 2 members a per_person stop counts per member and a per_group stop counts once", async () => {
    const { tripId } = await plan();
    const summary = await h.budget(alice, tripId);
    expect(summary.homeCurrency).toBe("PHP");
    expect(category(summary, "activities")?.estimate).toEqual([
      { currency: "JPY", amountMinor: 6000 },
    ]);
    expect(category(summary, "food")?.estimate).toEqual([{ currency: "PHP", amountMinor: 1200 }]);
    // JPY and PHP stay apart; the PHP total leaves JPY unconverted and is marked incomplete.
    expect(summary.projected).toEqual({
      currency: "PHP",
      amountMinor: 1200,
      unconverted: [{ currency: "JPY", amountMinor: 6000 }],
      incomplete: true,
    });
    expect(summary.baseline).toBeNull();
  });

  it("a paid keyed cost replaces the estimate; a cancelled one does not", async () => {
    const { tripId, food } = await plan();
    await h.apply(alice, tripId, [
      cost({ status: "cancelled", amountMinor: 900, estimateKey: `stop:${food}` }),
    ]);
    let foodRow = category(await h.budget(alice, tripId), "food");
    expect(foodRow?.actual).toEqual([]);
    expect(foodRow?.projected).toEqual([{ currency: "PHP", amountMinor: 1200 }]);
    await h.apply(alice, tripId, [
      cost({ status: "paid", amountMinor: 1000, estimateKey: `stop:${food}` }),
    ]);
    foodRow = category(await h.budget(alice, tripId), "food");
    expect(foodRow?.actual).toEqual([{ currency: "PHP", amountMinor: 1000 }]);
    expect(foodRow?.projected).toEqual([{ currency: "PHP", amountMinor: 1000 }]);
  });

  it("a booked_unpaid keyed cost replaces the estimate; a refunded one counts zero and keeps it", async () => {
    const { tripId, food, activity } = await plan();
    await h.apply(alice, tripId, [
      cost({ status: "refunded", amountMinor: 800, estimateKey: `stop:${food}` }),
      cost({
        category: "activities",
        status: "booked_unpaid",
        amountMinor: 5000,
        currency: "JPY",
        estimateKey: `stop:${activity}`,
      }),
    ]);
    const summary = await h.budget(alice, tripId);
    expect(category(summary, "food")?.actual).toEqual([]);
    expect(category(summary, "food")?.projected).toEqual([{ currency: "PHP", amountMinor: 1200 }]);
    expect(category(summary, "activities")?.actual).toEqual([
      { currency: "JPY", amountMinor: 5000 },
    ]);
    expect(category(summary, "activities")?.projected).toEqual([
      { currency: "JPY", amountMinor: 5000 },
    ]);
  });

  it("unplanned booked_unpaid and paid items count; refunded and cancelled count zero", async () => {
    const { tripId } = await plan();
    await h.apply(alice, tripId, [
      cost({ category: "transport", status: "booked_unpaid", amountMinor: 500 }),
      cost({ category: "transport", status: "paid", amountMinor: 700 }),
      cost({ category: "transport", status: "refunded", amountMinor: 300 }),
      cost({ category: "transport", status: "cancelled", amountMinor: 200 }),
    ]);
    const summary = await h.budget(alice, tripId);
    expect(category(summary, "transport")).toEqual({
      category: "transport",
      estimate: [],
      actual: [{ currency: "PHP", amountMinor: 1200 }],
      projected: [{ currency: "PHP", amountMinor: 1200 }],
    });
    expect(summary.projected.amountMinor).toBe(2400);
  });

  it("budget.lock writes one snapshot that later changes and a second lock leave as it was", async () => {
    const { tripId, food } = await plan();
    await h.apply(alice, tripId, [{ type: "budget.lock" }]);
    const snapshots = () =>
      h.owner<{ id: string }[]>`
        SELECT id FROM app.estimate_snapshot WHERE trip_id = ${tripId} ORDER BY created_at, id`;
    const [first] = await snapshots();
    expect(await snapshots()).toHaveLength(1);
    const [budgetRow] = await h.owner<
      { snapshot_id: string; amount_minor: string; currency: string }[]
    >`
      SELECT snapshot_id, amount_minor::text, currency FROM app.budget WHERE trip_id = ${tripId}`;
    expect(budgetRow).toEqual({ snapshot_id: first?.id, amount_minor: "1200", currency: "PHP" });
    const locked = await h.budget(alice, tripId);
    expect(locked.baseline).toMatchObject({
      snapshotId: first?.id,
      total: {
        currency: "PHP",
        amountMinor: 1200,
        unconverted: [{ currency: "JPY", amountMinor: 6000 }],
        incomplete: true,
      },
      lockedBy: alice.id,
    });
    const firstText = await rowText("estimate_snapshot", first?.id ?? "");

    await h.apply(alice, tripId, [
      {
        type: "stop.update",
        stopId: food,
        costInput: { amountMinor: 9999, currency: "PHP", basis: "per_group" },
      },
      cost({ category: "transport", amountMinor: 4000 }),
      { type: "trip.update", title: "Changed" },
    ]);
    const later = await h.budget(alice, tripId);
    expect(later.baseline).toEqual(locked.baseline);
    expect(later.projected.amountMinor).not.toBe(locked.projected.amountMinor);

    await h.apply(alice, tripId, [{ type: "budget.lock" }]);
    const all = await snapshots();
    expect(all).toHaveLength(2);
    const second = all[1]?.id;
    expect(second).not.toBe(first?.id);
    const [moved] = await h.owner<{ snapshot_id: string }[]>`
      SELECT snapshot_id FROM app.budget WHERE trip_id = ${tripId}`;
    expect(moved?.snapshot_id).toBe(second);
    expect(await rowText("estimate_snapshot", first?.id ?? "")).toBe(firstText);
    expect((await h.budget(alice, tripId)).baseline?.total.amountMinor).toBe(9999);
  });

  it("lockedAt is budget.created_at of the current lock; a relock refreshes it and a trip change does not", async () => {
    const { tripId } = await plan();
    const createdAt = async () => {
      const [row] = await h.owner<{ at: Date }[]>`
        SELECT created_at AS at FROM app.budget WHERE trip_id = ${tripId}`;
      if (row === undefined) throw new Error("no budget row");
      return row.at.toISOString();
    };
    await h.apply(alice, tripId, [{ type: "budget.lock" }]);
    const first = await createdAt();
    expect((await h.budget(alice, tripId)).baseline?.lockedAt).toBe(first);

    // The first lock happened an hour ago; relock now.
    await h.owner`UPDATE app.budget SET created_at = created_at - interval '1 hour'
                   WHERE trip_id = ${tripId}`;
    const earlier = await createdAt();
    expect((await h.budget(alice, tripId)).baseline?.lockedAt).toBe(earlier);
    await h.apply(alice, tripId, [{ type: "budget.lock" }]);
    const relocked = await createdAt();
    expect(Date.parse(relocked)).toBeGreaterThan(Date.parse(earlier));
    expect((await h.budget(alice, tripId)).baseline?.lockedAt).toBe(relocked);

    await h.apply(alice, tripId, [{ type: "trip.update", title: "Changed after the lock" }]);
    expect(await createdAt()).toBe(relocked);
    expect((await h.budget(alice, tripId)).baseline?.lockedAt).toBe(relocked);
  });

  it("updating a manual cost recalculates; removing it soft-deletes it and restores the estimate", async () => {
    const { tripId, food } = await plan();
    const id = newId();
    await h.apply(alice, tripId, [
      cost({ id, status: "booked_unpaid", amountMinor: 1500, estimateKey: `stop:${food}` }),
    ]);
    expect(category(await h.budget(alice, tripId), "food")?.projected).toEqual([
      { currency: "PHP", amountMinor: 1500 },
    ]);
    await h.apply(alice, tripId, [{ type: "cost.update", costId: id, amountMinor: 1700 }]);
    expect(category(await h.budget(alice, tripId), "food")?.projected).toEqual([
      { currency: "PHP", amountMinor: 1700 },
    ]);
    await h.apply(alice, tripId, [{ type: "cost.remove", costId: id }]);
    const [row] = await h.owner<{ gone: boolean }[]>`
      SELECT deleted_at IS NOT NULL AS gone FROM app.cost_item WHERE id = ${id}`;
    expect(row?.gone).toBe(true);
    const foodRow = category(await h.budget(alice, tripId), "food");
    expect(foodRow?.actual).toEqual([]);
    expect(foodRow?.projected).toEqual([{ currency: "PHP", amountMinor: 1200 }]);
  });

  it("cost.update and cost.remove on a non-manual cost are 409 and change nothing", async () => {
    const { tripId } = await plan();
    const id = newId();
    await h.owner`
      INSERT INTO app.cost_item (id, trip_id, category, phase, status, amount_minor, currency, source, source_id)
      VALUES (${id}, ${tripId}, 'hotels', 'pre_trip', 'paid', 25000, 'PHP', 'booking', ${`booking-${id}`})`;
    const before = await tripState(h.owner, tripId);
    const row = await rowText("cost_item", id);
    const summary = await h.budget(alice, tripId);
    for (const change of [
      { type: "cost.update", costId: id, amountMinor: 1 },
      { type: "cost.remove", costId: id },
    ]) {
      const reply = await h.change(alice, tripId, [change]);
      expect(reply.status).toBe(409);
      expect(reply.body.code).toBe("conflict");
    }
    expect(await rowText("cost_item", id)).toBe(row);
    expect(await h.budget(alice, tripId)).toEqual(summary);
    expect(await tripState(h.owner, tripId)).toEqual(before);
  });

  it("changing the home currency after locking keeps the baseline's amount, currency and subtotals", async () => {
    const { tripId } = await plan();
    await h.apply(alice, tripId, [{ type: "budget.lock" }]);
    const locked = await h.budget(alice, tripId);
    await h.apply(alice, tripId, [{ type: "trip.update", homeCurrency: "JPY" }]);
    const after = await h.budget(alice, tripId);
    expect(after.homeCurrency).toBe("JPY");
    expect(after.projected).toMatchObject({ currency: "JPY", amountMinor: 6000 });
    expect(after.baseline).toEqual(locked.baseline);
    expect(after.baseline?.total).toEqual({
      currency: "PHP",
      amountMinor: 1200,
      unconverted: [{ currency: "JPY", amountMinor: 6000 }],
      incomplete: true,
    });
  });

  it("a float amount or a lower-case currency is 400; another trip's estimateKey or stopId is 404", async () => {
    const { tripId } = await plan();
    const other = await plan();
    const before = await tripState(h.owner, tripId);
    const bad: [unknown, number][] = [
      [cost({ amountMinor: 12.5 }), 400],
      [cost({ currency: "php" }), 400],
      [stopAdd({ costInput: { amountMinor: 10.5, currency: "PHP", basis: "per_group" } }), 400],
      [stopAdd({ costInput: { amountMinor: 10, currency: "php", basis: "per_group" } }), 400],
      [cost({ estimateKey: `stop:${other.food}` }), 404],
      [cost({ stopId: other.food }), 404],
    ];
    for (const [change, status] of bad) {
      const reply = await h.change(alice, tripId, [change]);
      expect(reply.status, JSON.stringify(change)).toBe(status);
    }
    expect(await tripState(h.owner, tripId)).toEqual(before);
  });
  describe("figures beyond the safe-integer contract", () => {
    const NEAR = Number.MAX_SAFE_INTEGER - 1_000_000;

    /** A non-manual PHP cost written as the owner, so it skips the request cap. */
    async function bookedCost(tripId: string, amountMinor: number): Promise<string> {
      const id = newId();
      await h.owner`
        INSERT INTO app.cost_item (id, trip_id, category, phase, status, amount_minor, currency, source, source_id)
        VALUES (${id}, ${tripId}, 'hotels', 'pre_trip', 'paid', ${amountMinor}, 'PHP', 'booking', ${`booking-${id}`})`;
      return id;
    }

    async function snapshots(tripId: string): Promise<number> {
      const [row] = await h.owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM app.estimate_snapshot WHERE trip_id = ${tripId}`;
      return row?.n ?? 0;
    }

    it("an amount over 10^12 minor units is 400 and writes nothing", async () => {
      const { tripId } = await plan();
      const before = await tripState(h.owner, tripId);
      for (const change of [
        cost({ amountMinor: 1_000_000_000_001 }),
        cost({ amountMinor: Number.MAX_SAFE_INTEGER }),
        stopAdd({
          costInput: { amountMinor: 1_000_000_000_001, currency: "PHP", basis: "per_person" },
        }),
      ]) {
        const reply = await h.change(alice, tripId, [change]);
        expect(reply.status, JSON.stringify(change)).toBe(400);
      }
      expect(await tripState(h.owner, tripId)).toEqual(before);
    });

    it("a cost.add whose sum would pass the largest safe integer is 409 and rolls back", async () => {
      const { tripId } = await plan();
      await bookedCost(tripId, NEAR);
      const before = await tripState(h.owner, tripId);
      const summary = await h.budget(alice, tripId);
      const reply = await h.change(alice, tripId, [
        cost({ category: "hotels", amountMinor: 1_000 }),
        cost({ category: "hotels", amountMinor: 1_000_000 }),
      ]);
      expect(reply.status).toBe(409);
      expect(reply.body.code).toBe("conflict");
      expect(await tripState(h.owner, tripId)).toEqual(before);
      expect(await h.budget(alice, tripId)).toEqual(summary);
    });

    it("a per_person stop whose product pushes the sum past it is 409 and rolls back", async () => {
      const { tripId } = await plan();
      await bookedCost(tripId, Number.MAX_SAFE_INTEGER - 1_500_000_000_000);
      const before = await tripState(h.owner, tripId);
      // 800,000,000,000 per person times 2 members is 1.6 * 10^12, past the 1.5 * 10^12 left.
      const reply = await h.change(alice, tripId, [
        stopAdd({
          kind: "activity",
          costInput: { amountMinor: 800_000_000_000, currency: "PHP", basis: "per_person" },
        }),
      ]);
      expect(reply.status).toBe(409);
      expect(reply.body.code).toBe("conflict");
      expect(await tripState(h.owner, tripId)).toEqual(before);
      const fits = await h.change(alice, tripId, [
        stopAdd({
          kind: "activity",
          costInput: { amountMinor: 700_000_000_000, currency: "PHP", basis: "per_person" },
        }),
      ]);
      expect(fits.status).toBe(200);
      expect((await h.budget(alice, tripId)).projected.amountMinor).toBe(
        Number.MAX_SAFE_INTEGER - 1_500_000_000_000 + 1_400_000_000_000 + 1_200,
      );
    });

    it("budget.lock over a per_person product past it is 409 and writes no snapshot or budget row", async () => {
      // 2^52 per person times 2 members is 2^53, one past the largest safe integer.
      const { tripId, food } = await plan();
      await h.owner`
        UPDATE app.stop
           SET cost_input = ${h.owner.json({ amountMinor: 2 ** 52, currency: "PHP", basis: "per_person" })}
         WHERE id = ${food}`;
      const extra = newId();
      await h.apply(alice, tripId, [{ type: "trip.update", title: "Still writable" }]);
      const before = await tripState(h.owner, tripId);
      const reply = await h.change(alice, tripId, [
        { type: "budget.lock" },
        stopAdd({ id: extra, title: "unused" }),
      ]);
      expect(reply.status).toBe(409);
      expect(reply.body.code).toBe("conflict");
      expect(await tripState(h.owner, tripId)).toEqual(before);
      expect(await snapshots(tripId)).toBe(0);
      const [budget] = await h.owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM app.budget WHERE trip_id = ${tripId}`;
      expect(budget?.n).toBe(0);
    });

    it("a budget read over stored figures past it is 409, never a 500", async () => {
      const { tripId } = await plan();
      await bookedCost(tripId, Number.MAX_SAFE_INTEGER);
      await bookedCost(tripId, 1);
      const reply = await h.call(alice, "GET", `/v1/trips/${tripId}/budget`);
      expect(reply.status).toBe(409);
      expect(reply.body.code).toBe("conflict");
    });
  });
});
