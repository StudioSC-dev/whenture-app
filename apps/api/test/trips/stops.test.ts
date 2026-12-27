import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  freshRef,
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tripState,
} from "./harness.ts";

/* AC4: stop changes. */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

/** Tokyo (Asia/Tokyo) 17..21 then Seoul (Asia/Seoul) 21..27, so zones tell the cities apart. */
function twoZones() {
  return {
    startDate: "2027-02-17",
    endDate: "2027-02-27",
    cities: [
      {
        id: newId(),
        name: "Tokyo",
        tz: "Asia/Tokyo",
        startDate: "2027-02-17",
        endDate: "2027-02-21",
      },
      {
        id: newId(),
        name: "Seoul",
        tz: "Asia/Seoul",
        startDate: "2027-02-21",
        endDate: "2027-02-27",
      },
    ],
  };
}

async function order(tripId: string) {
  const read = await h.itinerary(alice, tripId);
  return read.stops.map((s) => [s.title, s.date]);
}

async function stopRow(id: string) {
  const [row] = await h.owner<{ version: number; deleted: boolean; tz: string }[]>`
    SELECT version, deleted_at IS NOT NULL AS deleted, tz FROM app.stop WHERE id = ${id}`;
  return row;
}

describe("stop changes", () => {
  it("adds saved and custom places; the same provider reference reuses one place row", async () => {
    const tripId = await h.createTrip(alice, twoZones());
    const ref = freshRef();
    const saved = {
      source: "saved",
      providerRef: ref,
      name: "Senso-ji",
      lat: 35.7147651,
      lng: 139.7966553,
      kind: "sight",
      attribution: "© OpenStreetMap contributors",
    };
    const first = newId();
    const second = newId();
    const custom = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: first, title: "Temple", place: saved }),
      stopAdd({
        id: custom,
        afterStopId: first,
        title: "Lunch",
        place: { source: "custom", name: "Noodles" },
      }),
      stopAdd({ id: second, date: null, title: "Temple again", place: saved }),
    ]);
    const places = await h.owner`
      SELECT p.id FROM app.place p JOIN app.place_provider_ref r ON r.place_id = p.id
       WHERE r.provider = 'osm' AND r.provider_id = ${ref.slice(4)}`;
    expect(places).toHaveLength(1);
    const read = await h.itinerary(alice, tripId);
    const byId = new Map(read.stops.map((s) => [s.id, s]));
    expect(byId.get(first)?.place).toEqual({
      source: "saved",
      placeId: places[0]?.id,
      providerRef: ref,
      name: "Senso-ji",
      kind: "sight",
      lat: 35.7147651,
      lng: 139.7966553,
      attribution: "© OpenStreetMap contributors",
    });
    expect(byId.get(second)?.place?.placeId).toBe(places[0]?.id);
    expect(byId.get(custom)?.place).toEqual({
      source: "custom",
      placeId: null,
      providerRef: null,
      name: "Noodles",
      kind: "other",
      lat: null,
      lng: null,
      attribution: null,
    });
  });

  it("updates, moves within and across days and the list, and removes, in order each time", async () => {
    const tripId = await h.createTrip(alice, twoZones());
    const [a, b, c, d] = [newId(), newId(), newId(), newId()];
    await h.apply(alice, tripId, [
      stopAdd({ id: a, title: "A" }),
      stopAdd({ id: b, afterStopId: a, title: "B" }),
      stopAdd({ id: c, afterStopId: b, title: "C" }),
      stopAdd({ id: d, date: null, title: "D" }),
    ]);
    expect(await order(tripId)).toEqual([
      ["A", "2027-02-18"],
      ["B", "2027-02-18"],
      ["C", "2027-02-18"],
      ["D", null],
    ]);

    await h.apply(alice, tripId, [
      {
        type: "stop.update",
        stopId: a,
        title: "A2",
        durationMin: 90,
        costInput: { amountMinor: 1200, currency: "JPY", basis: "per_person" },
        note: "Book ahead",
      },
    ]);
    const updated = (await h.itinerary(alice, tripId)).stops.find((s) => s.id === a);
    expect(updated).toMatchObject({
      title: "A2",
      durationMin: 90,
      costInput: { amountMinor: 1200, currency: "JPY", basis: "per_person" },
      note: "Book ahead",
    });
    expect((await stopRow(a))?.version).toBe(2);

    // Within the day: C to the front.
    await h.apply(alice, tripId, [
      { type: "stop.move", stopId: c, date: "2027-02-18", afterStopId: null },
    ]);
    expect((await order(tripId)).map(([t]) => t)).toEqual(["C", "A2", "B", "D"]);
    expect((await stopRow(c))?.version).toBe(2);
    // Across days.
    await h.apply(alice, tripId, [
      { type: "stop.move", stopId: b, date: "2027-02-19", afterStopId: null },
    ]);
    expect(await order(tripId)).toEqual([
      ["C", "2027-02-18"],
      ["A2", "2027-02-18"],
      ["B", "2027-02-19"],
      ["D", null],
    ]);
    // From the places-to-visit list into a day, after B.
    await h.apply(alice, tripId, [
      { type: "stop.move", stopId: d, date: "2027-02-19", afterStopId: b },
    ]);
    expect((await order(tripId)).map(([t, date]) => `${t}@${date}`)).toEqual([
      "C@2027-02-18",
      "A2@2027-02-18",
      "B@2027-02-19",
      "D@2027-02-19",
    ]);
    // And back to the list.
    await h.apply(alice, tripId, [{ type: "stop.move", stopId: d, date: null, afterStopId: null }]);
    expect((await order(tripId)).at(-1)).toEqual(["D", null]);
    expect((await stopRow(d))?.version).toBe(3);

    // Remove is soft and bumps the version.
    await h.apply(alice, tripId, [{ type: "stop.remove", stopId: c }]);
    expect((await order(tripId)).map(([t]) => t)).toEqual(["A2", "B", "D"]);
    expect(await stopRow(c)).toMatchObject({ deleted: true, version: 3 });
  });

  it("a 200-character title and a 4,000-character note succeed; 201 or 4,001 is 400 and changes nothing", async () => {
    const tripId = await h.createTrip(alice, twoZones());
    const id = newId();
    await h.apply(alice, tripId, [stopAdd({ id, title: "a".repeat(200), note: "n".repeat(4000) })]);
    await h.apply(alice, tripId, [
      { type: "stop.update", stopId: id, title: "b".repeat(200), note: "m".repeat(4000) },
    ]);
    const read = async () => (await h.itinerary(alice, tripId)).stops.find((s) => s.id === id);
    expect(await read()).toMatchObject({ title: "b".repeat(200), note: "m".repeat(4000) });

    const before = await tripState(h.owner, tripId);
    const row = await stopRow(id);
    for (const change of [
      { type: "stop.update", stopId: id, title: "c".repeat(201) },
      { type: "stop.update", stopId: id, note: "o".repeat(4001) },
    ]) {
      const reply = await h.change(alice, tripId, [change]);
      expect(reply.status, JSON.stringify(Object.keys(change))).toBe(400);
      expect(reply.body.code).toBe("invalid_request");
    }
    expect(await tripState(h.owner, tripId)).toEqual(before);
    expect(await stopRow(id)).toEqual(row);
    expect(await read()).toMatchObject({ title: "b".repeat(200), note: "m".repeat(4000) });
  });

  it("stop.move after itself is 409 even when the anchor id differs only in case", async () => {
    const tripId = await h.createTrip(alice, twoZones());
    const a = newId();
    const b = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: a, title: "A" }),
      stopAdd({ id: b, afterStopId: a, title: "B" }),
    ]);
    const before = await tripState(h.owner, tripId);
    const rowsBefore = [await stopRow(a), await stopRow(b)];
    for (const anchor of [b, b.toUpperCase()]) {
      const reply = await h.change(alice, tripId, [
        { type: "stop.move", stopId: b, date: "2027-02-18", afterStopId: anchor },
      ]);
      expect(reply.status, anchor).toBe(409);
      expect(reply.body.code).toBe("conflict");
    }
    expect(await tripState(h.owner, tripId)).toEqual(before);
    expect([await stopRow(a), await stopRow(b)]).toEqual(rowsBefore);
  });

  it("afterStopId on another day is 409 and nothing changes", async () => {
    const tripId = await h.createTrip(alice, twoZones());
    const a = newId();
    const b = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: a, title: "A" }),
      stopAdd({ id: b, date: "2027-02-19", title: "B" }),
    ]);
    const before = await tripState(h.owner, tripId);
    const add = await h.change(alice, tripId, [stopAdd({ date: "2027-02-19", afterStopId: a })]);
    expect(add.status).toBe(409);
    expect(add.body.code).toBe("conflict");
    const move = await h.change(alice, tripId, [
      { type: "stop.move", stopId: b, date: "2027-02-19", afterStopId: a },
    ]);
    expect(move.status).toBe(409);
    expect(await tripState(h.owner, tripId)).toEqual(before);
  });

  it("takes the covering city's zone when tz is omitted; an unknown zone is 400", async () => {
    const tripId = await h.createTrip(alice, twoZones());
    const tokyoDay = newId();
    const sharedDay = newId();
    const seoulDay = newId();
    const listed = newId();
    const explicit = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: tokyoDay, date: "2027-02-18" }),
      stopAdd({ id: sharedDay, date: "2027-02-21" }),
      stopAdd({ id: seoulDay, date: "2027-02-24" }),
      stopAdd({ id: listed, date: null }),
      stopAdd({ id: explicit, date: "2027-02-18", afterStopId: tokyoDay, tz: "Europe/Paris" }),
    ]);
    expect((await stopRow(tokyoDay))?.tz).toBe("Asia/Tokyo");
    // A shared travel day uses the city that starts later.
    expect((await stopRow(sharedDay))?.tz).toBe("Asia/Seoul");
    expect((await stopRow(seoulDay))?.tz).toBe("Asia/Seoul");
    // An unscheduled stop uses the first city's zone.
    expect((await stopRow(listed))?.tz).toBe("Asia/Tokyo");
    expect((await stopRow(explicit))?.tz).toBe("Europe/Paris");

    const before = await tripState(h.owner, tripId);
    const bad = await h.change(alice, tripId, [stopAdd({ tz: "Mars/Olympus_Mons" })]);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_request");
    expect(await tripState(h.owner, tripId)).toEqual(before);
  });

  it("with no live city, an explicit zone succeeds and an omitted zone is 409 with no writes", async () => {
    const tripId = await h.createTrip(alice, { startDate: "2027-02-17", endDate: "2027-02-20" });
    const ok = newId();
    await h.apply(alice, tripId, [stopAdd({ id: ok, tz: "Asia/Tokyo" })]);
    expect((await stopRow(ok))?.tz).toBe("Asia/Tokyo");
    const before = await tripState(h.owner, tripId);
    const reply = await h.change(alice, tripId, [stopAdd({})]);
    expect(reply.status).toBe(409);
    expect(await tripState(h.owner, tripId)).toEqual(before);
  });

  it("keeps city order through city.add and city.update, and picks the later city on shared dates", async () => {
    const first = {
      id: newId(),
      name: "First",
      tz: "Asia/Tokyo",
      startDate: "2027-02-17",
      endDate: "2027-02-19",
    };
    const second = {
      id: newId(),
      name: "Second",
      tz: "Asia/Seoul",
      startDate: "2027-02-17",
      endDate: "2027-02-19",
    };
    const tripId = await h.createTrip(alice, {
      startDate: "2027-02-17",
      endDate: "2027-02-27",
      cities: [first, second],
    });
    const third = newId();
    await h.apply(alice, tripId, [
      {
        type: "city.add",
        id: third,
        name: "Third",
        tz: "Asia/Manila",
        startDate: "2027-02-17",
        endDate: "2027-02-20",
      },
    ]);
    await h.apply(alice, tripId, [{ type: "city.update", cityId: third, name: "Third city" }]);
    const read = await h.itinerary(alice, tripId);
    expect(read.cities.map((c) => c.id)).toEqual([first.id, second.id, third]);
    // All three share the 17th and start the same day: the last in sort order wins.
    expect(read.days.find((d) => d.date === "2027-02-17")?.cityId).toBe(third);
    const shared = newId();
    const uncovered = newId();
    await h.apply(alice, tripId, [
      stopAdd({ id: shared, date: "2027-02-17" }),
      stopAdd({ id: uncovered, date: "2027-02-25" }),
    ]);
    expect((await stopRow(shared))?.tz).toBe("Asia/Manila");
    // No city covers the 25th: the first live city's zone.
    expect(read.days.find((d) => d.date === "2027-02-25")?.cityId).toBeNull();
    expect((await stopRow(uncovered))?.tz).toBe("Asia/Tokyo");
  });
});
