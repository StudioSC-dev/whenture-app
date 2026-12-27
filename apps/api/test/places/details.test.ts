import { OSM_ATTRIBUTION } from "@whenture/ports";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  freshRef,
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tokyoKyoto,
} from "../trips/harness.ts";
import { clearLookups, lookupRows, osmPlace, runnerFor, SpyPlaces } from "./spy.ts";

/* AC12: queued place search, the details half. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

beforeEach(async () => {
  await clearLookups(h.owner);
});

const HOURS = "Mo-Su 06:00-17:00";

function saved(providerRef: string, fields: Record<string, unknown> = {}) {
  return {
    source: "saved",
    providerRef,
    name: "Senso-ji",
    lat: 35.7147651,
    lng: 139.7966553,
    kind: "sight",
    attribution: OSM_ATTRIBUTION,
    ...fields,
  };
}

/** A trip with one stop saved through `ref`. */
async function tripWith(ref: string, place: Record<string, unknown> = {}) {
  const tripId = await h.createTrip(alice, tokyoKyoto());
  const stopId = newId();
  await h.apply(alice, tripId, [stopAdd({ id: stopId, place: saved(ref, place) })]);
  return { tripId, stopId };
}

type PlaceState = {
  placeId: string;
  details: Record<string, unknown> | null;
  fetchedAt: string | null;
};

async function placeOf(ref: string): Promise<PlaceState | undefined> {
  const colon = ref.indexOf(":");
  const [row] = await h.owner<PlaceState[]>`
    SELECT r.place_id AS "placeId", p.details, r.fetched_at::text AS "fetchedAt"
      FROM app.place_provider_ref r JOIN app.place p ON p.id = r.place_id
     WHERE r.provider = ${ref.slice(0, colon)} AND r.provider_id = ${ref.slice(colon + 1)}`;
  return row;
}

async function stopDetails(tripId: string, stopId: string) {
  const itinerary = await h.itinerary(alice, tripId);
  return itinerary.stops.find((s) => s.id === stopId)?.details;
}

describe("queued place search", () => {
  it("a saved place without details queues one lookup in the change's transaction and calls no port", async () => {
    const ref = freshRef();
    const spy = new SpyPlaces([osmPlace(ref, { openingHours: HOURS })]);
    const tripId = await h.createTrip(alice, tokyoKyoto());

    // A batch that fails later rolls the place and its lookup back with it.
    const failed = await h.change(alice, tripId, [
      stopAdd({ place: saved(ref) }),
      { type: "stop.update", stopId: newId(), title: "Missing" },
    ]);
    expect(failed.status).toBe(404);
    expect(await lookupRows(h.owner)).toEqual([]);
    expect(await placeOf(ref)).toBeUndefined();

    const first = newId();
    const second = newId();
    await h.apply(alice, tripId, [stopAdd({ id: first, place: saved(ref) })]);
    await h.apply(alice, tripId, [stopAdd({ id: second, afterStopId: first, place: saved(ref) })]);
    const rows = await lookupRows(h.owner);
    expect(rows.map((r) => [r.kind, r.status, r.provider_ref])).toEqual([
      ["details", "queued", ref],
    ]);
    expect(spy.calls).toEqual([]);

    await runnerFor(h, spy).tick();
    expect(spy.calls).toEqual([{ method: "details", id: ref }]);
    const expected = {
      openingHours: HOURS,
      website: null,
      phone: null,
      providerRef: ref,
      source: "osm",
      attribution: OSM_ATTRIBUTION,
    };
    expect(await stopDetails(tripId, first)).toEqual(expected);
    expect(await stopDetails(tripId, second)).toEqual(expected);

    const stored = await placeOf(ref);
    expect(stored?.details).toMatchObject({
      v: 1,
      providerRef: ref,
      source: "osm",
      attribution: OSM_ATTRIBUTION,
    });
    expect(typeof stored?.details?.fetchedAt).toBe("string");
    expect(stored?.fetchedAt).not.toBeNull();
    const reply = await h.call(alice, "GET", `/v1/trips/${tripId}`);
    expect(JSON.stringify(reply.body)).not.toContain("fetchedAt");
  });

  it("the itinerary ETag changes when stored details arrive, with trip.version unchanged", async () => {
    const ref = freshRef();
    const spy = new SpyPlaces([osmPlace(ref, { openingHours: HOURS })]);
    const { tripId, stopId } = await tripWith(ref);
    const before = await h.call(alice, "GET", `/v1/trips/${tripId}`);
    const etag = before.headers.get("ETag") ?? "";
    expect(etag).not.toBe("");
    const unchanged = await h.call(alice, "GET", `/v1/trips/${tripId}`, undefined, {
      headers: { "If-None-Match": etag },
    });
    expect(unchanged.status).toBe(304);

    await runnerFor(h, spy).tick();
    const after = await h.call(alice, "GET", `/v1/trips/${tripId}`, undefined, {
      headers: { "If-None-Match": etag },
    });
    expect(after.status).toBe(200);
    expect(after.headers.get("ETag")).not.toBe(etag);
    const trip = (after.body.trip ?? {}) as { version?: number };
    expect(trip.version).toBe((before.body.trip as { version: number }).version);
    expect(await stopDetails(tripId, stopId)).toMatchObject({ openingHours: HOURS });
  });

  it("only details older than 14 days are fetched again; a null result keeps the old details", async () => {
    const ref = freshRef();
    const spy = new SpyPlaces([osmPlace(ref, { openingHours: HOURS })]);
    const { tripId, stopId } = await tripWith(ref);
    await runnerFor(h, spy).tick();
    await clearLookups(h.owner);

    // Fresh: saving it again queues nothing.
    await h.apply(alice, tripId, [{ type: "stop.update", stopId, place: saved(ref) }]);
    expect(await lookupRows(h.owner)).toEqual([]);

    // Fetched 15 days ago: saving it queues one lookup.
    const colon = ref.indexOf(":");
    await h.owner`UPDATE app.place_provider_ref SET fetched_at = now() - interval '15 days'
                   WHERE provider = ${ref.slice(0, colon)} AND provider_id = ${ref.slice(colon + 1)}`;
    const stale = await placeOf(ref);
    await h.apply(alice, tripId, [{ type: "stop.update", stopId, place: saved(ref) }]);
    expect((await lookupRows(h.owner)).map((r) => [r.kind, r.status, r.provider_ref])).toEqual([
      ["details", "queued", ref],
    ]);

    // The place is gone at the provider: the details and fetch time stay as they were.
    const gone = new SpyPlaces([]);
    await runnerFor(h, gone).tick();
    expect(gone.calls).toEqual([{ method: "details", id: ref }]);
    const [row] = await lookupRows(h.owner);
    expect(row).toMatchObject({ status: "done", results: null });
    expect(await placeOf(ref)).toEqual(stale);
    expect(await stopDetails(tripId, stopId)).toMatchObject({ openingHours: HOURS });
  });

  it("concurrent saves of one reference in two trips share one place, one reference and one lookup", async () => {
    const ref = freshRef();
    const a = await h.createTrip(alice, tokyoKyoto());
    const b = await h.createTrip(alice, tokyoKyoto());
    const [ra, rb] = await Promise.all([
      h.change(alice, a, [stopAdd({ place: saved(ref) })]),
      h.change(alice, b, [stopAdd({ place: saved(ref) })]),
    ]);
    expect([ra?.status, rb?.status]).toEqual([200, 200]);
    const colon = ref.indexOf(":");
    const refs = await h.owner<{ place_id: string }[]>`
      SELECT place_id FROM app.place_provider_ref
       WHERE provider = ${ref.slice(0, colon)} AND provider_id = ${ref.slice(colon + 1)}`;
    expect(refs).toHaveLength(1);
    const stops = await h.owner<{ place_id: string }[]>`
      SELECT DISTINCT place_id FROM app.stop WHERE trip_id IN (${a}, ${b})`;
    expect(stops).toEqual([{ place_id: refs[0]?.place_id }]);
    const active = (await lookupRows(h.owner)).filter(
      (r) => r.kind === "details" && (r.status === "queued" || r.status === "running"),
    );
    expect(active.map((r) => r.place_id)).toEqual([refs[0]?.place_id]);
  });

  it("saving through a stale second reference fetches through it and leaves the other alone", async () => {
    const ref = freshRef();
    const alt = `fake:alt-${newId()}`;
    const spy = new SpyPlaces([
      osmPlace(ref, { openingHours: HOURS }),
      osmPlace(alt, { source: "fake", attribution: "Fake places data", openingHours: "24/7" }),
    ]);
    const { tripId } = await tripWith(ref);
    await runnerFor(h, spy).tick();
    const fetched = await placeOf(ref);
    if (fetched === undefined) throw new Error("no place");
    await h.owner`
      INSERT INTO app.place_provider_ref (provider, provider_id, place_id, fetched_at)
      VALUES ('fake', ${alt.slice("fake:".length)}, ${fetched.placeId}, now() - interval '20 days')`;

    const stopId = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: stopId, place: saved(alt, { attribution: "Fake places data" }) }),
    ]);
    expect(
      (await lookupRows(h.owner)).filter((r) => r.status === "queued").map((r) => r.provider_ref),
    ).toEqual([alt]);
    await runnerFor(h, spy).tick();
    expect(spy.calls.at(-1)).toEqual({ method: "details", id: alt });
    expect((await placeOf(ref))?.fetchedAt).toBe(fetched.fetchedAt);
    expect((await placeOf(alt))?.placeId).toBe(fetched.placeId);
    expect(await stopDetails(tripId, stopId)).toEqual({
      openingHours: "24/7",
      website: null,
      phone: null,
      providerRef: alt,
      source: "fake",
      attribution: "Fake places data",
    });
  });

  it("a retry that completes a timed-out lookup wins over the original attempt finishing later", async () => {
    const ref = freshRef();
    await tripWith(ref);
    const original = new SpyPlaces([osmPlace(ref, { openingHours: "original" })]);
    const retry = new SpyPlaces([osmPlace(ref, { openingHours: "retry" })]);
    const held = original.hold();
    const late = runnerFor(h, original, () => new Date("2027-01-01T00:00:00Z")).tick();
    await held.entered;
    await h.owner`UPDATE app.place_lookup SET started_at = now() - interval '3 minutes'`;
    const second = runnerFor(h, retry, () => new Date("2027-01-02T00:00:00Z"));
    await second.maintain();
    expect(await second.tick()).toBe(true);
    const [afterRetry] = await lookupRows(h.owner);
    expect(afterRetry).toMatchObject({ status: "done", attempts: 2 });
    const retried = await placeOf(ref);
    expect(retried?.details).toMatchObject({ openingHours: "retry" });

    held.release();
    await late;
    expect(await lookupRows(h.owner)).toEqual([afterRetry]);
    expect(await placeOf(ref)).toEqual(retried);
    expect(retried?.fetchedAt).toMatch(/^2027-01-02/);
  });

  it("a held call released after its row was requeued or deleted changes nothing", async () => {
    const ref = freshRef();
    await tripWith(ref);
    const spy = new SpyPlaces([osmPlace(ref, { openingHours: HOURS })]);
    const runner = runnerFor(h, spy);
    const before = await placeOf(ref);

    let held = spy.hold();
    let tick = runner.tick();
    await held.entered;
    await h.owner`UPDATE app.place_lookup SET started_at = now() - interval '3 minutes'`;
    await runner.maintain();
    const [requeued] = await lookupRows(h.owner);
    expect(requeued).toMatchObject({ status: "queued", attempts: 1, error: null, results: null });
    held.release();
    await tick;
    expect(await lookupRows(h.owner)).toEqual([requeued]);
    expect(await placeOf(ref)).toEqual(before);

    held = spy.hold();
    tick = runner.tick();
    await held.entered;
    await clearLookups(h.owner);
    expect(await lookupRows(h.owner)).toEqual([]);
    held.release();
    await tick;
    expect(await lookupRows(h.owner)).toEqual([]);
    expect(await placeOf(ref)).toEqual(before);
  });
});
