import { CreateTripRequest, TripChangesRequest } from "@whenture/contracts";
import { describe, expect, test } from "vitest";
import type { TripChange, TripWrite } from "../../src/api/trips.ts";
import {
  addBooking,
  addReturn,
  type BookingValues,
  bookingValues,
  MAX_PARTS,
  MAX_STOPS,
  newBookingValues,
  type PartValues,
  updateBooking,
} from "../../src/routes/trips/booking-form.ts";
import {
  bookingDraft,
  editBookingSlot,
  newBookingSlot,
} from "../../src/routes/trips/draft-forms.ts";
import { createDrafts } from "../../src/routes/trips/drafts.ts";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import { at, booking, plan } from "./plan.ts";

/*
 * What a booking form takes back from session storage. Each case is stored as the app stores it,
 * then opened through a fresh set of drafts, as after a reload.
 */

const USER = uuidv7();
const TRIP = plan().trip.id;
const BOOKING = uuidv7();
const FLIGHT_SLOT = newBookingSlot(TRIP, "flight");
const HOTEL_SLOT = newBookingSlot(TRIP, "hotel");
const EDIT_SLOT = editBookingSlot(TRIP, BOOKING);

type Fields = Record<string, unknown>;
/** A copy to break: JSON, as it comes out of storage. */
const copy = <T>(value: T): T & Fields => JSON.parse(JSON.stringify(value));

const END = {
  date: "2027-10-04",
  time: "23:50",
  tz: "Asia/Manila",
  name: "Example Manila Airport",
  airport: "MNL",
  terminal: "3",
  address: "1 Example Road, Manila",
};

/** A return flight with everything filled in. */
const flightOpened = newBookingValues("flight", plan(), undefined);
const [outbound] = flightOpened.parts as [PartValues];
const there: PartValues = {
  ...outbound,
  number: "ZZ 428",
  start: END,
  end: { ...END, date: "2027-10-05", time: "05:10", tz: "Asia/Tokyo", airport: "HND" },
};
const flightTyped: BookingValues = {
  ...flightOpened,
  title: "Manila to Tokyo and back",
  provider: "Example Air",
  code: "TEST42",
  parts: addReturn([there]).map((part, index) =>
    index === 0
      ? part
      : {
          ...part,
          number: "ZZ 429",
          start: { ...part.start, date: "2027-10-12", time: "15:00" },
          end: part.end && { ...part.end, date: "2027-10-12", time: "19:20" },
        },
  ),
  price: "41,000.50",
  paid: true,
  note: "Seats 32A and 32B",
  stopIds: [uuidv7(), uuidv7()],
  status: "confirmed",
};

const hotelOpened = newBookingValues("hotel", plan(), "2027-10-09");
const hotelTyped: BookingValues = { ...hotelOpened, title: "Example Hotel" };

const stored = booking(BOOKING, "flight", [
  [at("2027-10-04 23:50", "Asia/Manila", { airport: "MNL" }), at("2027-10-05 05:10", "Asia/Tokyo")],
]);
const editOpened = bookingValues(stored, "PHP");
const editTyped: BookingValues = { ...editOpened, code: "TEST42", note: "Window seats" };

type Changes = Extract<TripWrite, { kind: "changes" }>;
const changes = (...sent: TripChange[]): Changes => ({
  kind: "changes",
  tripId: TRIP,
  body: { changes: sent },
});
/** The return flight's add, as Save sends it. */
const added = () => addBooking("flight", flightTyped, { id: uuidv7(), free: [] });
const updated = (over: Partial<TripChange> = {}) =>
  ({
    ...updateBooking(BOOKING, editOpened, editTyped, []),
    ...over,
  }) as TripChange;

/** A tab's session storage holding one form's draft for USER, kept by an earlier page. */
function storageWith(slot: string, opened: unknown, values: unknown, request: TripWrite | null) {
  const pending = request === null ? null : { key: uuidv7(), request, firstSentAt: 1_800_000_000 };
  const kept = { version: 1, userId: USER, forms: { [slot]: { opened, values, pending } } };
  const held = new Map([["whenture.drafts", JSON.stringify(kept)]]);
  const storage = {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  } as unknown as Storage;
  return { storage, pending };
}

function reopen(
  slot: string,
  type: string,
  opened: unknown,
  values: unknown,
  request: TripWrite | null = null,
) {
  const { storage, pending } = storageWith(slot, opened, values, request);
  return { draft: createDrafts(() => storage).open(USER, slot, bookingDraft(type)), pending };
}

/** Values with one thing changed by `edit`, which may delete or replace anything in it. */
function broken(values: BookingValues, edit: (copy: Fields) => void): Fields {
  const changed = copy(values);
  edit(changed);
  return changed;
}
const part = (values: Fields, index = 0) => (values.parts as Fields[])[index] as Fields;
const end = (values: Fields, side: "start" | "end" = "start") => part(values)[side] as Fields;

describe("the slots", () => {
  test("one per trip and type for adding, one per booking for editing", () => {
    expect(FLIGHT_SLOT).toBe(`trip/${TRIP}/booking/new/flight`);
    expect(EDIT_SLOT).toBe(`trip/${TRIP}/booking/${BOOKING}/edit`);
  });
});

describe("what comes back", () => {
  test("a return flight with everything filled in, and its request without an answer", () => {
    const request = changes(added());
    const { draft, pending } = reopen(FLIGHT_SLOT, "flight", flightOpened, flightTyped, request);
    expect(draft.restored).toEqual({ opened: flightOpened, values: flightTyped });
    expect(draft.pending()).toEqual(pending);
    expect(draft.pending()?.firstSentAt).toBe(1_800_000_000);
  });

  test("an edit, and its update without an answer", () => {
    const request = changes(updated());
    const { draft, pending } = reopen(EDIT_SLOT, "flight", editOpened, editTyped, request);
    expect(draft.restored).toEqual({ opened: editOpened, values: editTyped });
    expect(draft.pending()).toEqual(pending);
  });

  test("an unfinished draft: blank dates and times, no zone chosen, text still to correct", () => {
    const unfinished = broken(flightTyped, (values) => {
      Object.assign(end(values), { date: "", time: "", tz: null, airport: "M" });
      Object.assign(end(values, "end"), { date: "", time: "", tz: null });
      values.price = "12,,3";
      values.currency = "pesos";
    });
    const { draft } = reopen(FLIGHT_SLOT, "flight", flightOpened, unfinished);
    expect(draft.restored).toEqual({ opened: flightOpened, values: unfinished });
    expect(draft.pending()).toBeNull();
  });

  test("extra stored data, nested too deep to write out again, is left behind at every level", () => {
    // Session storage can hold more than the form wrote. Too deep for JSON.stringify, it would throw
    // once the form keeps its draft.
    const deep = `${'{"more":'.repeat(20_000)}1${"}".repeat(20_000)}`;
    const MARK = "extra-stored-data";
    const withExtra = (values: BookingValues) =>
      broken(values, (copied) => {
        copied.extra = MARK;
        for (const one of copied.parts as Fields[]) {
          one.extra = MARK;
          (one.start as Fields).extra = MARK;
          if (one.end !== null) (one.end as Fields).extra = MARK;
          if (one.checkOut !== undefined) (one.checkOut as Fields).extra = MARK;
        }
      });
    for (const [slot, type, opened, values] of [
      [FLIGHT_SLOT, "flight", flightOpened, flightTyped],
      [HOTEL_SLOT, "hotel", hotelOpened, hotelTyped],
    ] as const) {
      const kept = {
        version: 1,
        userId: USER,
        forms: { [slot]: { opened: withExtra(opened), values: withExtra(values), pending: null } },
      };
      const raw = JSON.stringify(kept).replaceAll(`"${MARK}"`, deep);
      const storage = {
        getItem: (key: string) => (key === "whenture.drafts" ? raw : null),
        setItem: () => undefined,
        removeItem: () => undefined,
      } as unknown as Storage;
      const draft = createDrafts(() => storage).open(USER, slot, bookingDraft(type));
      expect(draft.restored).toEqual({ opened, values });
      expect(() => JSON.stringify(draft.restored)).not.toThrow();
    }
  });

  test("a hotel opened from a day, with its check-out", () => {
    const { draft } = reopen(HOTEL_SLOT, "hotel", hotelOpened, hotelTyped);
    expect(draft.restored).toEqual({ opened: hotelOpened, values: hotelTyped });
  });

  test("an edit that keeps an unfamiliar status it opened with, or changes it", () => {
    const opened = { ...editOpened, status: "waitlisted" };
    for (const status of ["waitlisted", "confirmed", "pending_confirm"]) {
      const values = { ...editTyped, status };
      const { draft } = reopen(EDIT_SLOT, "flight", opened, values);
      expect(draft.restored, status).toEqual({ opened, values });
    }
  });
});

const tooManyParts = (values: BookingValues, count: number) =>
  broken(values, (changed) => {
    const [first] = changed.parts as Fields[];
    changed.parts = Array.from({ length: count }, () => ({ ...first, key: uuidv7() }));
  });

/** Changes the field `name` of what `pick` finds in the values: to `value`, or deletes it. */
const put =
  (pick: (values: Fields) => Fields, name: string, ...value: [unknown?]) =>
  (values: Fields) => {
    const found = pick(values);
    if (value.length === 0) delete found[name];
    else found[name] = value[0];
  };
const top = (values: Fields) => values;
const second = (values: Fields) => part(values, 1);
const checkOut = (values: Fields) => part(values).checkOut as Fields;

/** Broken opened values, then broken typed values, each in the flight's add form. */
const BROKEN_VALUES: [string, (values: Fields) => void][] = [
  ["a missing title", put(top, "title")],
  ["a title that is a number", put(top, "title", 7)],
  ["a missing note", put(top, "note")],
  ["paid as text", put(top, "paid", "yes")],
  ["no list of stops", put(top, "stopIds")],
  ["a stop that is not text", put(top, "stopIds", [1])],
  ["a missing status", put(top, "status")],
  ["parts that are not a list", put(top, "parts", {})],
  ["a part with no number", put(part, "number")],
  ["a part whose key is a number", put(part, "key", 1)],
  ["a part with no end at all", put(part, "end")],
  ["an end with no terminal", put(end, "terminal")],
  ["an end that is text", put(part, "start", "MNL")],
  ["a date that is a number", put(end, "date", 20271004)],
  ["a time that is a number", put(end, "time", 2350)],
  ["a zone that is a number", put(end, "tz", 8)],
  ["a zone that is no zone", put(end, "tz", "Asia/Nowhere")],
  ["a missing zone", put(end, "tz")],
  ["an empty list of parts", put(top, "parts", [])],
  ["two parts with the same key", (values) => put(second, "key", part(values).key)(values)],
  [
    "more stops than the form allows",
    put(
      top,
      "stopIds",
      Array.from({ length: MAX_STOPS + 1 }, () => uuidv7()),
    ),
  ],
  ["a status the add form doesn't offer", put(top, "status", "cancelled")],
];

/** Broken values in the hotel's add form. */
const BROKEN_HOTEL: [string, (values: Fields) => void][] = [
  ["a check-in with an end and no check-out", put(part, "checkOut")],
  ["a check-out with nothing it follows", put(checkOut, "same")],
  ["a check-out that follows text", put(checkOut, "same", "tz")],
  ["a check-out that follows the date", put(checkOut, "own", ["date"])],
  [
    "two hotel parts",
    (values) => put(top, "parts", [part(values), { ...part(values), key: "x" }])(values),
  ],
];

describe("what is unreadable opens as if nothing were kept", () => {
  const nothing = (draft: ReturnType<typeof reopen>["draft"]) => {
    expect(draft.restored).toBeNull();
    expect(draft.pending()).toBeNull();
  };

  test.each([
    `trip/${TRIP}/booking/new`,
    `trip/${TRIP}/booking/new/boat`,
    `trip/${TRIP}/booking/new/flight/again`,
    `trip/${TRIP}/booking/${BOOKING}/edit/more`,
    `trip/${TRIP}/booking//edit`,
    `trip//booking/new/flight`,
    `trips/${TRIP}/booking/new/flight`,
    `trip/${TRIP}/bookings/new/flight`,
    `trip/${TRIP}/booking/${BOOKING}/change`,
  ])("a malformed slot: %s", (slot) => {
    nothing(reopen(slot, "flight", flightOpened, flightTyped).draft);
  });

  test("an add slot of another type than the form's", () => {
    nothing(reopen(HOTEL_SLOT, "flight", flightOpened, flightTyped).draft);
  });

  for (const which of ["opened", "typed"] as const) {
    test.each(BROKEN_VALUES)(`${which} values with %s`, (_name, edit) => {
      // Any form state can be what a form opened with, so both start from the return flight.
      const opened = which === "opened" ? broken(flightTyped, edit) : flightOpened;
      const values = which === "typed" ? broken(flightTyped, edit) : flightTyped;
      nothing(reopen(FLIGHT_SLOT, "flight", opened, values).draft);
    });

    test.each(BROKEN_HOTEL)(`${which} hotel values with %s`, (_name, edit) => {
      const opened = which === "opened" ? broken(hotelOpened, edit) : hotelOpened;
      const values = which === "typed" ? broken(hotelTyped, edit) : hotelTyped;
      nothing(reopen(HOTEL_SLOT, "hotel", opened, values).draft);
    });
  }

  test("more parts than a journey can have", () => {
    nothing(
      reopen(FLIGHT_SLOT, "flight", flightOpened, tooManyParts(flightTyped, MAX_PARTS + 1)).draft,
    );
    // As many as it can have come back.
    const most = tooManyParts(flightTyped, MAX_PARTS);
    expect(reopen(FLIGHT_SLOT, "flight", flightOpened, most).draft.restored).not.toBeNull();
  });

  test("an edit whose status is neither offered nor the one it opened with", () => {
    nothing(reopen(EDIT_SLOT, "flight", editOpened, { ...editTyped, status: "cancelled" }).draft);
    nothing(reopen(EDIT_SLOT, "flight", editOpened, { ...editTyped, status: "waitlisted" }).draft);
    // A status the form can't put into words, even one it would keep as the one it opened with.
    const numbered = { ...editOpened, status: 7 };
    nothing(reopen(EDIT_SLOT, "flight", numbered, { ...editTyped, status: 7 }).draft);
  });

  const create: TripWrite = {
    kind: "create",
    body: { id: uuidv7(), title: "Another trip" },
  };
  const stopAdd: TripChange = {
    type: "stop.add",
    id: uuidv7(),
    date: "2027-10-05",
    afterStopId: null,
    title: "Lunch",
    kind: "food",
  };
  test.each<[string, string, TripWrite]>([
    ["a create request", FLIGHT_SLOT, create],
    ["a request for another trip", FLIGHT_SLOT, { ...changes(added()), tripId: uuidv7() }],
    ["a booking.add in an edit slot", EDIT_SLOT, changes(added())],
    ["a booking.update in an add slot", FLIGHT_SLOT, changes(updated())],
    ["a booking.add of another type than the slot's", HOTEL_SLOT, changes(added())],
    ["a booking.update for another booking", EDIT_SLOT, changes(updated({ bookingId: uuidv7() }))],
    ["a cancelling booking.update", EDIT_SLOT, changes(updated({ status: "cancelled" }))],
    [
      "a booking.remove of the slot's booking",
      EDIT_SLOT,
      changes({ type: "booking.remove", bookingId: BOOKING }),
    ],
    ["a request with two changes", FLIGHT_SLOT, changes(added(), added())],
    ["an update with a second change", EDIT_SLOT, changes(updated(), stopAdd)],
    ["a stop.add", FLIGHT_SLOT, changes(stopAdd)],
  ])("%s", (_name, slot, request) => {
    // Each is one the API would take, so only the form's own check refuses it.
    expect(
      request.kind === "changes"
        ? TripChangesRequest.safeParse(request.body).success
        : request.kind === "create" && CreateTripRequest.safeParse(request.body).success,
    ).toBe(true);
    const [opened, values, type] =
      slot === EDIT_SLOT
        ? [editOpened, editTyped, "flight"]
        : slot === HOTEL_SLOT
          ? [hotelOpened, hotelTyped, "hotel"]
          : [flightOpened, flightTyped, "flight"];
    nothing(reopen(slot, type, opened, values, request).draft);
  });
});
