import { BookingAddChange, BookingUpdateChange } from "@whenture/contracts";
import { afterEach, describe, expect, test } from "vitest";
import {
  addBooking,
  addConnection,
  addReturn,
  type BookingValues,
  bookingErrors,
  bookingValues,
  changeEnd,
  freeStops,
  newBookingValues,
  type PartValues,
  uncoveredEstimate,
  updateBooking,
} from "../../src/routes/trips/booking-form.ts";
import { minutesBetween, momentsOf } from "../../src/routes/trips/booking-times.ts";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import { currencyDigits, parsePrice, priceText } from "../../src/routes/trips/price.ts";
import { at, booking, plan, stop } from "./plan.ts";

const MNL = "Asia/Manila";
const TYO = "Asia/Tokyo";
const HNL = "Pacific/Honolulu";
const NYC = "America/New_York";

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

type End = ReturnType<typeof at>;
const flightEnd = (when: string, tz: string) => at(when, tz, { airport: "AAA" });

/** What Save says about a booking with these ends, with each part's key as its number. */
function check(type: string, parts: [start: End, end?: End][]): Record<string, string> {
  const values = bookingValues(booking("Test", type, parts), "PHP");
  values.parts = values.parts.map((part, index) => ({ ...part, key: String(index + 1) }));
  return bookingErrors(type, values);
}

describe("mistakes are caught on the field: time order, as the API decides it", () => {
  const first: [End, End] = [
    flightEnd("2027-10-04 08:00", MNL),
    flightEnd("2027-10-04 13:00", TYO),
  ];

  test.each<[string, [End, End][]]>([
    ["overnight", [[flightEnd("2027-10-04 23:50", MNL), flightEnd("2027-10-05 05:10", TYO)]]],
    [
      "back over the date line",
      [[flightEnd("2027-10-08 21:30", TYO), flightEnd("2027-10-08 09:50", HNL)]],
    ],
    [
      "across a repeated hour",
      [[flightEnd("2027-11-07 01:50", NYC), flightEnd("2027-11-07 01:20", NYC)]],
    ],
    [
      "from a skipped time",
      [[flightEnd("2027-03-14 02:30", NYC), flightEnd("2027-03-14 03:15", NYC)]],
    ],
    [
      "leaving the moment the last one lands",
      [first, [flightEnd("2027-10-04 12:00", MNL), flightEnd("2027-10-04 14:00", MNL)]],
    ],
  ])("accepts a flight %s", (_what, parts) => {
    for (const tz of ["Asia/Manila", "America/New_York"]) {
      process.env.TZ = tz;
      expect(check("flight", parts), tz).toEqual({});
    }
  });

  test.each<[string, string, [End, End][]]>([
    [
      "landing the moment it leaves",
      "1.end.time",
      [[flightEnd("2027-10-04 14:30", MNL), flightEnd("2027-10-04 15:30", TYO)]],
    ],
    [
      "landing before it leaves",
      "1.end.time",
      [[flightEnd("2027-11-07 01:50", NYC), flightEnd("2027-11-07 00:40", NYC)]],
    ],
    [
      "leaving a minute before the last one lands",
      "2.start.time",
      [first, [flightEnd("2027-10-04 11:59", MNL), flightEnd("2027-10-04 14:00", MNL)]],
    ],
  ])("refuses a flight %s", (_what, field, parts) => {
    expect(Object.keys(check("flight", parts))).toEqual([field]);
  });

  test("with a time missing, only the dates count, and the same date is fine", () => {
    const start = at("2027-10-04 18:00", TYO);
    expect(check("activity", [[start, at("2027-10-04", TYO)]])).toEqual({});
    expect(Object.keys(check("activity", [[start, at("2027-10-03", TYO)]]))).toEqual([
      "1.end.date",
    ]);
  });

  test("a hotel compares dates only, and checks out on a later one", () => {
    const start = at("2027-10-04 15:00", TYO);
    expect(check("hotel", [[start, at("2027-10-05 11:00", TYO)]])).toEqual({});
    expect(check("hotel", [[at("2027-10-04", TYO), at("2027-10-05", TYO)]])).toEqual({});
    for (const end of ["2027-10-04 20:00", "2027-10-03"]) {
      expect(Object.keys(check("hotel", [[start, at(end, TYO)]])), end).toEqual(["1.end.date"]);
    }
  });

  test("a repeated or skipped time has two moments, and no duration is shown", () => {
    const iso = (when: string, tz: string) => {
      const moments = momentsOf(at(when, tz));
      return [moments?.earliest, moments?.latest].map((ms) => new Date(ms ?? 0).toISOString());
    };
    expect(iso("2027-11-07 01:50", NYC)).toEqual([
      "2027-11-07T05:50:00.000Z",
      "2027-11-07T06:50:00.000Z",
    ]);
    expect(iso("2027-03-14 02:30", NYC)).toEqual([
      "2027-03-14T06:30:00.000Z",
      "2027-03-14T07:30:00.000Z",
    ]);
    const between = (from: [string, string], to: [string, string]) =>
      minutesBetween(at(...from), at(...to));
    expect(between(["2027-10-04 23:50", MNL], ["2027-10-05 05:10", TYO])).toBe(260);
    expect(between(["2027-10-04 23:50", MNL], ["2027-10-05 05:10", MNL])).toBe(320);
    expect(between(["2027-11-07 01:50", NYC], ["2027-11-07 05:00", NYC])).toBeNull();
    expect(between(["2027-03-14 00:30", NYC], ["2027-03-14 02:30", NYC])).toBeNull();
    expect(between(["2027-10-04", MNL], ["2027-10-05 05:10", TYO])).toBeNull();
  });
});

describe("mistakes are caught on the field: each type's own rules", () => {
  const end = at("2027-10-05", TYO);

  test("what each type needs", () => {
    const found = (type: string) => Object.keys(check(type, [[end, at("2027-10-06", TYO)]]));
    expect(found("flight")).toEqual([
      "1.start.time",
      "1.start.airport",
      "1.end.time",
      "1.end.airport",
    ]);
    expect(found("train")).toEqual(["1.start.time", "1.start.name", "1.end.time", "1.end.name"]);
    expect(found("restaurant")).toEqual(["1.start.time"]);
    for (const type of ["hotel", "activity", "other"]) expect(found(type), type).toEqual([]);
  });

  test("a date, a zone and the limits of each text", () => {
    const values = newBookingValues("flight", plan(), undefined);
    const [part] = values.parts;
    if (!part?.end) throw new Error("a flight has an arrival");
    const long = {
      ...part,
      key: "1",
      number: "9".repeat(21),
      start: {
        ...part.start,
        name: "n".repeat(201),
        airport: "MANILA",
        terminal: "t".repeat(41),
        address: "a".repeat(501),
      },
    };
    expect(
      Object.keys(
        bookingErrors("flight", {
          ...values,
          title: "t".repeat(201),
          provider: "p".repeat(121),
          code: "c".repeat(65),
          note: "n".repeat(4001),
          parts: [long],
        }),
      ).sort(),
    ).toEqual(
      [
        "title",
        "provider",
        "code",
        "note",
        "1.number",
        ...["date", "time", "tz", "name", "airport", "terminal", "address"].map(
          (field) => `1.start.${field}`,
        ),
        ...["date", "time", "tz", "airport"].map((field) => `1.end.${field}`),
      ].sort(),
    );
    expect(bookingErrors("flight", { ...values, title: " " }).title).toBe("Enter a title");
  });
});

describe("prices are exact", () => {
  test.each([
    ["1234.50", "PHP", 123450],
    ["1,234.50", "PHP", 123450],
    ["1200", "JPY", 1200],
    ["1,000,000", "VND", 1_000_000],
    ["1,000,000", "IDR", 100_000_000],
    ["1,000", "HUF", 100_000],
    ["1.5", "KWD", 1500],
    ["0.29", "USD", 29],
    ["1.1", "USD", 110],
    ["0", "PHP", 0],
    ["10000000000", "PHP", 1_000_000_000_000],
    ["10,000,000,000.00", "PHP", 1_000_000_000_000],
    ["", "PHP", null],
  ])("%s %s is %s", (text, currency, amountMinor) => {
    expect(parsePrice(text, currency)).toEqual({ amountMinor });
  });

  test.each([
    ["10000000000.01", "PHP"],
    ["12.5", "JPY"],
    ["12.5", "VND"],
    ["1.005", "HUF"],
    ["1.0005", "KWD"],
    ["1.005", "PHP"],
    ["1,23.00", "PHP"],
    ["12,34", "PHP"],
    ["-1", "PHP"],
    ["1e3", "PHP"],
    ["abc", "PHP"],
    ["1.2.3", "PHP"],
    [",123", "PHP"],
  ])("%s %s is refused", (text, currency) => {
    expect(parsePrice(text, currency)).toEqual({ problem: expect.any(String) });
  });

  test("a stored price opens as text that reads back as the same amount", () => {
    for (const [amount, currency, text] of [
      [123450, "PHP", "1,234.50"],
      [29, "USD", "0.29"],
      [5, "USD", "0.05"],
      [0, "PHP", "0.00"],
      [1200000, "JPY", "1,200,000"],
      [1_000_000, "VND", "1,000,000"],
      [100_000_000, "IDR", "1,000,000.00"],
      [100_000, "HUF", "1,000.00"],
      [1500, "KWD", "1.500"],
      [1_000_000_000_000, "PHP", "10,000,000,000.00"],
    ] as const) {
      expect(priceText(amount, currency)).toBe(text);
      expect(parsePrice(text, currency)).toEqual({ amountMinor: amount });
    }
  });

  test.each([
    [0, "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF"],
    [2, "PHP USD EUR IDR HUF LAK MMK MGA COP IRR LBP PKR"],
    [3, "BHD IQD JOD KWD LYD OMR TND"],
    [4, "CLF UYW"],
  ])("%i digits, as ISO 4217 has it whatever the browser says: %s", (digits, currencies) => {
    for (const currency of currencies.split(" ")) {
      expect(currencyDigits(currency), currency).toBe(digits);
    }
  });

  test("the currency is checked only with a price, and an unknown stored one is kept", () => {
    const values = { ...newBookingValues("other", plan(), "2027-10-05"), title: "Pass" };
    expect(bookingErrors("other", { ...values, currency: "" })).toEqual({});
    for (const currency of ["", "PH", "XQZ"]) {
      expect(Object.keys(bookingErrors("other", { ...values, price: "5", currency }))).toEqual([
        "currency",
      ]);
    }
    expect(bookingErrors("other", { ...values, price: "5", currency: "XQZ" }, "XQZ")).toEqual({});
    expect(bookingErrors("other", { ...values, price: "5", currency: " php " })).toEqual({});
  });
});

describe("a new booking", () => {
  const start = (
    type: Parameters<typeof newBookingValues>[0],
    day: string | undefined,
    of = plan(),
  ) => {
    const [part] = newBookingValues(type, of, day).parts;
    return { date: part?.start.date, tz: part?.start.tz, end: part?.end?.tz ?? null };
  };

  test("starts on the day and in its own city's zone, except a flight or train", () => {
    expect(start("hotel", "2027-10-09")).toEqual({
      date: "2027-10-09",
      tz: "Asia/Bangkok",
      end: "Asia/Bangkok",
    });
    expect(start("activity", "2027-10-09")).toEqual({
      date: "2027-10-09",
      tz: "Asia/Bangkok",
      end: null,
    });
    const empty = { date: "", tz: null, end: null };
    expect(start("flight", "2027-10-09")).toEqual(empty);
    expect(start("train", "2027-10-09")).toEqual(empty);
    for (const day of [undefined, "2030-01-01", "x", "unscheduled"]) {
      expect(start("activity", day), day).toEqual(empty);
    }
    const gap = plan();
    gap.days = gap.days.map((day) => (day.date === "2027-10-09" ? { ...day, cityId: null } : day));
    expect(start("activity", "2027-10-09", gap)).toEqual({ ...empty, date: "2027-10-09" });
  });

  test("a connection starts where and when the last part ended, a return goes back undated", () => {
    const [one] = bookingValues(
      booking("Trip", "flight", [
        [
          at("2027-10-04 08:00", MNL, { airport: "MNL", name: "Manila", terminal: "3" }),
          at("2027-10-04 13:00", TYO, { airport: "HND", name: "Tokyo", terminal: "2" }),
        ],
      ]),
      "PHP",
    ).parts;
    if (!one) throw new Error("one part");
    const all: PartValues[] = addReturn(addConnection([one]));
    expect(all).toHaveLength(3);
    expect(new Set(all.map((part) => part.key)).size).toBe(3);
    const tokyo = { airport: "HND", name: "Tokyo", tz: TYO, time: "", terminal: "" };
    expect(all[1]?.start).toMatchObject({ ...tokyo, date: "2027-10-04" });
    expect(all[1]?.end).toMatchObject({ airport: "", tz: null, date: "" });
    // The connection has no arrival yet, so there is nothing to start the return from.
    expect(all[2]?.start).toMatchObject({ airport: "", tz: null, date: "", time: "" });
    expect(all[2]?.end).toMatchObject({ airport: "MNL", name: "Manila", tz: MNL, date: "" });
    expect(addReturn([one])[1]?.start).toMatchObject({ ...tokyo, date: "" });
  });

  test("is a change the API's schema accepts, as typed", () => {
    const id = uuidv7();
    const covered = stop(uuidv7());
    const values: BookingValues = {
      ...newBookingValues("restaurant", plan(), "2027-10-05"),
      title: " Dinner ",
      price: "1,234.50",
      currency: "php",
      stopIds: [covered.id, uuidv7()],
    };
    const [part] = values.parts;
    if (!part) throw new Error("one part");
    values.parts = [{ ...part, start: { ...part.start, time: "19:30" } }];
    // A chosen stop that is gone by the time of saving isn't sent.
    const change = addBooking("restaurant", values, { id, free: [covered] });
    expect(BookingAddChange.parse(change)).toEqual(change);
    expect(change).toEqual({
      type: "booking.add",
      id,
      bookingType: "restaurant",
      title: "Dinner",
      provider: null,
      confirmationCode: null,
      parts: [{ number: null, start: at("2027-10-05 19:30", TYO), end: null }],
      price: { amountMinor: 123450, currency: "PHP" },
      paid: false,
      note: null,
      stopIds: [covered.id],
      status: "pending_confirm",
    });
  });
});

describe("a hotel's check-out", () => {
  const hotel = (start: object, end: object) =>
    booking(uuidv7(), "hotel", [
      [at("2027-10-04 15:00", TYO, start), at("2027-10-08 11:00", TYO, end)],
    ]);
  const open = (stored: ReturnType<typeof booking>) => {
    const values = bookingValues(stored, "PHP");
    const [part] = values.parts;
    if (!part) throw new Error("one part");
    expect(updateBooking(stored.id, values, { ...values }, [])).toBeNull();
    return { values, part };
  };
  const there = { tz: MNL, name: "New name", address: "9 Example Street" };

  test("is in the check-in's zone, and follows it", () => {
    for (const { part } of [
      { part: newBookingValues("hotel", plan(), "2027-10-05").parts[0] },
      open(hotel({ name: "Example Hotel" }, {})),
    ]) {
      expect(part?.checkOut).toEqual({ same: ["tz"], own: [] });
      const moved = part && changeEnd(part, "start", there);
      expect(moved?.start).toMatchObject(there);
      // It had no name or address of its own, and still has none.
      expect(moved?.end).toMatchObject({ tz: MNL, name: "", address: "" });
      const timed = moved && changeEnd(moved, "end", { time: "10:00" });
      expect(timed?.end).toMatchObject({ tz: MNL, time: "10:00" });
      expect(timed?.start).toEqual(moved?.start);
    }
  });

  test("follows a name and address that are the check-in's", () => {
    const same = { name: "Example Hotel", address: "3 Example Street" };
    const { part } = open(hotel(same, same));
    expect(part.checkOut).toEqual({ same: ["tz", "name", "address"], own: [] });
    expect(changeEnd(part, "start", there).end).toMatchObject(there);
  });

  test("keeps and shows what is stored as its own, untouched by the check-in", () => {
    const own = { tz: "Asia/Bangkok", name: "Annex", address: "4 Example Street" };
    const { part } = open(hotel({ name: "Example Hotel" }, own));
    expect(part.checkOut).toEqual({ same: [], own: ["tz", "name", "address"] });
    expect(changeEnd(part, "start", there).end).toMatchObject(own);
  });

  test("is only a hotel's: a flight's arrival follows nothing", () => {
    const flight = booking(uuidv7(), "flight", [
      [flightEnd("2027-10-04 08:00", TYO), flightEnd("2027-10-04 09:00", TYO)],
    ]);
    expect(changeEnd(open(flight).part, "start", { tz: MNL }).end?.tz).toBe(TYO);
  });
});

describe("a correction sends only what changed", () => {
  const [one, two] = [stop(uuidv7()), stop(uuidv7())];
  const stored = booking(
    uuidv7(),
    "flight",
    [
      [
        at("2027-10-04 23:50", MNL, { airport: "MNL", terminal: "3" }),
        at("2027-10-05 05:10", TYO, { airport: "HND" }),
      ],
    ],
    {
      title: "Manila to Tokyo",
      price: { amountMinor: 1200, currency: "JPY" },
      stopIds: [one.id],
      // The form doesn't hold files, so no change below may mention them.
      files: [
        {
          id: uuidv7(),
          name: "e-ticket.pdf",
          contentType: "application/pdf",
          sizeBytes: 48_213,
          addedAt: "2027-09-01T08:00:00.000Z",
        },
      ],
    },
  );
  const opened = bookingValues(stored, "PHP");
  const update = (next: Partial<BookingValues>, from = opened) =>
    updateBooking(stored.id, from, { ...from, ...next }, [one, two]);
  const only = (fields: object) => ({ type: "booking.update", bookingId: stored.id, ...fields });

  test("nothing changed is no change, and each field goes alone", () => {
    expect(update({})).toBeNull();
    expect(update({ title: " Manila to Tokyo ", price: "1,200", currency: "jpy " })).toBeNull();
    for (const [next, fields] of [
      [{ title: "Tokyo" }, { title: "Tokyo" }],
      [{ code: " TEST42 " }, { confirmationCode: "TEST42" }],
      [{ provider: "Example Air" }, { provider: "Example Air" }],
      [{ note: "Seat 32A" }, { note: "Seat 32A" }],
      [{ paid: true }, { paid: true }],
      [{ status: "confirmed" }, { status: "confirmed" }],
      [{ price: "1300" }, { price: { amountMinor: 1300, currency: "JPY" } }],
      [{ price: "" }, { price: null }],
      [{ stopIds: [] }, { stopIds: [] }],
      [{ stopIds: [one.id, two.id] }, { stopIds: [one.id, two.id] }],
    ] as [Partial<BookingValues>, object][]) {
      expect(update(next), JSON.stringify(next)).toEqual(only(fields));
      expect(BookingUpdateChange.safeParse(update(next)).success).toBe(true);
    }
  });

  test("parts go as a whole list, with what the form doesn't show kept", () => {
    const [part] = opened.parts;
    if (!part) throw new Error("one part");
    const parts = [{ ...part, number: "ZZ 428" }];
    expect(update({ parts })).toEqual(only({ parts: [{ ...stored.parts[0], number: "ZZ 428" }] }));
    const hotel = booking(uuidv7(), "hotel", [
      [at("2027-10-04", TYO, { terminal: "B" }), at("2027-10-05", TYO)],
    ]);
    const before = bookingValues(hotel, "PHP");
    const [stay] = before.parts;
    if (!stay) throw new Error("one part");
    const after = { ...before, parts: [{ ...stay, start: { ...stay.start, time: "15:00" } }] };
    expect(updateBooking(hotel.id, before, after, [])).toMatchObject({
      parts: [{ start: { time: "15:00", terminal: "B" } }],
    });
  });

  test("an unknown type and status are never sent back", () => {
    const tour = { ...stored, bookingType: "boat_tour", status: "on_hold" };
    const values = bookingValues(tour, "PHP");
    expect(bookingErrors("boat_tour", values)).toEqual({});
    expect(update({ title: "River tour" }, values)).toEqual(only({ title: "River tour" }));
  });
});

describe("a booking replaces the planned estimate", () => {
  const costInput = { amountMinor: 2_000_000, currency: "PHP", basis: "per_group" };
  const flight = stop("flight", { kind: "flight", costInput });
  const values = {
    ...newBookingValues("flight", plan(), undefined),
    price: "41,000",
  };

  test("only stops no other booking covers are offered", () => {
    const stops = [
      flight,
      stop("mine", { bookingId: "this" }),
      stop("taken", { bookingId: "another" }),
    ];
    const ids = (bookingId: string | null) =>
      freeStops(plan({ stops }), bookingId).map(({ id }) => id);
    expect(ids(null)).toEqual(["flight"]);
    expect(ids("this")).toEqual(["flight", "mine"]);
  });

  test("a price next to a matching estimate is pointed out, until it can't count twice", () => {
    expect(uncoveredEstimate("flight", values, [flight])?.id).toBe("flight");
    expect(uncoveredEstimate("flight", { ...values, price: " " }, [flight])).toBeNull();
    expect(uncoveredEstimate("flight", { ...values, stopIds: ["flight"] }, [flight])).toBeNull();
    expect(uncoveredEstimate("flight", values, [{ ...flight, date: null }])).toBeNull();
    expect(uncoveredEstimate("flight", values, [{ ...flight, costInput: null }])).toBeNull();
  });

  test.each([
    ["flight", "flight"],
    ["hotel", "stay"],
    ["train", "transit"],
    ["restaurant", "food"],
    ["activity", "activity"],
  ])("a %s matches a %s stop and no other", (type, kind) => {
    const kinds = ["flight", "stay", "food", "coffee", "activity", "sight", "transit", "other"];
    const matching = kinds.filter(
      (one) => uncoveredEstimate(type, values, [{ ...flight, kind: one }]) !== null,
    );
    expect(matching).toEqual([kind]);
    expect(uncoveredEstimate("other", values, [{ ...flight, kind }])).toBeNull();
  });
});
