import {
  BookingAddChange,
  BookingPartInput,
  BookingStatus,
  type BookingType,
} from "@whenture/contracts";
import type { Itinerary, TripChange } from "../../api/trips.ts";
import { type Booking, type BookingEnd, type BookingPart, knownType } from "./booking-labels.ts";
import { endsTooEarly, type PrintedEnd, startsTooEarly } from "./booking-times.ts";
import { type Stop, shownDay } from "./days.ts";
import { uuidv7 } from "./ids.ts";
import { currencyName, parsePrice, priceText } from "./price.ts";

/*
 * What the booking form holds, the check Save runs, and the change it sends. Everything here is pure
 * apart from new ids.
 */

/** The API's limits. */
export const MAX_PARTS = 12;
export const MAX_STOPS = 20;

/** One end of a part, as typed. Empty text means "not known". Every field is kept, shown or not. */
export interface EndValues {
  date: string;
  time: string;
  /** Null until one is chosen, or a flight's airport fills it in (`airportChanged`). */
  tz: string | null;
  name: string;
  airport: string;
  terminal: string;
  address: string;
}

export interface PartValues {
  /** Tells the blocks on the form apart. Never sent. */
  key: string;
  number: string;
  start: EndValues;
  /** Null for a booking that has no end, such as a table at a restaurant. */
  end: EndValues | null;
  /** Only for a hotel: where its check-out is. */
  checkOut?: CheckOut;
}

type Place = "tz" | "name" | "address";

/**
 * A hotel's check-out is at the hotel, so the form shows only its date and time. `same` are the
 * details that are the check-in's and follow it. `own` are the ones stored with another value; they
 * are shown. A name or address it doesn't have at all is in neither.
 */
interface CheckOut {
  same: readonly Place[];
  own: readonly Place[];
}

export interface BookingValues {
  title: string;
  provider: string;
  code: string;
  parts: PartValues[];
  price: string;
  currency: string;
  paid: boolean;
  note: string;
  stopIds: string[];
  status: string;
}

/** Messages by field: `title`, or for a part `<key>.number` and `<key>.start.date`. */
export type BookingErrors = Record<string, string>;

interface TypeRule {
  /** Several parts in a row: connecting and return journeys. */
  chain: boolean;
  needsEnd: boolean;
  /** What each end needs besides its date and zone. */
  needs: readonly ("time" | "airport" | "name")[];
}

/** The API's rules for each type (STU-932, scope 3). Only a start is checked when there is no end. */
export const TYPE_RULES: Readonly<Record<BookingType, TypeRule>> = {
  flight: { chain: true, needsEnd: true, needs: ["time", "airport"] },
  train: { chain: true, needsEnd: true, needs: ["time", "name"] },
  hotel: { chain: false, needsEnd: true, needs: [] },
  restaurant: { chain: false, needsEnd: false, needs: ["time"] },
  activity: { chain: false, needsEnd: false, needs: [] },
  other: { chain: false, needsEnd: false, needs: [] },
};

/** Whether an end needs its time. A restaurant's end never does. */
export function needsTime(type: BookingType, side: "start" | "end"): boolean {
  return TYPE_RULES[type].needs.includes("time") && (side === "start" || TYPE_RULES[type].needsEnd);
}

const EMPTY_END: EndValues = {
  date: "",
  time: "",
  tz: null,
  name: "",
  airport: "",
  terminal: "",
  address: "",
};

/**
 * A new booking's form. A hotel, restaurant, activity or other booking starts on `day`, in that
 * day's own city's zone, when the day is in the trip. A flight or train starts empty: neither end
 * has to be in the day's city.
 */
export function newBookingValues(
  type: BookingType,
  plan: Itinerary,
  day: string | undefined,
): BookingValues {
  const start = { ...EMPTY_END };
  const shown = shownDay(plan, day);
  if (!TYPE_RULES[type].chain && shown.kind === "day" && shown.date === day) {
    start.date = shown.date;
    if (shown.city !== null) start.tz = shown.zone;
  }
  return {
    title: "",
    provider: "",
    code: "",
    parts: [
      {
        key: uuidv7(),
        number: "",
        start,
        end: TYPE_RULES[type].needsEnd ? { ...EMPTY_END, tz: start.tz } : null,
        ...(type === "hotel" ? { checkOut: { same: ["tz"], own: [] } } : {}),
      },
    ],
    price: "",
    currency: plan.trip.homeCurrency,
    paid: false,
    note: "",
    stopIds: [],
    status: "pending_confirm",
  };
}

function endValues(end: BookingEnd): EndValues {
  return {
    date: end.date,
    time: end.time ?? "",
    tz: end.tz,
    name: end.name ?? "",
    airport: end.airport ?? "",
    terminal: end.terminal ?? "",
    address: end.address ?? "",
  };
}

function checkOutOf(start: BookingEnd, end: BookingEnd): CheckOut {
  const has = (["tz", "name", "address"] as const).filter((field) => end[field] !== null);
  return {
    same: has.filter((field) => end[field] === start[field]),
    own: has.filter((field) => end[field] !== start[field]),
  };
}

/** The part after something at one of its ends changed. A check-out follows its check-in. */
export function changeEnd(
  part: PartValues,
  side: "start" | "end",
  values: Partial<EndValues>,
): PartValues {
  const next = { ...part, [side]: { ...(part[side] ?? EMPTY_END), ...values } };
  if (side === "end" || next.end === null) return next;
  const followed = (part.checkOut?.same ?? []).map((field) => [field, next.start[field]]);
  return { ...next, end: { ...next.end, ...Object.fromEntries(followed) } };
}

/** What a flight's airport fills in: its zone, null when this browser can't use it, and its name. */
export interface AirportFill {
  tz: string | null;
  name: string;
}

/**
 * A flight's end after its airport field became `airport`, which changed the chosen airport from
 * `before` to `after` (null: none). The zone and the name each follow the airport while they are
 * empty or the airport before's own; otherwise they stay. Nothing remembers who set them.
 */
export function airportChanged(
  end: EndValues,
  airport: string,
  before: AirportFill | null,
  after: AirportFill | null,
): EndValues {
  const zoneFollows = end.tz === null || (before?.tz != null && end.tz === before.tz);
  const nameFollows = end.name === "" || (before !== null && end.name === before.name);
  return {
    ...end,
    airport,
    tz: zoneFollows ? (after?.tz ?? null) : end.tz,
    name: nameFollows ? (after?.name ?? "") : end.name,
  };
}

/**
 * A flight after its departure date was changed to `date`. An arrival date that was empty or the
 * same as the departure date follows it; any other stays. An emptied departure date changes nothing
 * else.
 */
export function departureDateChanged(part: PartValues, date: string): PartValues {
  const next = changeEnd(part, "start", { date });
  const arrival = next.end;
  if (date === "" || date === part.start.date || arrival === null) return next;
  const follows = arrival.date === "" || arrival.date === part.start.date;
  return follows ? { ...next, end: { ...arrival, date } } : next;
}

/**
 * Whether a flight end's terminal, airport name and address start open: true for a terminal or an
 * address, or a name that is not the chosen airport's. `airport` is that airport's name, null for
 * none or a table that failed, `loading` while the table is on its way: a name alone then waits, and
 * this is null.
 */
export function detailsOpen(end: EndValues, airport: string | null | "loading"): boolean | null {
  if (end.terminal !== "" || end.address !== "") return true;
  if (end.name === "") return false;
  if (airport === "loading") return null;
  return end.name !== airport;
}

/** The form for a stored booking. Its price keeps its own currency. */
export function bookingValues(booking: Booking, homeCurrency: string): BookingValues {
  const { price } = booking;
  return {
    title: booking.title,
    provider: booking.provider ?? "",
    code: booking.confirmationCode ?? "",
    parts: booking.parts.map(({ number, start, end }) => ({
      key: uuidv7(),
      number: number ?? "",
      start: endValues(start),
      end: end === null ? null : endValues(end),
      ...(booking.bookingType === "hotel" && end !== null
        ? { checkOut: checkOutOf(start, end) }
        : {}),
    })),
    price: price === null ? "" : priceText(price.amountMinor, price.currency),
    currency: price?.currency ?? homeCurrency,
    paid: booking.paid,
    note: booking.note ?? "",
    stopIds: booking.stopIds,
    status: booking.status,
  };
}

/** The same place, with no date or time. The terminal is left out: the next flight's can differ. */
function samePlace(end: EndValues | null | undefined): EndValues {
  return { ...(end ?? EMPTY_END), date: "", time: "", terminal: "" };
}

/** Adds a part that starts where, and on the day, the last one ended. */
export function addConnection(parts: readonly PartValues[]): PartValues[] {
  const last = parts.at(-1)?.end;
  const start = { ...samePlace(last), date: last?.date ?? "" };
  return [...parts, { key: uuidv7(), number: "", start, end: { ...EMPTY_END } }];
}

/** Adds one part from where the last one ended back to where the first one started, with no dates. */
export function addReturn(parts: readonly PartValues[]): PartValues[] {
  const start = samePlace(parts.at(-1)?.end);
  return [...parts, { key: uuidv7(), number: "", start, end: samePlace(parts[0]?.start) }];
}

/** An end for a booking that had none, on the day and in the zone it starts. */
export function newEnd(start: EndValues): EndValues {
  return { ...EMPTY_END, date: start.date, tz: start.tz };
}

const textOf = (text: string): string | null => (text.trim() === "" ? null : text.trim());

function storedEnd(end: EndValues): BookingEnd {
  return {
    date: end.date,
    time: end.time === "" ? null : end.time,
    tz: end.tz ?? "",
    name: textOf(end.name),
    airport: textOf(end.airport)?.toUpperCase() ?? null,
    terminal: textOf(end.terminal),
    address: textOf(end.address),
  };
}

/** The parts as the API stores them. */
export function storedParts(parts: readonly PartValues[]): BookingPart[] {
  return parts.map(({ number, start, end }) => ({
    number: textOf(number),
    start: storedEnd(start),
    end: end === null ? null : storedEnd(end),
  }));
}

const FIELD = BookingAddChange.shape;
const PART = BookingPartInput.shape;
const END = PART.start.shape;

const MISSING = {
  airport: "Enter the airport's 3-letter code, such as MNL",
  name: "Enter the station",
  time: "Enter the time",
} as const;

function endErrors(type: BookingType, side: "start" | "end", end: EndValues): BookingErrors {
  const errors: BookingErrors = {};
  const stored = storedEnd(end);
  if (!END.date.safeParse(stored.date).success) errors.date = "Choose the date";
  if (!END.time.safeParse(stored.time).success) errors.time = MISSING.time;
  if (end.tz === null) errors.tz = "Choose a time zone";
  if (!END.name.safeParse(stored.name).success) errors.name = "Keep this to 200 characters";
  if (!END.airport.safeParse(stored.airport).success) errors.airport = MISSING.airport;
  if (!END.terminal.safeParse(stored.terminal).success) {
    errors.terminal = "Keep this to 40 characters";
  }
  if (!END.address.safeParse(stored.address).success) {
    errors.address = "Keep the address to 500 characters";
  }
  for (const field of TYPE_RULES[type].needs) {
    if (field === "time" && !needsTime(type, side)) continue;
    if (stored[field] === null) errors[field] = MISSING[field];
  }
  return errors;
}

/** The end as a printed moment, once its date, time and zone have nothing wrong with them. */
function printed(end: EndValues | null, errors: BookingErrors, at: string): PrintedEnd | null {
  if (end === null || end.tz === null) return null;
  if (["date", "time", "tz"].some((field) => `${at}.${field}` in errors)) return null;
  return { date: end.date, time: end.time === "" ? null : end.time, tz: end.tz };
}

/** An order message goes on the time when both times were compared, otherwise on the date. */
const orderField = (one: PrintedEnd, two: PrintedEnd) =>
  one.time !== null && two.time !== null ? "time" : "date";

/**
 * The rules a type sets on its parts, then their order in time: the API's own checks (STU-932, scope
 * 3 and 4), with each message on the field to correct.
 */
export function partErrors(type: BookingType, parts: readonly PartValues[]): BookingErrors {
  const errors: BookingErrors = {};
  const journey = type === "flight" ? "flight" : "train";
  let previous: PrintedEnd | null = null;
  for (const part of parts) {
    if (!PART.number.safeParse(textOf(part.number)).success) {
      errors[`${part.key}.number`] = "Keep the number to 20 characters";
    }
    for (const side of ["start", "end"] as const) {
      const end = part[side];
      if (end === null) continue;
      for (const [field, message] of Object.entries(endErrors(type, side, end))) {
        errors[`${part.key}.${side}.${field}`] = message;
      }
    }
    const start = printed(part.start, errors, `${part.key}.start`);
    const end = printed(part.end, errors, `${part.key}.end`);
    if (previous !== null && start !== null && startsTooEarly(previous, start)) {
      errors[`${part.key}.start.${orderField(previous, start)}`] =
        `This is before the ${journey} above arrives`;
    }
    if (start !== null && end !== null) {
      if (type === "hotel") {
        if (end.date <= start.date) {
          errors[`${part.key}.end.date`] = "Check-out must be after the check-in day";
        }
      } else if (endsTooEarly(start, end)) {
        errors[`${part.key}.end.${orderField(start, end)}`] = TYPE_RULES[type].chain
          ? "Arrival must be after departure. Check the dates, times and time zones"
          : "The end must be after the start. Check the dates, times and time zones";
      }
    }
    previous = end;
  }
  return errors;
}

const currencyOf = (values: BookingValues) => values.currency.trim().toUpperCase();

function priceErrors(values: BookingValues, stored: string | null): BookingErrors {
  if (values.price.trim() === "") return {};
  const currency = currencyOf(values);
  if (currency !== stored && currencyName(currency) === null) {
    return { currency: "Use a 3-letter code, such as PHP" };
  }
  const parsed = parsePrice(values.price, currency);
  return "problem" in parsed ? { price: parsed.problem } : {};
}

/**
 * What has to be fixed before the booking can be saved; empty when nothing has. `type` is as stored:
 * the parts of one this app doesn't know aren't checked, because they can't be edited or sent.
 */
export function bookingErrors(
  type: string,
  values: BookingValues,
  storedCurrency: string | null = null,
): BookingErrors {
  const errors: BookingErrors = {};
  const known = knownType(type);
  if (!FIELD.title.safeParse(values.title).success) {
    errors.title = textOf(values.title) ? "Keep the title to 200 characters" : "Enter a title";
  }
  if (!FIELD.provider.safeParse(textOf(values.provider)).success) {
    errors.provider = "Keep this to 120 characters";
  }
  if (!FIELD.confirmationCode.safeParse(textOf(values.code)).success) {
    errors.code = "Keep the code to 64 characters";
  }
  if (!FIELD.note.safeParse(values.note).success) {
    errors.note = "Keep the note to 4,000 characters";
  }
  return {
    ...errors,
    ...(known === null ? {} : partErrors(known, values.parts)),
    ...priceErrors(values, storedCurrency),
  };
}

/** The price to store. Only for values `bookingErrors` found nothing wrong with. */
function storedPrice(values: BookingValues): { amountMinor: number; currency: string } | null {
  if (values.price.trim() === "") return null;
  const currency = currencyOf(values);
  const parsed = parsePrice(values.price, currency);
  if ("problem" in parsed || parsed.amountMinor === null) return null;
  return { amountMinor: parsed.amountMinor, currency };
}

/** Everything but the status, as the API stores it. */
function storedBooking(values: BookingValues) {
  return {
    title: values.title.trim(),
    provider: textOf(values.provider),
    confirmationCode: textOf(values.code),
    parts: storedParts(values.parts),
    price: storedPrice(values),
    paid: values.paid,
    note: textOf(values.note) === null ? null : values.note,
    stopIds: [...values.stopIds].sort(),
  };
}

/** Drops chosen stops that were removed, or taken by another booking, since the form opened. */
function stillFree(chosen: readonly string[], free: readonly Stop[]): string[] {
  return chosen.filter((id) => free.some((stop) => stop.id === id));
}

/** A new booking, from values with nothing wrong with them. `free` are the stops still offered. */
export function addBooking(
  type: BookingType,
  values: BookingValues,
  { id, free }: { id: string; free: readonly Stop[] },
): TripChange {
  return {
    type: "booking.add",
    id,
    bookingType: type,
    ...storedBooking(values),
    stopIds: stillFree(values.stopIds, free),
    status: values.status === "confirmed" ? "confirmed" : "pending_confirm",
  };
}

/**
 * The change from the values a form opened with to the values typed, or null when nothing changed.
 * Only changed fields are in it, so an edit made elsewhere to another field survives. `parts` and
 * `stopIds` are whole lists.
 */
export function updateBooking(
  bookingId: string,
  opened: BookingValues,
  values: BookingValues,
  free: readonly Stop[],
): TripChange | null {
  const before = storedBooking(opened);
  const now = storedBooking(values);
  const changed: Partial<typeof now> = Object.fromEntries(
    Object.entries(now).filter(
      ([field, value]) =>
        JSON.stringify(value) !== JSON.stringify(before[field as keyof typeof now]),
    ),
  );
  if (changed.stopIds) changed.stopIds = stillFree(changed.stopIds, free);
  const status =
    values.status === opened.status ? {} : { status: BookingStatus.parse(values.status) };
  return Object.keys(changed).length === 0 && Object.keys(status).length === 0
    ? null
    : { type: "booking.update", bookingId, ...changed, ...status };
}

/** The trip's stops that no other booking covers, in the API's order. */
export function freeStops(plan: Itinerary, bookingId: string | null): Stop[] {
  return plan.stops.filter((stop) => stop.bookingId === null || stop.bookingId === bookingId);
}

const STOP_KIND_OF: Readonly<Record<string, string>> = {
  flight: "flight",
  hotel: "stay",
  train: "transit",
  restaurant: "food",
  activity: "activity",
};

/**
 * A planned stop whose estimate the price may count alongside, or null: there is a price, no stop is
 * chosen, and a free stop of the matching kind is on a trip day with an estimate.
 */
export function uncoveredEstimate(
  type: string,
  values: BookingValues,
  free: readonly Stop[],
): Stop | null {
  if (values.price.trim() === "" || values.stopIds.length > 0) return null;
  const kind = STOP_KIND_OF[type];
  return (
    free.find((stop) => stop.kind === kind && stop.date !== null && stop.costInput !== null) ?? null
  );
}
