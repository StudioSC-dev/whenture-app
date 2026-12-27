import {
  BookingType,
  IanaZone,
  IsoDate,
  ItineraryStop,
  LocalTime,
  StopKind,
} from "@whenture/contracts";
import type { TripChange, TripWrite } from "../../api/trips.ts";
import {
  type BookingValues,
  type EndValues,
  MAX_PARTS,
  MAX_STOPS,
  type PartValues,
  TYPE_RULES,
} from "./booking-form.ts";
import { knownType } from "./booking-labels.ts";
import type { DraftCheck } from "./drafts.ts";
import type { StopPlace } from "./move-stop.ts";
import type { StopTask } from "./StopDialog.tsx";
import { NEW_STOP, type StopValues } from "./stop-form.ts";
import type { CityValues, TripValues } from "./trip-form.ts";
import type { ZoneChoice } from "./zones.ts";

/*
 * Each form's slot in the drafts, and the check of what was stored there. Session storage can hold
 * anything, so nothing from it reaches a form unchecked.
 */

export const NEW_TRIP_SLOT = "trip/new";
export const editTripSlot = (tripId: string) => `trip/${tripId}/edit`;
/** One add form per trip and type, whatever day it was opened from. */
export const newBookingSlot = (tripId: string, type: BookingType) =>
  `trip/${tripId}/booking/new/${type}`;
export const editBookingSlot = (tripId: string, bookingId: string) =>
  `trip/${tripId}/booking/${bookingId}/edit`;
/** What the slots of one trip's stop and Move dialogs start with. */
export const stopSlots = (tripId: string) => `trip/${tripId}/stop/`;
export function stopSlot(tripId: string, task: StopTask): string {
  const what = task.kind === "add" ? (task.date ?? "no-day") : task.stop.id;
  return `${stopSlots(tripId)}${task.kind}/${what}`;
}

/**
 * Whether a stored request is one the form in `slot` sends: a create from New trip, otherwise changes
 * to the slot's own trip of the kinds that form makes. Nothing else is ever sent again from a draft.
 */
function sentFrom(
  slot: string,
  request: TripWrite | null,
  kinds: readonly TripChange["type"][],
): boolean {
  if (request === null) return true;
  if (slot === NEW_TRIP_SLOT) return request.kind === "create";
  return (
    request.kind === "changes" &&
    slot.split("/")[1] === request.tripId &&
    request.body.changes.every(({ type }) => kinds.includes(type))
  );
}

const EDIT_TRIP_SENDS = [
  "trip.update",
  "city.add",
  "city.update",
  "city.remove",
  "stop.update",
  "stop.move",
] as const;
const STOP_SENDS = ["stop.add", "stop.update", "stop.remove"] as const;
const MOVE_SENDS = ["stop.move", "stop.update"] as const;

/** The changes of a stored stop or Move request, and the form and stop its slot names. */
function stopRequest(slot: string, request: TripWrite | null) {
  const [, , , form, named] = slot.split("/");
  return { form, named, changes: request?.kind === "changes" ? request.body.changes : null };
}

/**
 * Add stop sends one stop.add on the day its slot names; Edit stop one change or removal of the stop
 * its slot names.
 */
function stopDialogSent(slot: string, request: TripWrite | null): boolean {
  const { form, named, changes } = stopRequest(slot, request);
  if (changes === null) return true;
  const [only] = changes;
  if (changes.length !== 1 || only === undefined) return false;
  if (form === "add") return only.type === "stop.add" && (only.date ?? "no-day") === named;
  return (only.type === "stop.update" || only.type === "stop.remove") && only.stopId === named;
}

/** What Move's update after the move holds: the zone, and nothing else (see `moveStop`). */
const ZONE_ONLY = ["stopId", "type", "tz"].join();

/** Move sends a stop.move of the stop its slot names, then at most that stop's zone change. */
function moveSent(slot: string, request: TripWrite | null): boolean {
  const { named, changes } = stopRequest(slot, request);
  if (changes === null) return true;
  const [move, zone, ...more] = changes;
  return (
    move?.type === "stop.move" &&
    move.stopId === named &&
    (zone === undefined ||
      (zone.type === "stop.update" &&
        zone.stopId === named &&
        Object.keys(zone).sort().join() === ZONE_ONLY)) &&
    more.length === 0
  );
}

/** Whether two values hold the same, for data made in the same way. */
export const sameValues = (one: unknown, two: unknown) =>
  JSON.stringify(one) === JSON.stringify(two);

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null;
const areTexts = (value: Fields, names: readonly string[]) =>
  names.every((name) => typeof value[name] === "string");

const isDate = (value: unknown) => IsoDate.safeParse(value).success;
const isZone = (value: unknown) => IanaZone.safeParse(value).success;

function isZoneChoice(value: unknown): value is ZoneChoice {
  if (!isFields(value)) return false;
  if (value.kind === "picked") return isZone(value.zone);
  return value.kind === "auto" || value.kind === "cleared";
}

function isCity(value: unknown): value is CityValues {
  return (
    isFields(value) &&
    areTexts(value, ["key", "name"]) &&
    [value.startDate, value.endDate].every((date) => date === "" || isDate(date)) &&
    isZoneChoice(value.zone) &&
    (value.savedZone === undefined || isZone(value.savedZone))
  );
}

function isTripValues(value: unknown): value is TripValues {
  return (
    isFields(value) &&
    typeof value.title === "string" &&
    Array.isArray(value.cities) &&
    value.cities.every(isCity)
  );
}

/** A zone field that was emptied to search again. Nobody is searching now, so it fills itself. */
function settled(city: CityValues): CityValues {
  if (city.zone.kind !== "cleared") return city;
  const zone: ZoneChoice =
    city.savedZone === undefined ? { kind: "auto" } : { kind: "picked", zone: city.savedZone };
  return { ...city, zone };
}

export const tripDraft: DraftCheck<TripValues, TripValues> = (opened, values, request, slot) =>
  sentFrom(slot, request, EDIT_TRIP_SENDS) && isTripValues(opened) && isTripValues(values)
    ? { opened, values: { ...values, cities: values.cities.map(settled) } }
    : null;

function isStopTask(value: unknown): value is StopTask {
  if (!isFields(value)) return false;
  if (value.kind === "add") {
    return (value.date === null || isDate(value.date)) && isZone(value.zone);
  }
  return (
    (value.kind === "edit" || value.kind === "move") && ItineraryStop.safeParse(value.stop).success
  );
}

/** Whether a stored task is the one its slot is for: the same dialog, and the same stop or day. */
const isSlotOf = (slot: string, task: StopTask) =>
  stopSlot(slot.split("/")[1] ?? "", task) === slot;

type AddOrEdit = Exclude<StopTask, { kind: "move" }>;
type Move = Extract<StopTask, { kind: "move" }>;

/**
 * Whether the form can save what was typed: a kind the API knows, or the edited stop's own one, which
 * isn't sent unless changed; and a time that is empty or `HH:MM`.
 */
function canSave(task: AddOrEdit, values: Fields): boolean {
  const known = StopKind.safeParse(values.kind).success;
  const own = task.kind === "edit" && values.kind === task.stop.kind;
  return (known || own) && (values.time === "" || LocalTime.safeParse(values.time).success);
}

/** The dialog that adds or edits a stop. `opened` is its task, with the stop as it was then. */
export const stopDraft: DraftCheck<AddOrEdit, StopValues> = (opened, values, request, slot) =>
  sentFrom(slot, request, STOP_SENDS) &&
  stopDialogSent(slot, request) &&
  isStopTask(opened) &&
  opened.kind !== "move" &&
  isSlotOf(slot, opened) &&
  isFields(values) &&
  areTexts(values, Object.keys(NEW_STOP)) &&
  canSave(opened, values)
    ? { opened, values: values as unknown as StopValues }
    : null;

/** The Move dialog. No values means that nothing was chosen. */
export const moveDraft: DraftCheck<Move, StopPlace | null> = (opened, values, request, slot) => {
  if (!sentFrom(slot, request, MOVE_SENDS) || !moveSent(slot, request)) return null;
  if (!isStopTask(opened) || opened.kind !== "move" || !isSlotOf(slot, opened)) return null;
  if (values === null) return { opened, values };
  return isFields(values) &&
    (values.date === null || isDate(values.date)) &&
    (values.afterStopId === null || typeof values.afterStopId === "string")
    ? { opened, values: values as unknown as StopPlace }
    : null;
};

/** Either dialog, for the trip screen, which names them. */
export const anyStopDraft: DraftCheck<StopTask, StopValues | StopPlace | null> = (
  opened,
  values,
  request,
  slot,
) => stopDraft(opened, values, request, slot) ?? moveDraft(opened, values, request, slot);

/** What a booking form's slot names: its trip, and the type it adds or the booking it edits. */
type BookingSlot =
  | { kind: "add"; tripId: string; type: BookingType }
  | { kind: "edit"; tripId: string; bookingId: string };

function bookingSlotOf(slot: string): BookingSlot | null {
  const [trip, tripId = "", booking, named = "", last = "", ...more] = slot.split("/");
  if (trip !== "trip" || booking !== "booking" || more.length > 0) return null;
  if (tripId === "" || named === "") return null;
  const type = BookingType.safeParse(last);
  if (named === "new" && type.success) return { kind: "add", tripId, type: type.data };
  return last === "edit" ? { kind: "edit", tripId, bookingId: named } : null;
}

/**
 * Whether a stored request is the one the form in `slot` sends: one change to the slot's trip, an add
 * of the slot's type or an update of the slot's booking. The edit form never cancels.
 */
function bookingSent(slot: BookingSlot, request: TripWrite | null): boolean {
  if (request === null) return true;
  if (request.kind !== "changes" || request.tripId !== slot.tripId) return false;
  const [only, ...more] = request.body.changes;
  if (only === undefined || more.length > 0) return false;
  if (slot.kind === "add") return only.type === "booking.add" && only.bookingType === slot.type;
  return (
    only.type === "booking.update" &&
    only.bookingId === slot.bookingId &&
    only.status !== "cancelled"
  );
}

const PLACES: readonly unknown[] = ["tz", "name", "address"];
type Places = NonNullable<PartValues["checkOut"]>["same"];
const arePlaces = (value: unknown): value is Places =>
  Array.isArray(value) && value.every((place) => PLACES.includes(place));
const END_TEXTS = ["date", "time", "name", "airport", "terminal", "address"] as const;
/** The fields every booking form keeps as text, typed or not. */
const BOOKING_TEXTS = ["title", "provider", "code", "price", "currency", "note"] as const;
/** The statuses the form offers to any booking. */
const SETTABLE: readonly unknown[] = ["pending_confirm", "confirmed"];

/** An end as typed: any text, even one still to correct, and a zone once one is chosen. */
function endOf(value: unknown): EndValues | null {
  if (!isFields(value) || !areTexts(value, END_TEXTS)) return null;
  if (value.tz !== null && !isZone(value.tz)) return null;
  const { date, time, tz, name, airport, terminal, address } = value as unknown as EndValues;
  return { date, time, tz, name, airport, terminal, address };
}

/** A part. A hotel's has its check-out, which carries what the check-in changes. */
function partOf(value: unknown, hotel: boolean): PartValues | null {
  if (!isFields(value) || !areTexts(value, ["key", "number"])) return null;
  const start = endOf(value.start);
  const end = value.end === null ? null : endOf(value.end);
  if (start === null || (value.end !== null && end === null)) return null;
  const part = { key: value.key as string, number: value.number as string, start, end };
  const { checkOut } = value;
  if (checkOut === undefined) return !hotel || end === null ? part : null;
  if (!isFields(checkOut) || !arePlaces(checkOut.same) || !arePlaces(checkOut.own)) return null;
  return { ...part, checkOut: { same: [...checkOut.same], own: [...checkOut.own] } };
}

/** No more parts than the form lets that type have: one, unless it is a journey or can't be edited. */
function mostParts(type: string): number {
  const known = knownType(type);
  return known === null || TYPE_RULES[known].chain ? MAX_PARTS : 1;
}

/** The values as checked: only the fields the form has, copied, so nothing else stored comes along. */
function bookingValuesOf(value: unknown, type: string): BookingValues | null {
  if (!isFields(value) || !areTexts(value, BOOKING_TEXTS) || typeof value.paid !== "boolean") {
    return null;
  }
  const { parts, stopIds, status } = value;
  if (typeof status !== "string") return null;
  if (!Array.isArray(stopIds) || stopIds.length > MAX_STOPS) return null;
  if (!stopIds.every((id) => typeof id === "string")) return null;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > mostParts(type)) return null;
  const checked = parts.map((part) => partOf(part, type === "hotel"));
  if (!checked.every((part) => part !== null)) return null;
  if (new Set(checked.map(({ key }) => key)).size !== checked.length) return null;
  const { title, provider, code, price, currency, paid, note } = value as unknown as BookingValues;
  const stops: string[] = [...stopIds];
  return {
    title,
    provider,
    code,
    parts: checked,
    price,
    currency,
    paid,
    note,
    stopIds: stops,
    status,
  };
}

/**
 * The add and edit booking forms of a booking of `type`. An add slot is for that type only. An edit
 * may keep the status it opened with, whatever it is; anything else is pending or confirmed.
 */
export function bookingDraft(type: string): DraftCheck<BookingValues, BookingValues> {
  return (opened, values, request, slot) => {
    const named = bookingSlotOf(slot);
    if (named === null || !bookingSent(named, request)) return null;
    if (named.kind === "add" && named.type !== type) return null;
    const first = bookingValuesOf(opened, type);
    const typed = bookingValuesOf(values, type);
    if (first === null || typed === null) return null;
    const statuses = named.kind === "add" ? SETTABLE : [...SETTABLE, first.status];
    if (!statuses.includes(first.status) || !statuses.includes(typed.status)) return null;
    return { opened: first, values: typed };
  };
}
