import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataQueries, type Harness, harness, keyCount, newId, type TestUser } from "./harness.ts";

/* AC2: create and list trips. */

let h: Harness;
let alice: TestUser;
let named: TestUser;
let bob: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
  named = await h.user({ displayName: "Robin" });
  bob = await h.user();
});

afterAll(async () => {
  await h.close();
});

const city = (startDate: string, endDate: string, name = "Tokyo") => ({
  id: newId(),
  name,
  tz: "Asia/Tokyo",
  startDate,
  endDate,
});

async function written(id: string, userId: string) {
  const [row] = await h.owner<{ trips: number; cities: number; members: number }[]>`
    SELECT (SELECT count(*)::int FROM app.trip WHERE id = ${id}) AS trips,
           (SELECT count(*)::int FROM app.trip_city WHERE trip_id = ${id}) AS cities,
           (SELECT count(*)::int FROM app.trip_member WHERE trip_id = ${id}) AS members`;
  return { ...row, keys: await keyCount(h.owner, userId) };
}

describe("create and list trips", () => {
  it("creates the trip, both cities and an admin membership named from settings or Traveler", async () => {
    const id = newId();
    const cities = [city("2027-02-17", "2027-02-21"), city("2027-02-21", "2027-02-27", "Kyoto")];
    const reply = await h.call(alice, "POST", "/v1/trips", {
      id,
      title: "Japan",
      startDate: "2027-02-17",
      endDate: "2027-02-27",
      cities,
    });
    expect(reply.status).toBe(201);
    expect(reply.body).toEqual({ tripId: id, tripVersion: 1 });
    const stored = await h.owner`
      SELECT c.id, c.name FROM app.trip_city c WHERE c.trip_id = ${id} ORDER BY c.sort_key`;
    expect(stored.map((c) => c.id)).toEqual(cities.map((c) => c.id));
    const [member] = await h.owner`
      SELECT role::text, display_name FROM app.trip_member WHERE trip_id = ${id}`;
    expect(member).toEqual({ role: "admin", display_name: "Traveler" });

    const other = await h.createTrip(named, { title: "Named" });
    const [namedMember] = await h.owner`
      SELECT role::text, display_name FROM app.trip_member WHERE trip_id = ${other}`;
    expect(namedMember).toEqual({ role: "admin", display_name: "Robin" });
  });

  it("a 200-character title is created; a 201-character title is 400 and writes nothing", async () => {
    const ok = newId();
    const created = await h.call(alice, "POST", "/v1/trips", { id: ok, title: "t".repeat(200) });
    expect(created.status).toBe(201);
    expect((await h.itinerary(alice, ok)).trip.title).toBe("t".repeat(200));

    const keys = await keyCount(h.owner, alice.id);
    const long = newId();
    const refused = await h.call(alice, "POST", "/v1/trips", { id: long, title: "t".repeat(201) });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe("invalid_request");
    expect(await written(long, alice.id)).toEqual({ trips: 0, cities: 0, members: 0, keys });
  });

  it("a UUID v4 id is 400; a used trip id is 409 and writes nothing", async () => {
    const keysBefore = await keyCount(h.owner, alice.id);
    const v4 = randomUUID();
    const bad = await h.call(alice, "POST", "/v1/trips", { id: v4, title: "v4" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_request");
    expect((await written(v4, alice.id)).trips).toBe(0);

    const id = await h.createTrip(alice, { title: "First" });
    const before = await written(id, alice.id);
    const again = await h.call(alice, "POST", "/v1/trips", {
      id,
      title: "Again",
      cities: [city("2027-01-01", "2027-01-02")],
    });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("conflict");
    expect(await written(id, alice.id)).toEqual(before);
    // Another user cannot take the id either.
    const stolen = await h.call(bob, "POST", "/v1/trips", { id, title: "Bob" });
    expect(stolen.status).toBe(409);
    expect(await keyCount(h.owner, alice.id)).toBe(keysBefore + 1);
  });

  it("lists only the caller's live trips, newest first, with the role; paging returns each once", async () => {
    const lister = await h.user();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await h.createTrip(lister, { title: `T${i}` }));
    const other = await h.user();
    const foreign = await h.createTrip(other, { title: "Not mine" });
    const deleted = await h.createTrip(lister, { title: "Gone" });
    await h.apply(lister, deleted, [{ type: "trip.delete" }]);

    const all = await h.list(lister);
    expect(all.trips.map((t) => t.id)).toEqual([...ids].sort().reverse());
    expect(all.trips.every((t) => t.role === "admin")).toBe(true);
    expect(all.trips.map((t) => t.id)).not.toContain(foreign);
    expect(all.trips.map((t) => t.id)).not.toContain(deleted);
    expect(all.nextCursor).toBeNull();
    expect(all.trips[0]).toEqual({
      id: ids[4],
      title: "T4",
      status: "planning",
      startDate: null,
      endDate: null,
      homeCurrency: "PHP",
      role: "admin",
      version: 1,
    });
    expect((await h.list(other)).trips.map((t) => t.id)).toEqual([foreign]);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      h.resetQueries();
      const page = await h.list(lister, `?limit=2${cursor === null ? "" : `&cursor=${cursor}`}`);
      // One data query for the page (plus the sign-in lookup), with or without a next page.
      const tripQueries = dataQueries(h.queries).filter((q) => q.includes('"trip_member"'));
      expect(tripQueries).toHaveLength(1);
      expect(page.trips.length).toBeLessThanOrEqual(2);
      seen.push(...page.trips.map((t) => t.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen).toEqual([...ids].sort().reverse());
  });

  it("20 cities succeed; 21 cities are 400 and write nothing", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) =>
      city("2027-03-01", "2027-03-05", `City ${i}`),
    );
    const id = await h.createTrip(alice, {
      startDate: "2027-03-01",
      endDate: "2027-03-05",
      cities: twenty,
    });
    expect((await written(id, alice.id)).cities).toBe(20);

    const keys = await keyCount(h.owner, alice.id);
    const tooMany = newId();
    const reply = await h.call(alice, "POST", "/v1/trips", {
      id: tooMany,
      title: "Too many",
      startDate: "2027-03-01",
      endDate: "2027-03-05",
      cities: [...twenty.map((c) => ({ ...c, id: newId() })), city("2027-03-01", "2027-03-02")],
    });
    expect(reply.status).toBe(400);
    expect(await written(tooMany, alice.id)).toEqual({
      trips: 0,
      cities: 0,
      members: 0,
      keys,
    });
  });

  it.each([
    ["only one trip date", { startDate: "2027-02-17" }],
    ["reversed trip dates", { startDate: "2027-02-27", endDate: "2027-02-17" }],
    ["a span of 181 dates", { startDate: "2027-01-01", endDate: "2027-06-30" }],
    [
      "a city outside the trip dates",
      {
        startDate: "2027-02-17",
        endDate: "2027-02-20",
        cities: [{ name: "Late", start: "2027-02-19", end: "2027-02-22" }],
      },
    ],
  ])("%s is 409 and writes nothing", async (_name, input) => {
    const keys = await keyCount(h.owner, alice.id);
    const id = newId();
    const { cities, ...rest } = input as {
      cities?: { name: string; start: string; end: string }[];
    };
    const reply = await h.call(alice, "POST", "/v1/trips", {
      id,
      title: "Bad dates",
      ...rest,
      ...(cities === undefined ? {} : { cities: cities.map((c) => city(c.start, c.end, c.name)) }),
    });
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe("conflict");
    expect(await written(id, alice.id)).toEqual({ trips: 0, cities: 0, members: 0, keys });
  });

  it("a span of exactly 180 dates is accepted", async () => {
    const id = await h.createTrip(alice, { startDate: "2027-01-01", endDate: "2027-06-29" });
    expect((await written(id, alice.id)).trips).toBe(1);
  });
});
