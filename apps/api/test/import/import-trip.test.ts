import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateTripRequest, TripChange } from "@whenture/contracts";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { runImportTrip } from "../../scripts/import-trip.ts";
import * as service from "../../src/features/trips/service/index.ts";
import { IMPORT_SOURCES, type TripImportSource } from "../../src/import/sources.ts";
import {
  type Harness,
  harness,
  keyCount,
  newId,
  type TestUser,
  tripState,
} from "../trips/harness.ts";

/* AC14: import hook. */

vi.mock("../../src/features/trips/service/index.ts", async (original) => {
  const actual = await original<typeof import("../../src/features/trips/service/index.ts")>();
  return {
    ...actual,
    createTrip: vi.fn(actual.createTrip),
    applyTripChanges: vi.fn(actual.applyTripChanges),
  };
});

let h: Harness;
let alice: TestUser;
let dir: string;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
  dir = await mkdtemp(join(tmpdir(), "whenture-import-"));
});

afterAll(async () => {
  await h.close();
});

type TestFile = {
  tripId: string;
  cityId: string;
  stops: string[];
  failThird?: boolean;
  /** One more change after the stops: rename the first stop, or update a stop that does not exist. */
  last?: "rename-first" | "fail";
};

/** A test format: JSON naming the trip, one city and its stops on 2027-02-18. */
const testSource: TripImportSource = {
  parse(file) {
    const data = JSON.parse(new TextDecoder().decode(file)) as TestFile;
    const trip: CreateTripRequest = {
      id: data.tripId,
      title: "Imported",
      startDate: "2027-02-17",
      endDate: "2027-02-20",
      cities: [
        {
          id: data.cityId,
          name: "Tokyo",
          tz: "Asia/Tokyo",
          startDate: "2027-02-17",
          endDate: "2027-02-20",
        },
      ],
    };
    const changes: TripChange[] = data.stops.map((id, i) => ({
      type: "stop.add",
      id,
      date: "2027-02-18",
      afterStopId: i === 0 ? null : (data.stops[i - 1] ?? null),
      title: `Stop ${i + 1}`,
      kind: "sight",
    }));
    if (data.failThird)
      changes.splice(2, 0, { type: "stop.update", stopId: newId(), title: "Missing" });
    if (data.last === "rename-first")
      changes.push({ type: "stop.update", stopId: data.stops[0] ?? "", title: "Renamed" });
    if (data.last === "fail")
      changes.push({ type: "stop.update", stopId: newId(), title: "Missing" });
    return { trip, changes };
  },
};

const SOURCES: ReadonlyMap<string, TripImportSource> = new Map([
  ["test", testSource],
  ["other", testSource],
]);

async function fileWith(data: TestFile): Promise<string> {
  const path = join(dir, `${newId()}.json`);
  await writeFile(path, JSON.stringify(data));
  return path;
}

async function importRun(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runImportTrip(args, {
    env: { API_DATABASE_URL: inject("db").apiUrl },
    sources: SOURCES,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out, err };
}

async function tripRows(tripId: string): Promise<number> {
  const [row] = await h.owner<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM app.trip WHERE id = ${tripId}`;
  return row?.n ?? 0;
}

describe("import hook", () => {
  it("creates the trip with its city and stops for the user with origin import, then replays", async () => {
    const data = { tripId: newId(), cityId: newId(), stops: [newId(), newId(), newId()] };
    const file = await fileWith(data);
    vi.mocked(service.createTrip).mockClear();
    vi.mocked(service.applyTripChanges).mockClear();

    const first = await importRun(["--source", "test", "--file", file, "--user", alice.id]);
    expect(first).toEqual({ code: 0, out: [`applied ${data.tripId}`], err: [] });
    for (const call of vi.mocked(service.createTrip).mock.calls) {
      expect(call[1]).toEqual({ userId: alice.id, origin: "import" });
    }
    expect(vi.mocked(service.createTrip)).toHaveBeenCalledTimes(1);
    for (const call of vi.mocked(service.applyTripChanges).mock.calls) {
      expect(call[1]).toEqual({ userId: alice.id, origin: "import" });
    }
    const itinerary = await h.itinerary(alice, data.tripId);
    expect(itinerary.trip.role).toBe("admin");
    expect(itinerary.cities.map((c) => c.id)).toEqual([data.cityId]);
    expect(itinerary.stops.map((s) => s.id)).toEqual(data.stops);

    const state = await tripState(h.owner, data.tripId);
    const keys = await keyCount(h.owner, alice.id);
    const again = await importRun(["--source", "test", "--file", file, "--user", alice.id]);
    expect(again).toEqual({ code: 0, out: [`replayed ${data.tripId}`], err: [] });
    expect(await tripState(h.owner, data.tripId)).toEqual(state);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
  });

  it("a source whose third change fails writes nothing and exits 1", async () => {
    const data = {
      tripId: newId(),
      cityId: newId(),
      stops: [newId(), newId(), newId()],
      failThird: true,
    };
    const keys = await keyCount(h.owner, alice.id);
    const run = await importRun([
      "--source",
      "test",
      "--file",
      await fileWith(data),
      "--user",
      alice.id,
    ]);
    expect(run.code).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err).toHaveLength(1);
    expect(run.err[0]).toMatch(/^error: not_found/);
    expect(await tripRows(data.tripId)).toBe(0);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
  });

  it("101 changes apply across chunks; the key stores the file's SHA-256; a failing 101st change leaves nothing", async () => {
    const data: TestFile = {
      tripId: newId(),
      cityId: newId(),
      stops: Array.from({ length: 100 }, () => newId()),
      last: "rename-first",
    };
    const file = await fileWith(data);
    vi.mocked(service.applyTripChanges).mockClear();
    const run = await importRun(["--source", "test", "--file", file, "--user", alice.id]);
    expect(run).toEqual({ code: 0, out: [`applied ${data.tripId}`], err: [] });
    const chunks = vi.mocked(service.applyTripChanges).mock.calls.map((call) => call[3]);
    expect(chunks.map((chunk) => (Array.isArray(chunk) ? chunk.length : -1))).toEqual([100, 1]);
    const stops = (await h.itinerary(alice, data.tripId)).stops;
    expect(stops).toHaveLength(100);
    expect(stops[0]).toMatchObject({ id: data.stops[0], title: "Renamed" });
    const digest = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
    const [key] = await h.owner<{ request_hash: string }[]>`
      SELECT request_hash FROM app.idempotency_key
       WHERE user_id = ${alice.id} AND key = ${`import:test:${digest}`}`;
    expect(key?.request_hash).toBe(digest);

    const failing: TestFile = {
      tripId: newId(),
      cityId: newId(),
      stops: Array.from({ length: 100 }, () => newId()),
      last: "fail",
    };
    const failingFile = await fileWith(failing);
    const failingDigest = createHash("sha256")
      .update(await readFile(failingFile))
      .digest("hex");
    const failed = await importRun(["--source", "test", "--file", failingFile, "--user", alice.id]);
    expect(failed.code).toBe(1);
    expect(failed.err[0]).toMatch(/^error: not_found/);
    const [left] = await h.owner<
      { trips: number; cities: number; members: number; stops: number; keys: number }[]
    >`
      SELECT (SELECT count(*)::int FROM app.trip WHERE id = ${failing.tripId}) AS trips,
             (SELECT count(*)::int FROM app.trip_city WHERE trip_id = ${failing.tripId}) AS cities,
             (SELECT count(*)::int FROM app.trip_member WHERE trip_id = ${failing.tripId}) AS members,
             (SELECT count(*)::int FROM app.stop WHERE id = ANY(${failing.stops}::uuid[])) AS stops,
             (SELECT count(*)::int FROM app.idempotency_key
               WHERE user_id = ${alice.id} AND key = ${`import:test:${failingDigest}`}) AS keys`;
    expect(left).toEqual({ trips: 0, cities: 0, members: 0, stops: 0, keys: 0 });
  });

  it("the same file replays even after the 24-hour HTTP key window", async () => {
    const data = { tripId: newId(), cityId: newId(), stops: [newId()] };
    const file = await fileWith(data);
    expect(await importRun(["--source", "test", "--file", file, "--user", alice.id])).toEqual({
      code: 0,
      out: [`applied ${data.tripId}`],
      err: [],
    });
    const digest = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
    const key = `import:test:${digest}`;
    await h.owner`UPDATE app.idempotency_key SET created_at = created_at - interval '25 hours'
                   WHERE user_id = ${alice.id} AND key = ${key}`;
    const state = await tripState(h.owner, data.tripId);
    const keys = await keyCount(h.owner, alice.id);
    vi.mocked(service.createTrip).mockClear();
    const again = await importRun(["--source", "test", "--file", file, "--user", alice.id]);
    expect(again).toEqual({ code: 0, out: [`replayed ${data.tripId}`], err: [] });
    expect(vi.mocked(service.createTrip)).not.toHaveBeenCalled();
    expect(await tripState(h.owner, data.tripId)).toEqual(state);
    expect(await keyCount(h.owner, alice.id)).toBe(keys);
  });

  it("an unknown source lists the registered names and exits 1; an unknown user exits 1", async () => {
    const data = { tripId: newId(), cityId: newId(), stops: [newId()] };
    const file = await fileWith(data);
    const source = await importRun(["--source", "wanderlog", "--file", file, "--user", alice.id]);
    expect(source.code).toBe(1);
    expect(source.err).toEqual([
      'error: unknown source "wanderlog". Registered sources: other, test',
    ]);

    const user = await importRun(["--source", "test", "--file", file, "--user", newId()]);
    expect(user.code).toBe(1);
    expect(user.err).toHaveLength(1);
    expect(user.err[0]).toMatch(/^error: Unknown user/);
    expect(await tripRows(data.tripId)).toBe(0);
  });

  it("the production IMPORT_SOURCES map is empty", () => {
    expect(IMPORT_SOURCES.size).toBe(0);
  });
});
