import { z } from "zod";
import {
  BookingAddChange,
  BookingRemoveChange,
  BookingUpdateChange,
  FileRemoveChange,
} from "./bookings.ts";
import {
  CurrencyCode,
  IanaZone,
  IsoDate,
  LocalTime,
  MinorUnits,
  Money,
  NonNegativeMinorUnits,
  openList,
  Text,
  Title,
  UuidV7,
} from "./common.ts";

export { IanaZone, LocalTime, MAX_AMOUNT_MINOR, Money, openList, UuidV7 } from "./common.ts";

/*
 * The trip contract: trips, cities, days, stops, legs, cost items and the working budget.
 * Frozen once merged: it changes only additively (new endpoints, change types, optional request
 * fields, response fields and enum values). Clients ignore unknown response fields and tolerate
 * unknown enum values.
 */

const Latitude = z.number().min(-90).max(90);
const Longitude = z.number().min(-180).max(180);

export const TripStatus = z.enum(["idea", "planning", "booked", "active", "done", "archived"]);
export type TripStatus = z.infer<typeof TripStatus>;
export const TripRole = z.enum(["admin", "co_admin", "traveler", "viewer"]);
export type TripRole = z.infer<typeof TripRole>;
export const Pace = z.enum(["easy", "usual", "packed"]);
export type Pace = z.infer<typeof Pace>;
export const StopKind = z.enum([
  "flight",
  "stay",
  "food",
  "coffee",
  "activity",
  "run",
  "hike",
  "wellness",
  "shopping",
  "transit",
  "sight",
  "other",
]);
export type StopKind = z.infer<typeof StopKind>;
export const PlaceKind = z.enum([
  "airport",
  "station",
  "hotel",
  "restaurant",
  "cafe",
  "bar",
  "park",
  "trail",
  "bathhouse",
  "shop",
  "sight",
  "area",
  "other",
]);
export type PlaceKind = z.infer<typeof PlaceKind>;
/** How a leg is travelled. A walking estimate is reported as `walk`. */
export const LegMode = z.enum([
  "walk",
  "train",
  "bus",
  "taxi",
  "car",
  "ferry",
  "flight",
  "airport_bus",
  "other",
]);
export type LegMode = z.infer<typeof LegMode>;
export const CostCategory = z.enum([
  "flights",
  "hotels",
  "food",
  "transport",
  "activities",
  "wellness",
  "shopping",
  "fees",
  "other",
]);
export type CostCategory = z.infer<typeof CostCategory>;
export const CostPhase = z.enum(["pre_trip", "in_trip"]);
export type CostPhase = z.infer<typeof CostPhase>;
export const CostStatus = z.enum(["booked_unpaid", "paid", "refunded", "cancelled"]);
export type CostStatus = z.infer<typeof CostStatus>;
export const CostBasis = z.enum(["per_person", "per_group", "per_room", "per_vehicle"]);
export type CostBasis = z.infer<typeof CostBasis>;
/** Where an itinerary stop's place came from. */
export const PlaceSource = z.enum(["saved", "custom"]);
export type PlaceSource = z.infer<typeof PlaceSource>;
/** A leg typed in by hand, or a walking estimate. */
export const LegKind = z.enum(["manual", "estimate"]);
export type LegKind = z.infer<typeof LegKind>;

/** A stop's planned price, typed in by a traveler. */
export const StopCostInput = z.object({
  amountMinor: NonNegativeMinorUnits,
  currency: CurrencyCode,
  basis: CostBasis,
});
export type StopCostInput = z.infer<typeof StopCostInput>;

/**
 * A provider-qualified place reference: the provider, a colon, then the provider's own id. The
 * OpenStreetMap form is `osm:<node|way|relation>/<number>`.
 */
export const ProviderRef = z
  .string()
  .max(200)
  .regex(/^[a-z][a-z0-9_]*:\S+$/, "expected <provider>:<id>")
  .describe("Provider-qualified place reference, for example osm:way/173154847");

/** A place picked from search results. */
export const SavedPlaceInput = z.object({
  source: z.literal("saved"),
  providerRef: ProviderRef,
  name: Title,
  lat: Latitude,
  lng: Longitude,
  kind: PlaceKind.optional(),
  /** The attribution the search result carried, shown next to the place. */
  attribution: z.string().max(500).optional(),
});

/** A place typed in by hand, with no place row. */
export const CustomPlaceInput = z
  .object({
    source: z.literal("custom"),
    name: Title,
    lat: Latitude.optional(),
    lng: Longitude.optional(),
  })
  .refine((p) => (p.lat === undefined) === (p.lng === undefined), {
    message: "give both lat and lng, or neither",
    path: ["lat"],
  });

export const PlaceInput = z.discriminatedUnion("source", [SavedPlaceInput, CustomPlaceInput]);
export type PlaceInput = z.infer<typeof PlaceInput>;

/** A city segment of a trip, for example Tokyo from Feb 17 to 21. */
export const CityInput = z.object({
  id: UuidV7,
  name: Title,
  tz: IanaZone,
  startDate: IsoDate,
  endDate: IsoDate,
});
export type CityInput = z.infer<typeof CityInput>;

/** `POST /v1/trips`. A trip has both dates or neither. */
export const CreateTripRequest = z.object({
  id: UuidV7,
  title: Title,
  startDate: IsoDate.nullable().optional(),
  endDate: IsoDate.nullable().optional(),
  status: TripStatus.optional(),
  homeCurrency: CurrencyCode.optional(),
  paceOverride: Pace.nullable().optional(),
  cities: z.array(CityInput).max(20).optional(),
});
export type CreateTripRequest = z.infer<typeof CreateTripRequest>;

const EstimateKey = z
  .string()
  .regex(
    /^stop:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    "expected stop:<stop id>",
  );

export const TripUpdateChange = z.object({
  type: z.literal("trip.update"),
  title: Title.optional(),
  startDate: IsoDate.nullable().optional(),
  endDate: IsoDate.nullable().optional(),
  status: TripStatus.optional(),
  homeCurrency: CurrencyCode.optional(),
  paceOverride: Pace.nullable().optional(),
});
export const TripDeleteChange = z.object({ type: z.literal("trip.delete") });
export const CityAddChange = CityInput.extend({ type: z.literal("city.add") });
export const CityUpdateChange = z.object({
  type: z.literal("city.update"),
  cityId: z.uuid(),
  name: Title.optional(),
  tz: IanaZone.optional(),
  startDate: IsoDate.optional(),
  endDate: IsoDate.optional(),
});
export const CityRemoveChange = z.object({ type: z.literal("city.remove"), cityId: z.uuid() });
/** Sets a day's theme, notes, start time and pace. Omitted fields are null; all null removes the row. */
export const DaySetChange = z.object({
  type: z.literal("day.set"),
  date: IsoDate,
  theme: Text.nullable().optional(),
  notes: Text.nullable().optional(),
  startLocal: LocalTime.nullable().optional(),
  paceOverride: Pace.nullable().optional(),
});
const DurationMin = z.number().int().min(0).max(1440);
/** Adds a stop after `afterStopId` (null: first) on `date` (null: the places-to-visit list). */
export const StopAddChange = z.object({
  type: z.literal("stop.add"),
  id: UuidV7,
  date: IsoDate.nullable(),
  afterStopId: z.uuid().nullable(),
  title: Title,
  kind: StopKind,
  durationMin: DurationMin.optional(),
  fixedStartLocal: LocalTime.nullable().optional(),
  tz: IanaZone.optional(),
  place: PlaceInput.nullable().optional(),
  costInput: StopCostInput.nullable().optional(),
  note: Text.nullable().optional(),
});
export const StopUpdateChange = z.object({
  type: z.literal("stop.update"),
  stopId: z.uuid(),
  title: Title.optional(),
  kind: StopKind.optional(),
  durationMin: DurationMin.optional(),
  fixedStartLocal: LocalTime.nullable().optional(),
  tz: IanaZone.optional(),
  place: PlaceInput.nullable().optional(),
  costInput: StopCostInput.nullable().optional(),
  note: Text.nullable().optional(),
});
export const StopMoveChange = z.object({
  type: z.literal("stop.move"),
  stopId: z.uuid(),
  date: IsoDate.nullable(),
  afterStopId: z.uuid().nullable(),
});
export const StopRemoveChange = z.object({ type: z.literal("stop.remove"), stopId: z.uuid() });
/** Sets how a pair of stops on the same day is travelled, with minutes when typed in. */
export const LegSetChange = z.object({
  type: z.literal("leg.set"),
  fromStopId: z.uuid(),
  toStopId: z.uuid(),
  mode: LegMode,
  minutes: z.number().int().min(0).max(1440).optional(),
});
export const LegClearChange = z.object({
  type: z.literal("leg.clear"),
  fromStopId: z.uuid(),
  toStopId: z.uuid(),
});
/** A manual cost item: real money spent or booked. */
export const CostAddChange = z.object({
  type: z.literal("cost.add"),
  id: UuidV7,
  category: CostCategory,
  phase: CostPhase,
  status: CostStatus,
  amountMinor: NonNegativeMinorUnits,
  currency: CurrencyCode,
  estimateKey: EstimateKey.nullable().optional(),
  stopId: z.uuid().nullable().optional(),
  paidBy: z.uuid().nullable().optional(),
  spentOn: IsoDate.nullable().optional(),
  note: Text.nullable().optional(),
});
export const CostUpdateChange = z.object({
  type: z.literal("cost.update"),
  costId: z.uuid(),
  category: CostCategory.optional(),
  phase: CostPhase.optional(),
  status: CostStatus.optional(),
  amountMinor: NonNegativeMinorUnits.optional(),
  currency: CurrencyCode.optional(),
  estimateKey: EstimateKey.nullable().optional(),
  stopId: z.uuid().nullable().optional(),
  paidBy: z.uuid().nullable().optional(),
  spentOn: IsoDate.nullable().optional(),
  note: Text.nullable().optional(),
});
export const CostRemoveChange = z.object({ type: z.literal("cost.remove"), costId: z.uuid() });
/** Locks the current estimate as the working budget. */
export const BudgetLockChange = z.object({ type: z.literal("budget.lock") });

/** One change to a trip. Plain data, so a stored change can be applied later as it is. */
export const TripChange = z.discriminatedUnion("type", [
  TripUpdateChange,
  TripDeleteChange,
  CityAddChange,
  CityUpdateChange,
  CityRemoveChange,
  DaySetChange,
  StopAddChange,
  StopUpdateChange,
  StopMoveChange,
  StopRemoveChange,
  LegSetChange,
  LegClearChange,
  CostAddChange,
  CostUpdateChange,
  CostRemoveChange,
  BudgetLockChange,
  BookingAddChange,
  BookingUpdateChange,
  BookingRemoveChange,
  FileRemoveChange,
]);
export type TripChange = z.infer<typeof TripChange>;
export type TripChangeType = TripChange["type"];

/** `POST /v1/trips/{tripId}/changes`: 1 to 100 changes, applied atomically in order. */
export const TripChangesRequest = z.object({ changes: z.array(TripChange).min(1).max(100) });
export type TripChangesRequest = z.infer<typeof TripChangesRequest>;

/** The answer to every trip write. */
export const TripWriteResponse = z.object({ tripId: z.uuid(), tripVersion: z.number().int() });
export type TripWriteResponse = z.infer<typeof TripWriteResponse>;

/** `GET /v1/trips/{tripId}` and the routes under it, path. */
export const TripPath = z.object({ tripId: z.uuid() });
export type TripPath = z.infer<typeof TripPath>;

/** `GET /v1/trips`, query. */
export const TripListQuery = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type TripListQuery = z.infer<typeof TripListQuery>;

export const TripListItem = z.object({
  id: z.uuid(),
  title: z.string(),
  status: openList(TripStatus.options),
  startDate: IsoDate.nullable(),
  endDate: IsoDate.nullable(),
  homeCurrency: CurrencyCode,
  role: openList(TripRole.options),
  version: z.number().int(),
});
export type TripListItem = z.infer<typeof TripListItem>;

/** The caller's live trips, newest first. `nextCursor` is null on the last page. */
export const TripListResponse = z.object({
  trips: z.array(TripListItem),
  nextCursor: z.uuid().nullable(),
});
export type TripListResponse = z.infer<typeof TripListResponse>;

export const ItineraryTrip = z.object({
  id: z.uuid(),
  title: z.string(),
  status: openList(TripStatus.options),
  startDate: IsoDate.nullable(),
  endDate: IsoDate.nullable(),
  homeCurrency: CurrencyCode,
  paceOverride: openList(Pace.options).nullable(),
  role: openList(TripRole.options),
  version: z.number().int(),
});

export const ItineraryCity = z.object({
  id: z.uuid(),
  name: z.string(),
  tz: z.string(),
  startDate: IsoDate,
  endDate: IsoDate,
});

/** One date of the trip, with the city covering it (the later one on a shared travel day). */
export const ItineraryDay = z.object({
  date: IsoDate,
  cityId: z.uuid().nullable(),
  theme: z.string().nullable(),
  notes: z.string().nullable(),
  startLocal: LocalTime.nullable(),
  paceOverride: openList(Pace.options).nullable(),
});

export const ItineraryPlace = z.object({
  source: openList(PlaceSource.options),
  placeId: z.uuid().nullable(),
  providerRef: z.string().nullable(),
  name: z.string(),
  kind: openList(PlaceKind.options).nullable(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  attribution: z.string().nullable(),
});

/** Stored details of a saved place, attributed to the source that supplied them. */
export const ItineraryPlaceDetails = z.object({
  openingHours: z.string().nullable().describe("Raw opening_hours text, not parsed"),
  website: z.string().nullable(),
  phone: z.string().nullable(),
  providerRef: z.string(),
  source: z.string(),
  attribution: z.string(),
});

/** A stop's planned price as stored, in a response. */
export const ItineraryStopCost = z.object({
  amountMinor: MinorUnits,
  currency: CurrencyCode,
  basis: openList(CostBasis.options),
});

/** A stop. A fixed time is local wall-clock time in `tz`; no UTC instant is given. */
export const ItineraryStop = z.object({
  id: z.uuid(),
  date: IsoDate.nullable(),
  sortKey: z.string(),
  title: z.string(),
  kind: openList(StopKind.options),
  durationMin: z.number().int(),
  fixedStartLocal: LocalTime.nullable(),
  tz: z.string(),
  note: z.string().nullable(),
  bookingId: z.uuid().nullable(),
  version: z.number().int(),
  place: ItineraryPlace.nullable(),
  costInput: ItineraryStopCost.nullable(),
  details: ItineraryPlaceDetails.nullable(),
});

/** Travel between two consecutive stops: typed in by hand, or a walking estimate. */
export const ItineraryLeg = z.object({
  fromStopId: z.uuid(),
  toStopId: z.uuid(),
  kind: openList(LegKind.options),
  mode: openList(LegMode.options),
  minutes: z.number().int().nullable(),
  meters: z.number().int().nullable(),
});

/** `GET /v1/trips/{tripId}`: the whole itinerary in one response. */
export const ItineraryResponse = z.object({
  trip: ItineraryTrip,
  cities: z.array(ItineraryCity),
  days: z.array(ItineraryDay),
  stops: z.array(ItineraryStop),
  legs: z.array(ItineraryLeg),
});
export type ItineraryResponse = z.infer<typeof ItineraryResponse>;

/**
 * A total in the trip's home currency. Amounts in other currencies are never added; they are
 * listed in `unconverted`, and `incomplete` is true when that list is not empty.
 */
export const BudgetTotal = z.object({
  currency: CurrencyCode,
  amountMinor: MinorUnits,
  unconverted: z.array(Money),
  incomplete: z.boolean(),
});
export type BudgetTotal = z.infer<typeof BudgetTotal>;

/** One category's figures, one entry per currency. */
export const BudgetCategory = z.object({
  category: openList(CostCategory.options),
  estimate: z.array(Money),
  actual: z.array(Money),
  projected: z.array(Money),
});
export type BudgetCategory = z.infer<typeof BudgetCategory>;

/** The locked working budget, from its immutable snapshot. */
export const BudgetBaseline = z.object({
  snapshotId: z.uuid(),
  total: BudgetTotal,
  lockedAt: z.iso.datetime({ offset: true }),
  lockedBy: z.uuid().nullable(),
});

/** `GET /v1/trips/{tripId}/budget`. */
export const BudgetSummary = z.object({
  homeCurrency: CurrencyCode,
  categories: z.array(BudgetCategory),
  projected: BudgetTotal,
  baseline: BudgetBaseline.nullable(),
});
export type BudgetSummary = z.infer<typeof BudgetSummary>;
