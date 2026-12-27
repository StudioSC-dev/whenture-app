import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bookingAdd,
  expectRefused,
  type Harness,
  harness,
  newKey,
  type TestUser,
} from "../trips/harness.ts";
import { download, never, settle, TestStore, tripWithBooking, uploaded } from "./harness.ts";

/* AC7: removed files lose their object. */

const LIMIT_MS = 150;

let h: Harness;
let store: TestStore;
let alice: TestUser;

beforeAll(async () => {
  store = new TestStore();
  h = harness({ files: store, storageLimitMs: LIMIT_MS });
  alice = await h.user();
});

beforeEach(() => {
  store.before = {};
});

afterAll(async () => {
  await h.close();
});

const remove = (fileId: string) => ({ type: "file.remove", fileId });

/** A booking with `count` files, and the ids and keys of those, oldest first. */
async function bookingWithFiles(count: number) {
  const at = await tripWithBooking(h, alice);
  const files: { id: string; key: string }[] = [];
  for (let i = 0; i < count; i++) {
    const { file } = await uploaded(h, alice, at);
    files.push({ id: file.id, key: store.called("put").at(-1) as string });
  }
  store.calls.length = 0;
  return { ...at, files };
}

const liveIds = async (tripId: string) =>
  (
    await h.owner<{ id: string }[]>`
      SELECT id FROM app.document WHERE trip_id = ${tripId} AND deleted_at IS NULL ORDER BY id`
  ).map((row) => row.id);

/** The rows that are kept, marked as removed. */
const removedIds = async (tripId: string) =>
  (
    await h.owner<{ id: string }[]>`
      SELECT id FROM app.document WHERE trip_id = ${tripId} AND deleted_at IS NOT NULL ORDER BY id`
  ).map((row) => row.id);

const versionOf = async (tripId: string) => (await h.itinerary(alice, tripId)).trip.version;

describe("removed files lose their object", () => {
  it("file.remove and booking.remove mark their rows and then delete exactly those objects, once", async () => {
    const at = await bookingWithFiles(3);
    const kept = bookingAdd("hotel");
    await h.apply(alice, at.tripId, [kept]);
    const { file: other } = await uploaded(h, alice, { tripId: at.tripId, bookingId: kept.id });
    store.calls.length = 0;
    const ids = at.files.map((f) => f.id);
    const keys = at.files.map((f) => f.key);
    const version = await versionOf(at.tripId);

    // What another connection sees when the delete runs: the commit came first.
    const liveAtDelete: string[][] = [];
    store.before.delete = async () => {
      liveAtDelete.push(await liveIds(at.tripId));
    };
    const removed = await h.apply(alice, at.tripId, [remove(ids[1] as string)]);
    expect(removed.body).toEqual({ tripId: at.tripId, tripVersion: version + 1 });
    await vi.waitFor(() => expect(liveAtDelete).toHaveLength(1));
    expect(liveAtDelete[0]).toEqual([ids[0], ids[2], other.id].sort());
    expect(store.calls).toEqual([["delete", keys[1]]]);
    expect(await removedIds(at.tripId)).toEqual([ids[1]]);
    const listed = (await h.bookings(alice, at.tripId)).find((b) => b.id === at.bookingId);
    expect(listed?.files.map((f) => f.id)).toEqual([ids[0], ids[2]]);

    store.calls.length = 0;
    const gone = await h.apply(alice, at.tripId, [
      { type: "booking.remove", bookingId: at.bookingId },
    ]);
    expect(gone.body.tripVersion).toBe(version + 2);
    await vi.waitFor(() => expect(store.calls).toHaveLength(2));
    await settle();
    expect(store.called("delete").sort()).toEqual([keys[0], keys[2]].sort());
    expect(liveAtDelete.slice(1)).toEqual([[other.id], [other.id]]);
    expect(await removedIds(at.tripId)).toEqual([...ids].sort());
    expect((await download(h, alice, at.tripId, other.id)).status).toBe(200);
  });

  it("one batch that removes two files adds one to the version", async () => {
    const at = await bookingWithFiles(2);
    const version = await versionOf(at.tripId);
    await h.apply(
      alice,
      at.tripId,
      at.files.map((f) => remove(f.id)),
    );
    expect(await versionOf(at.tripId)).toBe(version + 1);
    await vi.waitFor(() =>
      expect(store.called("delete").sort()).toEqual(at.files.map((f) => f.key).sort()),
    );
  });

  it("a batch that removes a file and then fails makes no storage call, and nor does a replay", async () => {
    const at = await bookingWithFiles(1);
    const [file] = at.files as [{ id: string; key: string }];
    await expectRefused(h, alice, at.tripId, [remove(file.id), remove(file.id)], 404);
    await expectRefused(
      h,
      alice,
      at.tripId,
      [
        { type: "booking.remove", bookingId: at.bookingId },
        { type: "trip.update", startDate: "2027-02-02", endDate: "2027-02-01" },
      ],
      409,
    );
    await settle();
    expect(store.calls).toEqual([]);

    const key = newKey();
    const first = await h.change(alice, at.tripId, [remove(file.id)], key);
    expect(first.status).toBe(200);
    await vi.waitFor(() => expect(store.calls).toEqual([["delete", file.key]]));
    const replay = await h.change(alice, at.tripId, [remove(file.id)], key);
    expect([replay.status, replay.body]).toEqual([200, first.body]);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    await settle();
    expect(store.calls).toHaveLength(1);
  });

  it("cancelling a booking keeps its files", async () => {
    const at = await bookingWithFiles(1);
    await h.apply(alice, at.tripId, [
      { type: "booking.update", bookingId: at.bookingId, status: "cancelled" },
    ]);
    await settle();
    expect(store.calls).toEqual([]);
    expect(await liveIds(at.tripId)).toEqual(at.files.map((f) => f.id));
  });

  it("the 200 arrives while the delete is still blocked", async () => {
    const at = await bookingWithFiles(1);
    let unblock = () => {};
    let ended = false;
    store.before.delete = async () => {
      await new Promise<void>((resolve) => {
        unblock = resolve;
      });
      ended = true;
    };
    expect((await h.change(alice, at.tripId, [remove(at.files[0]?.id as string)])).status).toBe(
      200,
    );
    await vi.waitFor(() => expect(store.called("delete")).toHaveLength(1));
    expect(ended).toBe(false);
    unblock();
    await vi.waitFor(async () => expect(await store.keys()).not.toContain(at.files[0]?.key));
  });

  it.each([
    ["fails", () => Promise.reject(new Error("refused")), "Error"],
    ["never ends", never, "StorageTimeout"],
  ])("a delete that %s is not tried again and logs the file's id", async (_name, call, cause) => {
    const at = await bookingWithFiles(1);
    const [file] = at.files as [{ id: string; key: string }];
    store.before.delete = call;
    const from = h.logText().length;
    expect((await h.change(alice, at.tripId, [remove(file.id)])).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 3 * LIMIT_MS));
    expect(store.calls).toEqual([["delete", file.key]]);
    const lines = h
      .logText()
      .slice(from)
      .split("\n")
      .filter((line) => line.includes(file.id));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: 50,
        fileId: file.id,
        msg: "a file's object was not deleted",
        err: expect.objectContaining({ message: `File storage delete failed: ${cause}` }),
      }),
    ]);
  });
});
