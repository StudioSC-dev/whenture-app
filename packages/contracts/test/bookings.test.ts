import { describe, expect, it } from "vitest";
import {
  BookingAddChange,
  BookingDetails,
  BookingFile,
  BookingFileForm,
  BookingsResponse,
  BookingUpdateChange,
  MAX_AMOUNT_MINOR,
} from "../src/index.ts";

const id = "0192f3a4-7b1c-7d2e-9a3b-4c5d6e7f8a9b";
const start = { date: "2027-02-18", tz: "Asia/Tokyo" };
const add = { type: "booking.add", id, bookingType: "other", title: "Tea", parts: [{ start }] };
const update = { type: "booking.update", bookingId: id };

const adds = (fields: Record<string, unknown>) =>
  BookingAddChange.safeParse({ ...add, ...fields }).success;
const updates = (fields: Record<string, unknown>) =>
  BookingUpdateChange.safeParse({ ...update, ...fields }).success;

describe("booking contract", () => {
  it("needs only an id, a type, a title and one part with a date and a zone", () => {
    expect(adds({})).toBe(true);
    for (const field of ["id", "bookingType", "title", "parts"]) {
      expect(adds({ [field]: undefined }), field).toBe(false);
    }
    for (const field of ["date", "tz"]) {
      expect(adds({ parts: [{ start: { ...start, [field]: undefined } }] }), field).toBe(false);
    }
  });

  it("refuses car, and cancelled on add only", () => {
    expect(adds({ bookingType: "car" })).toBe(false);
    expect(adds({ status: "cancelled" })).toBe(false);
    expect(adds({ status: "confirmed" })).toBe(true);
    expect(updates({ status: "cancelled" })).toBe(true);
  });

  it("takes null for the fields that can be empty and refuses it for the rest", () => {
    for (const check of [adds, updates]) {
      for (const field of ["provider", "confirmationCode", "note", "price"]) {
        expect(check({ [field]: null }), field).toBe(true);
      }
      for (const field of ["title", "parts", "status", "paid", "stopIds"]) {
        expect(check({ [field]: null }), field).toBe(false);
      }
    }
    const end = { ...start, time: null, name: null, airport: null, terminal: null, address: null };
    expect(adds({ parts: [{ number: null, start: end, end: null }] })).toBe(true);
  });

  it("keeps the limits of every field, on add and on update", () => {
    const part = { start };
    const on = (fields: Record<string, unknown>) => [{ start: { ...start, ...fields } }];
    const price = (amountMinor: number) => ({ amountMinor, currency: "JPY" });
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ provider: "x".repeat(120) }, { provider: "x".repeat(121) }],
      [{ confirmationCode: "x".repeat(64) }, { confirmationCode: "x".repeat(65) }],
      [{ price: price(0) }, { price: price(-1) }],
      [{ price: price(MAX_AMOUNT_MINOR) }, { price: price(MAX_AMOUNT_MINOR + 1) }],
      [{ parts: Array(12).fill(part) }, { parts: Array(13).fill(part) }],
      [{ parts: [part] }, { parts: [] }],
      [{ stopIds: Array(20).fill(id) }, { stopIds: Array(21).fill(id) }],
      [
        { parts: [{ ...part, number: "x".repeat(20) }] },
        { parts: [{ ...part, number: "x".repeat(21) }] },
      ],
      [{ parts: on({ time: "23:59" }) }, { parts: on({ time: "24:00" }) }],
      [{ parts: on({ airport: "HND" }) }, { parts: on({ airport: "HNDX" }) }],
      [{ parts: on({ date: "2028-02-29" }) }, { parts: on({ date: "2027-02-29" }) }],
      [{ parts: on({ tz: "America/New_York" }) }, { parts: on({ tz: "Asia/Nowhere" }) }],
    ];
    for (const [good, bad] of cases) {
      for (const check of [adds, updates]) {
        expect(check(good), JSON.stringify(good)).toBe(true);
        expect(check(bad), JSON.stringify(bad)).toBe(false);
      }
    }
  });

  it("refuses a NUL in every text field: Postgres cannot store one", () => {
    for (const check of [adds, updates]) {
      for (const text of ["\u0000", "AB\u0000C"]) {
        for (const field of ["title", "provider", "confirmationCode", "note"]) {
          expect(check({ [field]: "ABC" }), field).toBe(true);
          expect(check({ [field]: text }), field).toBe(false);
        }
        expect(check({ parts: [{ number: text, start }] })).toBe(false);
        for (const field of ["name", "terminal", "address"]) {
          expect(check({ parts: [{ start: { ...start, [field]: text } }] }), field).toBe(false);
          expect(check({ parts: [{ start, end: { ...start, [field]: text } }] })).toBe(false);
        }
      }
    }
  });

  it("stored details have every field present", () => {
    const end = { ...start, time: null, name: null, airport: null, terminal: null, address: null };
    const details = {
      title: "Tea",
      parts: [{ number: null, start: end, end: null }],
      paid: false,
      note: null,
      price: null,
    };
    expect(BookingDetails.safeParse(details).success).toBe(true);
    for (const field of Object.keys(details)) {
      expect(BookingDetails.safeParse({ ...details, [field]: undefined }).success, field).toBe(
        false,
      );
    }
    const { time: _time, ...noTime } = end;
    expect(
      BookingDetails.safeParse({ ...details, parts: [{ number: null, start: noTime, end: null }] })
        .success,
    ).toBe(false);
  });

  it("a response may carry a type or a status added later", () => {
    const end = { ...start, time: null, name: null, airport: null, terminal: null, address: null };
    const booking = {
      id,
      bookingType: "ferry",
      status: "on_hold",
      title: "Boat",
      provider: null,
      confirmationCode: null,
      note: null,
      parts: [{ number: null, start: end, end: null }],
      paid: false,
      price: null,
      stopIds: [],
      files: [],
    };
    expect(BookingsResponse.safeParse({ tripId: id, bookings: [booking] }).success).toBe(true);
    const { files: _files, ...noFiles } = booking;
    expect(BookingsResponse.safeParse({ tripId: id, bookings: [noFiles] }).success).toBe(false);
  });

  it("a file's type in a response may be one added later", () => {
    const file = {
      id,
      name: "ticket.pdf",
      contentType: "image/webp",
      sizeBytes: 1,
      addedAt: "2027-02-18T00:00:00.000Z",
    };
    expect(BookingFile.safeParse(file).success).toBe(true);
    for (const field of Object.keys(file)) {
      expect(BookingFile.safeParse({ ...file, [field]: undefined }).success, field).toBe(false);
    }
  });

  it("an upload needs a UUID v7 and a file", () => {
    const file = new File(["%PDF-"], "ticket.pdf");
    expect(BookingFileForm.safeParse({ id, file }).success).toBe(true);
    expect(BookingFileForm.safeParse({ id, file: "ticket.pdf" }).success).toBe(false);
    expect(BookingFileForm.safeParse({ id: crypto.randomUUID(), file }).success).toBe(false);
    expect(BookingFileForm.safeParse({ id }).success).toBe(false);
  });
});
