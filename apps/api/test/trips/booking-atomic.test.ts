import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bookingAdd,
  dataQueries,
  type Harness,
  harness,
  keyCount,
  newId,
  newKey,
  stopAdd,
  type TestUser,
  tokyoKyoto,
  tripState,
} from "./harness.ts";

/* STU-932 AC10: all or nothing, and once. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

describe("all or nothing, and once", () => {
  it("a batch that fails at its last write leaves no trace; retried and replayed it applies once", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const stop = stopAdd({ id: newId() });
    await h.apply(alice, tripId, [stop]);
    const changes = [
      { type: "trip.update", title: "Booked" },
      bookingAdd("flight", {
        status: "confirmed",
        price: { amountMinor: 100, currency: "PHP" },
        stopIds: [stop.id],
      }),
    ];
    const key = newKey();
    const before = await tripState(h.owner, tripId);
    const keys = await keyCount(h.owner, alice.id);

    const name = `booking_atomic_${tripId.replaceAll("-", "")}`;
    await h.owner.unsafe(`
      CREATE FUNCTION app.${name}() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'no cost today'; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON app.cost_item FOR EACH ROW
        WHEN (NEW.trip_id = '${tripId}') EXECUTE FUNCTION app.${name}();`);
    try {
      h.resetQueries();
      const failed = await h.change(alice, tripId, changes, key);
      expect(failed.status).toBe(500);
      const sent = dataQueries(h.queries);
      const at = (pattern: RegExp) => sent.findIndex((q) => pattern.test(q));
      const title = at(/UPDATE app\.trip\s+SET title/);
      const cost = at(/INSERT INTO app\.cost_item/);
      expect(title).toBeGreaterThan(-1);
      expect(at(/INSERT INTO app\.booking/)).toBeGreaterThan(title);
      expect(at(/UPDATE app\.stop SET booking_id/)).toBeGreaterThan(title);
      expect(cost).toBeGreaterThan(title);
      expect(await tripState(h.owner, tripId)).toEqual(before);
      expect(await keyCount(h.owner, alice.id)).toBe(keys);
    } finally {
      await h.owner.unsafe(`DROP FUNCTION app.${name}() CASCADE`);
    }

    const applied = await h.change(alice, tripId, changes, key);
    expect(applied.status).toBe(200);
    expect(applied.headers.get("Idempotent-Replayed")).toBeNull();
    const after = await tripState(h.owner, tripId);
    expect(after.version).toBe(Number(before.version) + 1);
    expect(after.live_costs).toBe(1);
    expect(await keyCount(h.owner, alice.id)).toBe(keys + 1);

    const replay = await h.change(alice, tripId, changes, key);
    expect([replay.status, replay.body]).toEqual([200, applied.body]);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    // Whole rows as text, so every timestamp is compared too.
    expect(await tripState(h.owner, tripId)).toEqual(after);
    expect(await keyCount(h.owner, alice.id)).toBe(keys + 1);
  });
});
