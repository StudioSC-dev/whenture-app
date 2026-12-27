import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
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

/* AC8: idempotency. */

let h: Harness;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
  bob = await h.user();
});

afterAll(async () => {
  await h.close();
});

async function lookups() {
  const [row] = await h.owner<{ n: number }[]>`SELECT count(*)::int AS n FROM app.place_lookup`;
  return row?.n ?? 0;
}

describe("idempotency", () => {
  it("each write route without a key, or with a malformed one, is 400 and writes nothing", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const before = await tripState(h.owner, tripId);
    const keys = await keyCount(h.owner, alice.id);
    const searches = await lookups();
    const routes: [string, unknown][] = [
      ["/v1/trips", { id: newId(), title: "No key" }],
      [`/v1/trips/${tripId}/changes`, { changes: [{ type: "trip.update", title: "No key" }] }],
      ["/v1/place-searches", { id: newId(), query: "Senso-ji" }],
    ];
    for (const [path, body] of routes) {
      for (const key of [null, "", "has space", "x".repeat(256), "tab\there", "é"]) {
        const reply = await h.call(alice, "POST", path, body, { key });
        expect(reply.status, `${path} ${String(key)}`).toBe(400);
        expect(reply.body.code).toBe("idempotency_key_required");
      }
    }
    expect(await tripState(h.owner, tripId)).toEqual(before);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
    expect(await lookups()).toBe(searches);
  });

  it("a replay returns the same status and body, marked, and applies nothing again", async () => {
    const key = newKey();
    const id = newId();
    const create = { id, title: "Once", ...tokyoKyoto() };
    const first = await h.call(alice, "POST", "/v1/trips", create, { key });
    const replay = await h.call(alice, "POST", "/v1/trips", create, { key });
    expect(first.status).toBe(201);
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");

    const changeKey = newKey();
    const changes = [
      stopAdd({
        id: newId(),
        place: {
          source: "saved",
          providerRef: `osm:node/${Date.now()}`,
          name: "Spot",
          lat: 35.7,
          lng: 139.8,
        },
      }),
    ];
    const applied = await h.change(alice, id, changes, changeKey);
    const state = await tripState(h.owner, id);
    const searches = await lookups();
    const again = await h.change(alice, id, changes, changeKey);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(applied.body);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await tripState(h.owner, id)).toEqual(state);
    expect(await lookups()).toBe(searches);

    const searchKey = newKey();
    const search = { id: newId(), query: "Senso-ji" };
    const queued = await h.call(alice, "POST", "/v1/place-searches", search, { key: searchKey });
    const queuedAgain = await h.call(alice, "POST", "/v1/place-searches", search, {
      key: searchKey,
    });
    expect(queued.status).toBe(202);
    expect(queuedAgain.status).toBe(202);
    expect(queuedAgain.body).toEqual(queued.body);
    expect(queuedAgain.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await lookups()).toBe(searches + 1);
  });

  it("place searches differing only in surrounding whitespace replay; another parsed query or path is 422", async () => {
    const id = newId();
    const key = newKey();
    const searches = await lookups();
    const search = (query: string) =>
      h.call(alice, "POST", "/v1/place-searches", { id, query }, { key });
    const first = await search("Senso-ji");
    expect(first.status).toBe(202);
    const padded = await search("   Senso-ji \t ");
    expect(padded.status).toBe(202);
    expect(padded.body).toEqual(first.body);
    expect(padded.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await lookups()).toBe(searches + 1);
    const [row] = await h.owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.place_lookup WHERE id = ${id}`;
    expect(row?.n).toBe(1);

    const otherQuery = await search("Senso ji");
    expect(otherQuery.status).toBe(422);
    expect(otherQuery.body.code).toBe("idempotency_key_reused");
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const otherPath = await h.change(alice, tripId, [{ type: "trip.update", title: "One" }], key);
    expect(otherPath.status).toBe(422);
    expect(otherPath.body.code).toBe("idempotency_key_reused");
    expect(await lookups()).toBe(searches + 1);
  });

  it("the same key with another body or path is 422", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const key = newKey();
    await h.change(alice, tripId, [{ type: "trip.update", title: "One" }], key);
    const before = await tripState(h.owner, tripId);
    const otherBody = await h.change(alice, tripId, [{ type: "trip.update", title: "Two" }], key);
    expect(otherBody.status).toBe(422);
    expect(otherBody.body.code).toBe("idempotency_key_reused");
    const otherTrip = await h.createTrip(alice, tokyoKyoto());
    const otherPath = await h.change(
      alice,
      otherTrip,
      [{ type: "trip.update", title: "One" }],
      key,
    );
    expect(otherPath.status).toBe(422);
    expect(await tripState(h.owner, tripId)).toEqual(before);
  });

  it("two users with the same key are independent", async () => {
    const key = newKey();
    const a = await h.call(alice, "POST", "/v1/trips", { id: newId(), title: "A" }, { key });
    const b = await h.call(bob, "POST", "/v1/trips", { id: newId(), title: "B" }, { key });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers.get("Idempotent-Replayed")).toBeNull();
    expect(a.body.tripId).not.toBe(b.body.tripId);
  });

  it("two concurrent requests with the same key and body apply once and answer alike", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const key = newKey();
    const changes = [stopAdd({ id: newId(), title: "Once" })];
    const [one, two] = await Promise.all([
      h.change(alice, tripId, changes, key),
      h.change(alice, tripId, changes, key),
    ]);
    expect([one?.status, two?.status]).toEqual([200, 200]);
    expect(one?.body).toEqual(two?.body);
    const replayed = [one, two].filter((r) => r?.headers.get("Idempotent-Replayed") === "true");
    expect(replayed).toHaveLength(1);
    const state = await tripState(h.owner, tripId);
    expect(state.version).toBe(2);
    expect(state.stops).toBe(1);
  });

  it("a failed request stores no key, and the corrected retry with that key applies", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const key = newKey();
    const keys = await keyCount(h.owner, alice.id);
    const failed = await h.change(
      alice,
      tripId,
      [{ type: "day.set", date: "2027-03-30", theme: "Out" }],
      key,
    );
    expect(failed.status).toBe(409);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
    const fixed = await h.change(
      alice,
      tripId,
      [{ type: "day.set", date: "2027-02-20", theme: "In" }],
      key,
    );
    expect(fixed.status).toBe(200);
    expect(fixed.headers.get("Idempotent-Replayed")).toBeNull();
  });

  it("a key backdated by 25 hours applies as new", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const key = newKey();
    const changes = [stopAdd({ id: newId(), title: "Old" })];
    await h.change(alice, tripId, changes, key);
    await h.owner`UPDATE app.idempotency_key SET created_at = now() - interval '25 hours'
                   WHERE user_id = ${alice.id} AND key = ${key}`;
    const next = [stopAdd({ id: newId(), title: "New" })];
    const reply = await h.change(alice, tripId, next, key);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("Idempotent-Replayed")).toBeNull();
    expect(reply.body.tripVersion).toBe(3);
  });

  it("replaying a successful trip.delete returns its stored 200; a fresh key is 404", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const key = newKey();
    const deleted = await h.change(alice, tripId, [{ type: "trip.delete" }], key);
    expect(deleted.status).toBe(200);
    const replay = await h.change(alice, tripId, [{ type: "trip.delete" }], key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(deleted.body);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    const fresh = await h.change(alice, tripId, [{ type: "trip.delete" }]);
    expect(fresh.status).toBe(404);
  });
});
