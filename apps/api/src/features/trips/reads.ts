import type {
  BookingsResponse,
  BudgetSummary,
  ItineraryResponse,
  TripBooking,
  TripListResponse,
} from "@whenture/contracts";
import {
  type BudgetCost,
  BudgetOverflowError,
  type BudgetStop,
  budgetFigures,
  compareSortKeys,
  decide,
  estimateLines,
  homeTotal,
} from "@whenture/core";
import { ProblemError } from "../../problem.ts";
import type { AppDeps } from "../../types.ts";
import {
  type BudgetInputs,
  bookingFileOf,
  budgetInputs,
  type LegRow,
  listTrips,
  type StopReadRow,
  tripBookingRows,
  tripItineraryRows,
} from "./queries.ts";
import { coveringCity, storedBookingDetails } from "./service/index.ts";
import { addDays, dateSpan, localTime } from "./service/shared.ts";

type ReadDeps = Pick<AppDeps, "db" | "routing">;

const notFound = () => new ProblemError("not_found", { detail: "No such trip" });

/** Reads need `trip.view`; the caller's membership row is the only fact the policy gets. */
function canView(userId: string, tripId: string, role: string): boolean {
  const actor = { userId, membership: { tripId, role }, shareLink: null };
  return decide(actor, "trip.view", { tripId }).allowed;
}

function checkView(userId: string, tripId: string, role: string): void {
  if (!canView(userId, tripId, role)) throw notFound();
}

/** `GET /v1/trips`: one page of the caller's live trips, newest first by id. */
export async function getTripList(
  deps: ReadDeps,
  userId: string,
  cursor: string | null,
  limit: number,
): Promise<TripListResponse> {
  const found = await listTrips(deps.db, userId, cursor, limit);
  // The cursor follows the membership rows read, so a trip the policy hides never stalls paging;
  // only the trips the caller may view are returned.
  const read = found.slice(0, limit);
  const page = read.filter((t) => canView(userId, t.id, t.role));
  return {
    trips: page.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status as TripListResponse["trips"][number]["status"],
      startDate: t.startDate,
      endDate: t.endDate,
      homeCurrency: t.homeCurrency,
      role: t.role as TripListResponse["trips"][number]["role"],
      version: t.version,
    })),
    nextCursor: found.length > limit ? (read.at(-1)?.id ?? null) : null,
  };
}

type Stop = ItineraryResponse["stops"][number];
type Leg = ItineraryResponse["legs"][number];

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stopOf(row: StopReadRow): Stop {
  const snap = row.placeSnapshot;
  const details = row.placeDetails;
  const cost = row.costInput;
  return {
    id: row.id,
    date: row.date,
    sortKey: row.sortKey,
    title: row.title,
    kind: row.kind as Stop["kind"],
    durationMin: row.durationMin,
    fixedStartLocal: localTime(row.fixedStartLocal),
    tz: row.tz,
    note: row.note,
    bookingId: row.bookingId,
    version: row.version,
    place:
      snap === null
        ? null
        : {
            source: row.placeId === null ? "custom" : "saved",
            placeId: row.placeId,
            providerRef: stringOrNull(snap.providerRef),
            name: String(snap.name ?? ""),
            kind: stringOrNull(snap.kind),
            lat: numberOrNull(snap.lat),
            lng: numberOrNull(snap.lng),
            attribution: stringOrNull(snap.attribution),
          },
    costInput:
      cost !== null &&
      typeof cost.amountMinor === "number" &&
      typeof cost.currency === "string" &&
      typeof cost.basis === "string"
        ? {
            amountMinor: cost.amountMinor,
            currency: cost.currency,
            basis: cost.basis as NonNullable<Stop["costInput"]>["basis"],
          }
        : null,
    // Only details stored by the place lookup runner, which records where they came from.
    details:
      row.placeId !== null &&
      details !== null &&
      typeof details.providerRef === "string" &&
      typeof details.source === "string" &&
      typeof details.attribution === "string"
        ? {
            openingHours: stringOrNull(details.openingHours),
            website: stringOrNull(details.website),
            phone: stringOrNull(details.phone),
            providerRef: details.providerRef,
            source: details.source,
            attribution: details.attribution,
          }
        : null,
  };
}

/** Stored legs show only for consecutive pairs; other pairs get a walking estimate when both have coordinates. */
async function legsOf(
  deps: ReadDeps,
  stops: readonly Stop[],
  stored: readonly LegRow[],
): Promise<Leg[]> {
  const byPair = new Map(stored.map((l) => [`${l.fromStopId}>${l.toStopId}`, l]));
  const pending: Promise<Leg | null>[] = [];
  for (let i = 1; i < stops.length; i++) {
    const from = stops[i - 1] as Stop;
    const to = stops[i] as Stop;
    if (from.date === null || from.date !== to.date) continue;
    const manual = byPair.get(`${from.id}>${to.id}`);
    if (manual !== undefined) {
      const option = Array.isArray(manual.options) ? (manual.options[0] as unknown) : undefined;
      const minutes =
        option !== null && typeof option === "object" && "minutes" in option
          ? numberOrNull((option as { minutes: unknown }).minutes)
          : null;
      pending.push(
        Promise.resolve({
          fromStopId: from.id,
          toStopId: to.id,
          kind: "manual",
          mode: manual.mode as Leg["mode"],
          minutes,
          meters: null,
        }),
      );
      continue;
    }
    const a = from.place;
    const b = to.place;
    if (a?.lat == null || a.lng == null || b?.lat == null || b.lng == null) continue;
    pending.push(
      deps.routing.estimate({ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng }, "walking").then(
        (route): Leg => ({
          fromStopId: from.id,
          toStopId: to.id,
          kind: "estimate",
          mode: "walk",
          minutes: route.minutes,
          // The contract carries whole meters; the walking estimate returns the unrounded distance.
          meters: Math.round(route.meters),
        }),
        () => null,
      ),
    );
  }
  return (await Promise.all(pending)).filter((leg): leg is Leg => leg !== null);
}

/**
 * `GET /v1/trips/{tripId}`: the trip with the caller's role, live cities, one day per date, every
 * live stop in order (scheduled, then the places-to-visit list) and the legs. One statement.
 */
export async function getItinerary(
  deps: ReadDeps,
  userId: string,
  tripId: string,
): Promise<ItineraryResponse> {
  // One statement reads one snapshot: a change that commits while it runs is either wholly in the
  // itinerary or wholly out of it (say, a stop on a date the days were read without).
  const found = await tripItineraryRows(deps.db, tripId, userId);
  if (found === undefined) throw notFound();
  checkView(userId, tripId, found.role);
  const { stops: rows, legs: stored, ...head } = found;

  const cities = [...head.cities].sort((a, b) => compareSortKeys(a.sortKey, b.sortKey));
  const dayRows = new Map(head.days.map((d) => [d.date, d]));
  const days: ItineraryResponse["days"] = [];
  if (head.startDate !== null && head.endDate !== null) {
    const count = dateSpan(head.startDate, head.endDate);
    for (let i = 0; i < count; i++) {
      const date = addDays(head.startDate, i);
      const row = dayRows.get(date);
      days.push({
        date,
        cityId: coveringCity(cities, date)?.id ?? null,
        theme: row?.theme ?? null,
        notes: row?.notes ?? null,
        startLocal: localTime(row?.startLocal ?? null),
        paceOverride: (row?.paceOverride ??
          null) as ItineraryResponse["days"][number]["paceOverride"],
      });
    }
  }

  const stops = rows.map(stopOf).sort((a, b) => {
    if (a.date !== b.date) {
      if (a.date === null) return 1;
      if (b.date === null) return -1;
      return a.date < b.date ? -1 : 1;
    }
    return compareSortKeys(a.sortKey, b.sortKey);
  });

  return {
    trip: {
      id: head.id,
      title: head.title,
      status: head.status as ItineraryResponse["trip"]["status"],
      startDate: head.startDate,
      endDate: head.endDate,
      homeCurrency: head.homeCurrency,
      paceOverride: head.paceOverride as ItineraryResponse["trip"]["paceOverride"],
      role: head.role as ItineraryResponse["trip"]["role"],
      version: head.version,
    },
    cities: cities.map(({ id, name, tz, startDate, endDate }) => ({
      id,
      name,
      tz,
      startDate,
      endDate,
    })),
    days,
    stops,
    legs: await legsOf(deps, stops, stored),
  };
}

/** By the first part's printed date, then its time with no time first, then id. */
function compareBookings(a: TripBooking, b: TripBooking): number {
  const keys = (booking: TripBooking) => {
    const start = booking.parts[0]?.start;
    return [start?.date ?? "", start?.time ?? "", booking.id];
  };
  const other = keys(b);
  for (const [i, key] of keys(a).entries()) {
    const against = other[i] ?? "";
    if (key !== against) return key < against ? -1 : 1;
  }
  return 0;
}

/** `GET /v1/trips/{tripId}/bookings`: every booking that was not removed, in printed order. */
export async function getBookings(
  deps: ReadDeps,
  userId: string,
  tripId: string,
): Promise<BookingsResponse> {
  const found = await tripBookingRows(deps.db, tripId, userId);
  if (found === undefined) throw notFound();
  checkView(userId, tripId, found.role);
  const bookings = found.bookings.map((row): TripBooking => {
    const details = storedBookingDetails(row.id, row.details, row.detailsVersion);
    return {
      id: row.id,
      bookingType: row.type,
      status: row.status,
      title: details.title,
      provider: row.provider,
      confirmationCode: row.confirmationCode,
      note: details.note,
      parts: details.parts,
      paid: details.paid,
      price: details.price,
      stopIds: [...row.stopIds].sort(),
      files: row.files.map(bookingFileOf),
    };
  });
  return { tripId: found.tripId, bookings: bookings.sort(compareBookings) };
}

/** `GET /v1/trips/{tripId}/budget`: estimate, actuals, projected total and the locked baseline. */
export async function getBudget(
  deps: ReadDeps,
  userId: string,
  tripId: string,
): Promise<BudgetSummary> {
  const inputs = await budgetInputs(deps.db, tripId, userId);
  if (inputs === undefined) throw notFound();
  checkView(userId, tripId, inputs.role);
  try {
    return budgetSummary(inputs);
  } catch (error) {
    if (error instanceof BudgetOverflowError) {
      throw new ProblemError("conflict", {
        detail: "A budget figure is beyond the largest safe integer",
      });
    }
    throw error;
  }
}

function budgetSummary(inputs: BudgetInputs): BudgetSummary {
  const lines = estimateLines(inputs.stops as BudgetStop[], inputs.members);
  const figures = budgetFigures(lines, inputs.costs as BudgetCost[], inputs.homeCurrency);
  const baseline = inputs.baseline;
  return {
    homeCurrency: inputs.homeCurrency,
    categories: figures.categories as BudgetSummary["categories"],
    projected: figures.projected,
    baseline:
      baseline === null
        ? null
        : {
            snapshotId: baseline.snapshotId,
            total: homeTotal(baseline.lines, baseline.currency),
            lockedAt: new Date(baseline.lockedAt).toISOString(),
            lockedBy: baseline.lockedBy,
          },
  };
}
