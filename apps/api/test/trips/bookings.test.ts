import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BOOKING_TYPES,
  type BookingTypeName,
  bookingAdd,
  dataQueries,
  type EndFields,
  expectRefused,
  type Harness,
  harness,
  newId,
  type PartFields,
  stopAdd,
  type TestUser,
  tokyoKyoto,
  tripState,
} from "./harness.ts";

/* STU-932: AC2 each type reads back as typed, AC5 update changes only what is sent, AC9 who can
 * read and write (the booking half; the change types are in permissions.test.ts). */

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

async function bookingRow(id: string): Promise<Record<string, unknown>> {
  const [row] = await h.owner<Record<string, unknown>[]>`
    SELECT type::text, status::text, provider, confirmation_code, details, details_version,
           source::text, created_by, starts_at, ends_at, estimate_key, inbound_message_id, deleted_at
      FROM app.booking WHERE id = ${id}`;
  if (row === undefined) throw new Error("no booking row");
  return row;
}

const NO_END = { time: null, name: null, airport: null, terminal: null, address: null };
/** A part with every field present, as the read gives it. */
const filled = (part: PartFields) => ({
  number: part.number ?? null,
  start: { ...NO_END, ...part.start },
  end: part.end ? { ...NO_END, ...part.end } : null,
});

/** One part of each type with every field set. */
function fullPart(type: BookingTypeName): PartFields {
  const start: EndFields = {
    date: "2027-02-18",
    time: "09:05",
    tz: "Asia/Manila",
    name: `${type} start`,
    airport: "MNL",
    terminal: "Terminal 1",
    address: "1 Start Street",
  };
  const end: EndFields = {
    date: "2027-02-19",
    time: "14:10",
    tz: "Asia/Tokyo",
    name: `${type} end`,
    airport: "HND",
    terminal: "3",
    address: "2 End Street",
  };
  return { number: "ZZ 428", start, end };
}

describe("each type reads back as typed", () => {
  it.each(BOOKING_TYPES)(
    "a %s with every field set, and one with only its required fields",
    async (type) => {
      const tripId = await h.createTrip(alice, tokyoKyoto());
      const stopId = newId();
      const full = bookingAdd(type, {
        title: "Everything",
        parts: [fullPart(type)],
        status: "confirmed",
        paid: true,
        provider: "Example Provider",
        confirmationCode: "AB12CD",
        note: "Aisle\nand window",
        price: { amountMinor: 123_456, currency: "JPY" },
        stopIds: [stopId],
      });
      const least = bookingAdd(type);
      await h.apply(alice, tripId, [stopAdd({ id: stopId }), full, least]);

      const byId = new Map((await h.bookings(alice, tripId)).map((b) => [b.id, b]));
      expect(byId.size).toBe(2);
      expect(byId.get(full.id)).toEqual({
        id: full.id,
        bookingType: type,
        status: "confirmed",
        title: "Everything",
        provider: "Example Provider",
        confirmationCode: "AB12CD",
        note: "Aisle\nand window",
        parts: [fullPart(type)],
        paid: true,
        price: { amountMinor: 123_456, currency: "JPY" },
        stopIds: [stopId],
        files: [],
      });
      expect(byId.get(least.id)).toEqual({
        id: least.id,
        bookingType: type,
        status: "pending_confirm",
        title: "Booking",
        provider: null,
        confirmationCode: null,
        note: null,
        parts: least.parts.map(filled),
        paid: false,
        price: null,
        stopIds: [],
        files: [],
      });

      for (const id of [full.id, least.id]) {
        const row = await bookingRow(id);
        expect(row).toMatchObject({
          type,
          source: "manual",
          details_version: 1,
          created_by: alice.id,
          starts_at: null,
          ends_at: null,
          estimate_key: null,
          inbound_message_id: null,
          deleted_at: null,
        });
        expect(Object.keys(row.details as object).sort()).toEqual([
          "note",
          "paid",
          "parts",
          "price",
          "title",
        ]);
      }
      const [others] = await h.owner<{ segments: number; travelers: number }[]>`
      SELECT (SELECT count(*)::int FROM app.flight_segment WHERE trip_id = ${tripId}) AS segments,
             (SELECT count(*)::int FROM app.booking_traveler WHERE trip_id = ${tripId}) AS travelers`;
      expect(others).toEqual({ segments: 0, travelers: 0 });
    },
  );

  it("null means the same as left out for every nullable field", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const none = { time: null, name: null, airport: null, terminal: null, address: null };
    const add = bookingAdd("other", {
      provider: null,
      confirmationCode: null,
      note: null,
      price: null,
      parts: [
        { number: null, start: { date: "2027-02-18", tz: "Asia/Tokyo", ...none }, end: null },
      ],
    });
    await h.apply(alice, tripId, [add]);
    const [read] = await h.bookings(alice, tripId);
    expect(read).toMatchObject({ provider: null, confirmationCode: null, note: null, price: null });
    expect(read?.parts).toEqual(add.parts);
  });

  it("a return flight with one connection is one booking with four parts in the order sent", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const end = (date: string, time: string, tz: string, airport: string) => ({
      date,
      time,
      tz,
      airport,
    });
    const parts = [
      {
        number: "ZZ 1",
        start: end("2027-02-17", "08:00", "Asia/Manila", "MNL"),
        end: end("2027-02-17", "10:00", "Asia/Taipei", "TPE"),
      },
      {
        number: "ZZ 2",
        start: end("2027-02-17", "12:00", "Asia/Taipei", "TPE"),
        end: end("2027-02-17", "16:00", "Asia/Tokyo", "HND"),
      },
      {
        number: "ZZ 3",
        start: end("2027-02-27", "09:00", "Asia/Tokyo", "HND"),
        end: end("2027-02-27", "11:30", "Asia/Taipei", "TPE"),
      },
      {
        number: "ZZ 4",
        start: end("2027-02-27", "13:00", "Asia/Taipei", "TPE"),
        end: end("2027-02-27", "15:00", "Asia/Manila", "MNL"),
      },
    ];
    await h.apply(alice, tripId, [bookingAdd("flight", { parts })]);
    const bookings = await h.bookings(alice, tripId);
    expect(bookings).toHaveLength(1);
    expect(bookings[0]?.parts).toEqual(parts.map(filled));
  });
});

describe("update changes only what is sent", () => {
  async function full() {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const stopId = newId();
    const add = bookingAdd("flight", {
      parts: [fullPart("flight")],
      status: "confirmed",
      paid: true,
      provider: "Example Air",
      confirmationCode: "AB12CD",
      note: "First",
      price: { amountMinor: 5_000, currency: "PHP" },
      stopIds: [stopId],
    });
    await h.apply(alice, tripId, [stopAdd({ id: stopId }), add]);
    const [before] = await h.bookings(alice, tripId);
    if (before === undefined) throw new Error("no booking");
    const update = async (fields: Record<string, unknown>) => {
      await h.apply(alice, tripId, [{ type: "booking.update", bookingId: add.id, ...fields }]);
      const [after] = await h.bookings(alice, tripId);
      return after;
    };
    return { tripId, stopId, id: add.id, before, update };
  }

  it("each field on its own, with every other field and the links as they were", async () => {
    const { before, update, stopId } = await full();
    expect(before.stopIds).toEqual([stopId]);
    let expected = before;
    for (const fields of [
      { note: "Second" },
      { title: "Renamed" },
      { provider: "Other Air" },
      { confirmationCode: "ZZ99" },
      { paid: false },
      { price: { amountMinor: 0, currency: "JPY" } },
      { status: "pending_confirm" },
      // `parts` replaces them all: the second list is shorter in fields and in parts.
      { parts: [filled({ ...fullPart("flight"), number: "ZZ 1" })] },
    ]) {
      expected = { ...expected, ...fields };
      expect(await update(fields), JSON.stringify(fields)).toEqual(expected);
    }
  });

  it("null clears the provider, the code, the note and the price", async () => {
    const { before, update } = await full();
    let expected = before;
    for (const field of ["provider", "confirmationCode", "note", "price"] as const) {
      expect(before[field]).not.toBeNull();
      expected = { ...expected, [field]: null };
      expect(await update({ [field]: null }), field).toEqual(expected);
    }
  });

  it("parts replaces every part", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const out = fullPart("flight");
    const back: PartFields = {
      start: { date: "2027-02-27", time: "09:00", tz: "Asia/Tokyo", airport: "HND" },
      end: { date: "2027-02-27", time: "13:00", tz: "Asia/Manila", airport: "MNL" },
    };
    const add = bookingAdd("flight", { parts: [out, back] });
    await h.apply(alice, tripId, [add]);
    await h.apply(alice, tripId, [{ type: "booking.update", bookingId: add.id, parts: [back] }]);
    expect((await h.bookings(alice, tripId))[0]?.parts).toEqual([filled(back)]);
  });

  it("each of the six moves between two statuses works", async () => {
    const { before, update } = await full();
    const statuses = ["pending_confirm", "confirmed", "cancelled"];
    for (const from of statuses) {
      for (const to of statuses.filter((s) => s !== from)) {
        expect((await update({ status: from }))?.status).toBe(from);
        const moved = await update({ status: to });
        expect(moved, `${from} to ${to}`).toEqual({
          ...before,
          status: to,
          stopIds: moved?.stopIds,
        });
      }
    }
  });

  it("a removed booking is not listed, and updating or removing it is 404", async () => {
    const { tripId, id } = await full();
    await h.apply(alice, tripId, [{ type: "booking.remove", bookingId: id }]);
    expect(await h.bookings(alice, tripId)).toEqual([]);
    expect((await bookingRow(id)).deleted_at).not.toBeNull();
    await expectRefused(
      h,
      alice,
      tripId,
      [{ type: "booking.update", bookingId: id, note: "x" }],
      404,
    );
    await expectRefused(h, alice, tripId, [{ type: "booking.remove", bookingId: id }], 404);
  });

  it("trip dates do not limit bookings, and a booking outside them does not block a date change", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const home = bookingAdd("flight", {
      status: "confirmed",
      price: { amountMinor: 100, currency: "PHP" },
      parts: [
        {
          start: { date: "2027-02-27", time: "23:30", tz: "Asia/Tokyo", airport: "HND" },
          end: { date: "2027-02-28", time: "03:20", tz: "Asia/Manila", airport: "MNL" },
        },
      ],
    });
    await h.apply(alice, tripId, [home]);
    const stored = async () => (await tripState(h.owner, tripId)).booking_rows;
    const before = await stored();
    // Only the booking falls outside the new dates.
    const cities = await h.itinerary(alice, tripId);
    const shorter = (endDate: string) => [
      ...cities.cities.map((c) => ({ type: "city.remove", cityId: c.id })),
      { type: "trip.update", endDate },
    ];
    await h.apply(alice, tripId, shorter("2027-02-25"));
    expect(await stored()).toBe(before);
    expect(await h.bookings(alice, tripId)).toHaveLength(1);
    // A scheduled stop outside still refuses it.
    await h.apply(alice, tripId, [stopAdd({ date: "2027-02-25", tz: "Asia/Tokyo" })]);
    await expectRefused(h, alice, tripId, [{ type: "trip.update", endDate: "2027-02-24" }], 409);
  });
});

describe("who can read and write", () => {
  it("all four roles read the same list, codes included; travelers and viewers cannot write", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const add = bookingAdd("flight", { confirmationCode: "SECRET1", provider: "Example Air" });
    await h.apply(alice, tripId, [add]);
    const own = await h.call(alice, "GET", `/v1/trips/${tripId}/bookings`);
    expect(JSON.stringify(own.body)).toContain("SECRET1");
    for (const role of ["co_admin", "traveler", "viewer"]) {
      const member = await h.user();
      await h.addMember(tripId, member, role);
      const read = await h.call(member, "GET", `/v1/trips/${tripId}/bookings`);
      expect([read.status, read.body], role).toEqual([200, own.body]);
      if (role === "co_admin") continue;
      for (const change of [
        bookingAdd("other"),
        { type: "booking.update", bookingId: add.id, note: "x" },
        { type: "booking.remove", bookingId: add.id },
      ]) {
        await expectRefused(h, member, tripId, [change], 403);
      }
    }
  });

  it("a non-member, an unknown trip and a deleted trip get the same 404; no bearer is 401", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const deleted = await h.createTrip(alice, tokyoKyoto());
    await h.apply(alice, tripId, [bookingAdd()]);
    await h.apply(alice, deleted, [bookingAdd(), { type: "trip.delete" }]);
    const stranger = await h.user();
    const unknown = await h.call(alice, "GET", `/v1/trips/${newId()}/bookings`);
    expect([unknown.status, unknown.body.code]).toEqual([404, "not_found"]);
    for (const [user, id] of [
      [stranger, tripId],
      [alice, deleted],
    ] as const) {
      const reply = await h.call(user, "GET", `/v1/trips/${id}/bookings`);
      expect([reply.status, reply.body]).toEqual([404, unknown.body]);
    }
    expect((await h.call(null, "GET", `/v1/trips/${tripId}/bookings`)).status).toBe(401);
  });

  it("trip B's booking cannot be updated or removed through trip A", async () => {
    const a = await h.createTrip(alice, tokyoKyoto());
    const b = await h.createTrip(alice, tokyoKyoto());
    const add = bookingAdd("flight", {
      status: "confirmed",
      price: { amountMinor: 1, currency: "PHP" },
    });
    await h.apply(alice, b, [add]);
    for (const change of [
      { type: "booking.update", bookingId: add.id, note: "Hijack" },
      { type: "booking.remove", bookingId: add.id },
    ]) {
      await expectRefused(h, alice, a, [change], 404, [a, b]);
    }
    expect(await h.bookings(alice, a)).toEqual([]);
  });

  it("the read sends two statements, with no bookings and with 20", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const read = async () => {
      h.resetQueries();
      const found = await h.bookings(alice, tripId);
      const sent = dataQueries(h.queries);
      expect(sent, sent.join("\n---\n")).toHaveLength(2);
      expect(sent[0]).toContain("user_identity");
      expect(sent[1]).toContain("app.booking");
      return found.length;
    };
    expect(await read()).toBe(0);
    const stops = Array.from({ length: 20 }, () => stopAdd());
    await h.apply(alice, tripId, [
      ...stops,
      ...stops.map((s) => bookingAdd("other", { stopIds: [s.id] })),
    ]);
    expect(await read()).toBe(20);
  });

  it("orders by the first part's printed date, then time with no time first, then id", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const ids = [newId(), newId(), newId(), newId(), newId(), newId()].sort();
    const [a, b, c, d, e, f] = ids as [string, string, string, string, string, string];
    const at = (id: string, date: string, time?: string, tz = "Asia/Tokyo") =>
      bookingAdd("other", { id, parts: [{ start: { date, tz, ...(time ? { time } : {}) } }] });
    // Sent so that neither the order sent nor the order of the ids is the answer. The last two
    // have the same printed time in zones 19 hours apart: only the id decides.
    await h.apply(alice, tripId, [
      at(e, "2027-02-20", "09:00", "Asia/Tokyo"),
      at(a, "2027-02-20", "00:00"),
      at(f, "2027-02-19", "23:59"),
      at(d, "2027-02-20", "09:00", "Pacific/Honolulu"),
      at(c, "2027-02-20"),
      at(b, "2027-02-20", "08:59"),
    ]);
    expect((await h.bookings(alice, tripId)).map((x) => x.id)).toEqual([f, c, a, b, d, e]);
  });

  it("has the itinerary's Cache-Control, is 304 to its ETag, and a new ETag when only a link changes", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const stop = stopAdd();
    const add = bookingAdd();
    await h.apply(alice, tripId, [stop, add]);
    const path = `/v1/trips/${tripId}/bookings`;
    const first = await h.call(alice, "GET", path);
    const itinerary = await h.call(alice, "GET", `/v1/trips/${tripId}`);
    expect(first.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(first.headers.get("Cache-Control")).toBe(itinerary.headers.get("Cache-Control"));
    const etag = first.headers.get("ETag") ?? "";
    expect(etag).toMatch(/^W\/"/);
    const again = await h.call(alice, "GET", path, undefined, {
      headers: { "If-None-Match": etag },
    });
    expect([again.status, again.body]).toEqual([304, {}]);
    await h.apply(alice, tripId, [
      { type: "booking.update", bookingId: add.id, stopIds: [stop.id] },
    ]);
    const linked = await h.call(alice, "GET", path, undefined, {
      headers: { "If-None-Match": etag },
    });
    expect(linked.status).toBe(200);
    expect(linked.headers.get("ETag")).not.toBe(etag);
  });

  it("gives an unknown booking id 404", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const bookingId = randomUUID();
    await expectRefused(h, alice, tripId, [{ type: "booking.remove", bookingId }], 404);
  });
});
