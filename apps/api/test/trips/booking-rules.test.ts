import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BOOKING_TYPES,
  type BookingTypeName,
  bookingAdd,
  type EndFields,
  expectRefused,
  type Harness,
  harness,
  newId,
  type PartFields,
  smallestParts,
  type TestUser,
  tokyoKyoto,
} from "./harness.ts";

/* STU-932: AC3 rules by type and AC4 time order (the API half). */

let h: Harness;
let alice: TestUser;
let tripId: string;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
  tripId = await h.createTrip(alice, tokyoKyoto());
});

afterAll(async () => {
  await h.close();
});

const refused = (change: unknown, status: number) =>
  expectRefused(h, alice, tripId, [change], status);

const firstPart = (type: BookingTypeName): PartFields & { end: EndFields } => {
  const part = smallestParts(type)[0];
  if (part === undefined) throw new Error("no part");
  return part as PartFields & { end: EndFields };
};

describe("rules by type", () => {
  it.each(BOOKING_TYPES)("the smallest valid %s is accepted", async (type) => {
    await h.apply(alice, tripId, [bookingAdd(type)]);
  });

  /** What each type needs beyond the request's shape, one missing thing at a time. */
  const missing: [
    BookingTypeName,
    string,
    (part: PartFields & { end: EndFields }) => PartFields,
  ][] = [
    ...(["flight", "train", "hotel"] as const).map((type): (typeof missing)[number] => [
      type,
      "end",
      ({ end: _end, ...part }) => part,
    ]),
    ...(
      [
        ["flight", "start", "time"],
        ["flight", "start", "airport"],
        ["flight", "end", "time"],
        ["flight", "end", "airport"],
        ["train", "start", "time"],
        ["train", "start", "name"],
        ["train", "end", "time"],
        ["train", "end", "name"],
        ["restaurant", "start", "time"],
      ] as const
    ).map(([type, side, field]): (typeof missing)[number] => [
      type,
      `${side} ${field}`,
      (part) => ({ ...part, [side]: { ...part[side], [field]: null } }),
    ]),
  ];

  it.each(missing)(
    "a %s without its %s is 409, on add and on update",
    async (type, _what, drop) => {
      const broken = [drop(firstPart(type))];
      await refused(bookingAdd(type, { parts: broken }), 409);
      const valid = bookingAdd(type);
      await h.apply(alice, tripId, [valid]);
      await refused({ type: "booking.update", bookingId: valid.id, parts: broken }, 409);
    },
  );

  it("a rule applies to every part, not only the first", async () => {
    const good = firstPart("flight");
    const later: PartFields = {
      start: { date: "2027-02-27", time: "09:00", tz: "Asia/Tokyo", airport: "HND" },
      end: { date: "2027-02-27", time: "13:00", tz: "Asia/Manila" },
    };
    await refused(bookingAdd("flight", { parts: [good, later] }), 409);
  });

  it.each(["hotel", "restaurant", "activity", "other"] as const)(
    "two parts for a %s are 409",
    async (type) => {
      await refused(bookingAdd(type, { parts: [firstPart(type), firstPart(type)] }), 409);
    },
  );

  it("a hotel that ends on its start date, or before it, is 409", async () => {
    const tz = "Asia/Tokyo";
    for (const end of ["2027-02-17", "2027-02-16"]) {
      const parts = [{ start: { date: "2027-02-17", tz }, end: { date: end, tz } }];
      await refused(bookingAdd("hotel", { parts }), 409);
    }
    // With times that are in order, the same date is still refused.
    const sameDay = [
      {
        start: { date: "2027-02-17", time: "10:00", tz },
        end: { date: "2027-02-17", time: "20:00", tz },
      },
    ];
    await refused(bookingAdd("hotel", { parts: sameDay }), 409);
  });

  it("a used id is 409, a removed booking's and another trip's included", async () => {
    const live = bookingAdd();
    const removed = bookingAdd();
    const other = bookingAdd();
    const otherTrip = await h.createTrip(alice, tokyoKyoto());
    await h.apply(alice, otherTrip, [other]);
    await h.apply(alice, tripId, [
      live,
      removed,
      { type: "booking.remove", bookingId: removed.id },
    ]);
    for (const id of [live.id, removed.id, other.id, live.id.toUpperCase()]) {
      await refused(bookingAdd("other", { id }), 409);
    }
  });

  it("takes 12 parts and 20 stopIds", async () => {
    const tz = "UTC";
    const parts = Array.from({ length: 12 }, (_, i) => {
      const hour = (n: number) => `${String(n).padStart(2, "0")}:00`;
      return {
        start: { date: "2027-02-18", time: hour(i), tz, airport: "AAA" },
        end: { date: "2027-02-18", time: hour(i + 1), tz, airport: "BBB" },
      };
    });
    await h.apply(alice, tripId, [bookingAdd("flight", { parts })]);
    await refused(bookingAdd("flight", { parts: [...parts, ...parts.slice(0, 1)] }), 400);
    // Twenty entries are a valid shape; the unknown stop is then 404.
    const stopIds = Array.from({ length: 20 }, () => newId());
    await refused(bookingAdd("flight", { stopIds }), 404);
    await refused(bookingAdd("flight", { stopIds: [...stopIds, newId()] }), 400);
  });

  it("a bad shape is 400, on add and on update", async () => {
    const live = bookingAdd("other");
    await h.apply(alice, tripId, [live]);
    const on = (start: Record<string, unknown>) => [
      { start: { date: "2027-02-18", tz: "Asia/Tokyo", ...start } },
    ];
    const both: Record<string, unknown>[] = [
      { parts: [] },
      { parts: null },
      { status: null },
      { paid: null },
      { stopIds: null },
      { title: null },
      { title: "  " },
      { parts: on({ tz: "Asia/Nowhere" }) },
      { parts: on({ time: "24:00" }) },
      { parts: on({ date: "2027-02-30" }) },
      { parts: on({ airport: "hnd" }) },
      { parts: [{ ...on({})[0], number: "x".repeat(21) }] },
      { price: { amountMinor: -1, currency: "PHP" } },
      { price: { amountMinor: 1.5, currency: "PHP" } },
      { price: { amountMinor: 1_000_000_000_001, currency: "PHP" } },
      { provider: "x".repeat(121) },
      { confirmationCode: "x".repeat(65) },
    ];
    for (const fields of both) {
      await refused(bookingAdd("other", fields), 400);
      await refused({ type: "booking.update", bookingId: live.id, ...fields }, 400);
    }
    await refused({ ...bookingAdd("other"), bookingType: "car" }, 400);
    await refused(bookingAdd("other", { status: "cancelled" }), 400);
    for (const field of ["id", "bookingType", "title", "parts"]) {
      const { [field]: _left, ...rest } = bookingAdd("other") as Record<string, unknown>;
      await refused(rest, 400);
    }
  });

  it("a NUL in any text field is 400, on add and on update", async () => {
    const live = bookingAdd("other");
    await h.apply(alice, tripId, [live]);
    const bad = "AB\u0000C";
    const at = { date: "2027-02-18", tz: "Asia/Tokyo" };
    const fields: Record<string, unknown>[] = [
      { title: bad },
      { provider: bad },
      { confirmationCode: bad },
      { note: bad },
      { parts: [{ number: bad, start: at }] },
      ...["name", "terminal", "address"].flatMap((field) => [
        { parts: [{ start: { ...at, [field]: bad } }] },
        { parts: [{ start: at, end: { ...at, [field]: bad } }] },
      ]),
    ];
    for (const field of fields) {
      await refused(bookingAdd("other", field), 400);
      await refused({ type: "booking.update", bookingId: live.id, ...field }, 400);
    }
  });

  it("an update holding only bookingType leaves the booking's fields as they were", async () => {
    const live = bookingAdd("flight", { note: "Same", provider: "Example Air" });
    await h.apply(alice, tripId, [live]);
    const read = async () => (await h.bookings(alice, tripId)).find((b) => b.id === live.id);
    const before = await read();
    await h.apply(alice, tripId, [
      { type: "booking.update", bookingId: live.id, bookingType: "hotel" },
    ]);
    expect(before?.bookingType).toBe("flight");
    expect(await read()).toEqual(before);
  });
});

describe("time order", () => {
  const MNL = "Asia/Manila";
  const TYO = "Asia/Tokyo";
  const HNL = "Pacific/Honolulu";
  const NYC = "America/New_York";
  /** A flight part from `start` to `end`, each `[date, time, zone]`. */
  const leg = (start: [string, string, string], end: [string, string, string]): PartFields => ({
    start: { date: start[0], time: start[1], tz: start[2], airport: "AAA" },
    end: { date: end[0], time: end[1], tz: end[2], airport: "BBB" },
  });
  const first = leg(["2027-10-04", "08:00", MNL], ["2027-10-04", "13:00", TYO]);

  it.each([
    ["overnight", [leg(["2027-10-04", "23:50", MNL], ["2027-10-05", "05:10", TYO])]],
    ["back over the date line", [leg(["2027-10-08", "21:30", TYO], ["2027-10-08", "09:50", HNL])]],
    ["across a repeated hour", [leg(["2027-11-07", "01:50", NYC], ["2027-11-07", "01:20", NYC])]],
    ["from a skipped time", [leg(["2027-03-14", "02:30", NYC], ["2027-03-14", "03:15", NYC])]],
    [
      "leaving the moment the last one lands",
      [first, leg(["2027-10-04", "12:00", MNL], ["2027-10-04", "14:00", MNL])],
    ],
    [
      // Landing is after 06:10 UTC only at the second 01:50 (06:50 UTC), and leaving at 01:20 is
      // then too early at either reading. Each pair on its own has a reading that fits.
      "whose pairs each fit, though no one reading fits the whole chain",
      [
        leg(["2027-11-07", "06:10", "UTC"], ["2027-11-07", "01:50", NYC]),
        leg(["2027-11-07", "01:20", NYC], ["2027-11-07", "02:00", NYC]),
      ],
    ],
  ])("accepts a flight %s, stored as printed", async (_what, parts) => {
    const add = bookingAdd("flight", { parts });
    await h.apply(alice, tripId, [add]);
    const read = (await h.bookings(alice, tripId)).find((b) => b.id === add.id);
    expect(read?.parts).toMatchObject(parts);
  });

  it.each([
    [
      "landing the moment it leaves",
      [leg(["2027-10-04", "14:30", MNL], ["2027-10-04", "15:30", TYO])],
    ],
    ["landing before it leaves", [leg(["2027-11-07", "01:50", NYC], ["2027-11-07", "00:40", NYC])]],
    [
      "leaving a minute before the last one lands",
      [first, leg(["2027-10-04", "11:59", MNL], ["2027-10-04", "14:00", MNL])],
    ],
  ])("refuses a flight %s", async (_what, parts) => {
    await refused(bookingAdd("flight", { parts }), 409);
  });

  it("holds for a train's next part, a restaurant and an activity too", async () => {
    const named = (part: PartFields): PartFields => ({
      start: { ...part.start, airport: null, name: "A" },
      end: part.end ? { ...part.end, airport: null, name: "B" } : null,
    });
    const overlap = [first, leg(["2027-10-04", "11:59", MNL], ["2027-10-04", "14:00", MNL])];
    await refused(bookingAdd("train", { parts: overlap.map(named) }), 409);
    const backwards = leg(["2027-10-04", "20:00", TYO], ["2027-10-04", "19:00", TYO]);
    await refused(bookingAdd("restaurant", { parts: [backwards] }), 409);
    await refused(bookingAdd("activity", { parts: [backwards] }), 409);
  });

  it("with no time at the end, only the dates are compared", async () => {
    const activity = (endDate: string) =>
      bookingAdd("activity", {
        parts: [
          {
            start: { date: "2027-10-04", time: "18:00", tz: TYO },
            end: { date: endDate, tz: TYO },
          },
        ],
      });
    await h.apply(alice, tripId, [activity("2027-10-04")]);
    await refused(activity("2027-10-03"), 409);
  });
});
