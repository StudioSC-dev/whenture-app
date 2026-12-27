/**
 * Whenture database schema (draft v0.1), Drizzle ORM for Postgres 18.
 *
 * Two Postgres schemas we own:
 *   app     synced to phones and the web (per trip, per user), written through the API
 *   prices  server only: scraped prices, scores, scrape jobs (never synced)
 * Sign-in is provider-agnostic: any OpenID Connect issuer can sign a user in. Our own
 * app_user row (UUID v7) is the identity everything references; user_identity maps each
 * (issuer, subject) pair to it. If a sign-in library that keeps its own tables is chosen
 * later, those go in a separate `auth` schema and still map to app_user through user_identity.
 *
 * Conventions
 *   - IDs: UUID v7. Clients create their own (offline); the server default uses Postgres 18's uuidv7().
 *   - Money: integers in the currency's smallest unit (JPY has none, PHP has 2), plus an ISO currency code.
 *   - Time: local date + local time + IANA time zone for plans; timestamptz for real moments (flights, events).
 *   - Soft delete: deleted_at on anything a user can remove (undo, digest, sync tombstones).
 *   - JSONB: always carries a schema_version column next to it; validated with zod (TS) and Codable (Swift).
 *     If a JSON field is filtered, sorted or joined on, it becomes a real column.
 *   - Estimates are calculated by shared code, never stored, except in estimate_snapshot.
 */
import { sql } from 'drizzle-orm';
import {
  pgSchema, uuid, text, integer, bigint, boolean, date, time, timestamp, jsonb, real, numeric,
  smallint, primaryKey, index, uniqueIndex, check, foreignKey, unique, doublePrecision,
} from 'drizzle-orm/pg-core';

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */
export const app = pgSchema('app');
export const prices = pgSchema('prices');

const id = () => uuid('id').primaryKey().default(sql`uuidv7()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const deletedAt = () => timestamp('deleted_at', { withTimezone: true });
const money = (name: string) => bigint(name, { mode: 'number' });
const currency = (name = 'currency') => text(name).notNull(); // ISO 4217, e.g. 'PHP', 'JPY'

/* ------------------------------------------------------------------ */
/* Enums                                                               */
/* ------------------------------------------------------------------ */
export const tripRole = app.enum('trip_role', ['admin', 'co_admin', 'traveler', 'viewer']);
export const tripStatus = app.enum('trip_status', ['idea', 'planning', 'booked', 'active', 'done', 'archived']);
export const pace = app.enum('pace', ['easy', 'usual', 'packed']);
export const foodStyle = app.enum('food_style', ['lean', 'usual', 'generous']);
export const appearance = app.enum('appearance', ['auto', 'light', 'dark']);
export const prefSource = app.enum('pref_source', ['stated', 'inferred']);
export const stopKind = app.enum('stop_kind', [
  'flight', 'stay', 'food', 'coffee', 'activity', 'run', 'hike', 'wellness', 'shopping', 'transit', 'sight', 'other',
]);
export const placeKind = app.enum('place_kind', [
  'airport', 'station', 'hotel', 'restaurant', 'cafe', 'bar', 'park', 'trail', 'bathhouse', 'shop', 'sight', 'area', 'other',
]);
export const triState = app.enum('tri_state', ['yes', 'likely', 'no', 'unknown']);
export const costBasis = app.enum('cost_basis', ['per_person', 'per_group', 'per_room', 'per_vehicle']);
export const travelMode = app.enum('travel_mode', ['walk', 'train', 'bus', 'taxi', 'car', 'ferry', 'flight', 'airport_bus', 'other']);
export const suggestionStatus = app.enum('suggestion_status', ['pending', 'accepted', 'partly_accepted', 'declined', 'withdrawn', 'stale']);
export const commentTarget = app.enum('comment_target', ['trip', 'day', 'stop', 'suggestion', 'booking', 'document']);
export const bookingType = app.enum('booking_type', ['flight', 'hotel', 'train', 'restaurant', 'activity', 'car', 'other']);
export const bookingStatus = app.enum('booking_status', ['pending_confirm', 'confirmed', 'cancelled']);
export const ingestSource = app.enum('ingest_source', ['email', 'upload', 'share', 'scan', 'manual']);
export const documentKind = app.enum('document_kind', [
  'passport', 'visa', 'ticket', 'boarding_pass', 'hotel', 'insurance', 'receipt', 'itinerary', 'other',
]);
export const sensitivity = app.enum('sensitivity', ['normal', 'sensitive']);
export const costCategory = app.enum('cost_category', [
  'flights', 'hotels', 'food', 'transport', 'activities', 'wellness', 'shopping', 'fees', 'other',
]);
export const costPhase = app.enum('cost_phase', ['pre_trip', 'in_trip']);
export const costStatus = app.enum('cost_status', ['booked_unpaid', 'paid', 'refunded', 'cancelled']);
export const costSource = app.enum('cost_source', ['booking', 't_and_t', 'manual', 'upload']);
export const snapshotReason = app.enum('snapshot_reason', ['budget_set', 'booking_confirmed', 'trip_start', 'trip_end', 'manual']);
export const visitSource = app.enum('visit_source', ['trip', 'transaction', 'import']);
export const parseStatus = app.enum('parse_status', ['received', 'parsing', 'parsed', 'needs_review', 'failed', 'ignored']);
export const watchKind = app.enum('watch_kind', ['flight', 'hotel']);
export const placeLookupKind = app.enum('place_lookup_kind', ['search', 'details']);
export const placeLookupStatus = app.enum('place_lookup_status', ['queued', 'running', 'done', 'failed']);
export const flightLookupStatus = app.enum('flight_lookup_status', ['queued', 'running', 'done', 'failed']);

/* ------------------------------------------------------------------ */
/* JSON shapes (versioned; full zod/Codable definitions live in        */
/* packages/core)                                                      */
/* ------------------------------------------------------------------ */
export type CostInput = {
  v: 1;
  amountMinor?: number;     // typical price for this stop
  currency?: string;
  basis?: 'per_person' | 'per_group' | 'per_room' | 'per_vehicle';
  source?: 'place' | 'scraped' | 'user' | 'llm';
  override?: boolean;       // user typed it in; never auto-replaced
};
export type LegOption = {
  mode: string; minutes: number; minutesHigh?: number; costMinor?: number; currency?: string;
  estimatedFor?: string;    // ISO local datetime the estimate was made for
  source?: string;          // routing provider
};
export type SuggestionOp =
  | { op: 'add_stop'; date: string; afterStopId: string | null; stop: Record<string, unknown> }
  | { op: 'remove_stop'; stopId: string; base: Record<string, unknown> }
  | { op: 'replace_stop'; stopId: string; stop: Record<string, unknown>; base: Record<string, unknown> }
  | { op: 'update_stop'; stopId: string; fields: Record<string, unknown>; base: Record<string, unknown> }
  | { op: 'move_stop'; stopId: string; toDate: string; afterStopId: string | null; base: Record<string, unknown> }
  | { op: 'set_leg_mode'; fromStopId: string; toStopId: string; mode: string; base: { mode: string } }
  | { op: 'set_day'; date: string; fields: Record<string, unknown>; base: Record<string, unknown> };
export type PlaceSnapshot = {
  v: 1; name: string; kind: string; lat?: number; lng?: number; tz?: string; city?: string;
  typicalDurationMin?: number; cashOnly?: 'yes' | 'likely' | 'no' | 'unknown'; reservable?: 'yes' | 'likely' | 'no' | 'unknown';
  seats?: number; localTags?: string[]; waitNote?: string; reservationNote?: string; photoKey?: string;
};
export type EstimateLine = { key: string; category: string; phase: string; amountMinor: number; currency: string };

/* ================================================================== */
/* app schema: synced                                                  */
/* ================================================================== */

/* People and settings ---------------------------------------------- */
// Not synced (holds the email). Each user's own name is in user_settings; other members'
// names travel on trip_member, because the sync rules can't join tables.
export const appUser = app.table('app_user', {
  id: id(),
  email: text('email'),                       // contact email; may be an Apple private relay address
  createdAt: createdAt(),
  deletedAt: deletedAt(),                     // account deletion (App Store requirement)
});

// One row per sign-in method: Apple, Google, an email or passkey issuer, or our own.
// The API verifies the token (JWT via the issuer's JWKS) and looks up (issuer, subject).
export const userIdentity = app.table('user_identity', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  issuer: text('issuer').notNull(),           // OIDC iss, e.g. https://appleid.apple.com
  subject: text('subject').notNull(),         // OIDC sub
  email: text('email'),
  emailVerified: boolean('email_verified').notNull().default(false),
  createdAt: createdAt(),
  lastSignInAt: timestamp('last_sign_in_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('user_identity_issuer_subject_uq').on(t.issuer, t.subject),
  index('user_identity_user_idx').on(t.userId),
]);

// Server only (not synced). One browser signed in to the cloud app. The browser holds the session
// value in a cookie; only its SHA-256 is stored. It points at the identity, so removing a
// traveler's sign-in method ends their sessions. Expired rows are deleted during the next sign-in.
export const authSession = app.table('auth_session', {
  id: id(),
  identityId: uuid('identity_id').notNull().references(() => userIdentity.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: createdAt(),
  lastRenewedAt: timestamp('last_renewed_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => [index('auth_session_identity_idx').on(t.identityId)]);

export const userSettings = app.table('user_settings', {
  userId: uuid('user_id').primaryKey().references(() => appUser.id, { onDelete: 'cascade' }),
  displayName: text('display_name'),
  homeCurrency: text('home_currency').notNull().default('PHP'),
  pace: pace('pace').notNull().default('usual'),
  walkingLimitM: integer('walking_limit_m'),                 // null = no limit
  foodStyle: foodStyle('food_style').notNull().default('usual'),
  hotelClass: smallint('hotel_class').notNull().default(4),
  preferredAirlines: text('preferred_airlines').array().notNull().default(sql`'{}'::text[]`), // IATA codes
  earliestWake: time('earliest_wake').notNull().default('05:00'),
  airportLeadMinIntl: integer('airport_lead_min_intl').notNull().default(150),
  appearance: appearance('appearance').notNull().default('auto'),
  compareFlights: boolean('compare_flights').notNull().default(true),
  compareHotels: boolean('compare_hotels').notNull().default(true),
  fxCushionBp: integer('fx_cushion_bp').notNull().default(200), // 2.00%
  inboundAlias: text('inbound_alias').notNull().unique(),    // per-user forwarding address
  updatedAt: updatedAt(),
});

export const preference = app.table('preference', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),                 // e.g. 'food.avoid', 'hotel.style'
  value: jsonb('value').notNull(),
  schemaVersion: smallint('schema_version').notNull().default(1),
  source: prefSource('source').notNull(),
  confidence: real('confidence'),
  updatedAt: updatedAt(),
  deletedAt: deletedAt(),
}, (t) => [index('preference_user_key_idx').on(t.userId, t.key)]);

/* Trips -------------------------------------------------------------- */
export const trip = app.table('trip', {
  id: id(),
  ownerId: uuid('owner_id').notNull().references(() => appUser.id),
  title: text('title').notNull(),
  status: tripStatus('status').notNull().default('planning'),
  startDate: date('start_date'),
  endDate: date('end_date'),
  homeCurrency: text('home_currency').notNull().default('PHP'),
  paceOverride: pace('pace_override'),
  foodStyleOverride: foodStyle('food_style_override'),
  version: integer('version').notNull().default(1),  // bumped on every applied change
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: deletedAt(),
}, (t) => [
  index('trip_owner_idx').on(t.ownerId),
  index('trip_start_idx').on(t.startDate),
  check('trip_dates_chk', sql`${t.endDate} is null or ${t.startDate} is null or ${t.endDate} >= ${t.startDate}`),
]);

export const tripMember = app.table('trip_member', {
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  role: tripRole('role').notNull(),
  displayName: text('display_name').notNull(), // copied from the member's settings so other phones can show it
  paceOverride: pace('pace_override'),
  walkingLimitM: integer('walking_limit_m'),
  joinedAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.tripId, t.userId] }),
  uniqueIndex('trip_member_user_trip_idx').on(t.userId, t.tripId), // "my trips" and the sync rule
]);

export const invite = app.table('invite', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  role: tripRole('role').notNull().default('traveler'),
  tokenHash: text('token_hash').notNull().unique(),
  email: text('email'),
  createdBy: uuid('created_by').notNull().references(() => appUser.id),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  acceptedBy: uuid('accepted_by').references(() => appUser.id),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index('invite_trip_idx').on(t.tripId)]);

/** City segments: "Tokyo, Feb 17 to 21". Drives time zones and cost by destination. */
export const tripCity = app.table('trip_city', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  placeId: uuid('place_id').references(() => place.id),
  name: text('name').notNull(),
  tz: text('tz').notNull(),                  // IANA, e.g. 'Asia/Tokyo'
  startDate: date('start_date').notNull(),
  endDate: date('end_date').notNull(),
  sortKey: text('sort_key').notNull(),
  deletedAt: deletedAt(),
}, (t) => [index('trip_city_trip_idx').on(t.tripId, t.startDate)]);

/** Only exists once a day has a theme, notes or an override; days themselves come from trip dates. */
export const tripDay = app.table('trip_day', {
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  date: date('date').notNull(),
  theme: text('theme'),
  notes: text('notes'),
  paceOverride: pace('pace_override'),
  startLocal: time('start_local'),           // when the day starts (default from pace)
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.tripId, t.date] })]);

/* Places and visits --------------------------------------------------- */
export const place = app.table('place', {
  id: id(),
  name: text('name').notNull(),
  kind: placeKind('kind').notNull(),
  lat: numeric('lat', { precision: 9, scale: 6 }),
  lng: numeric('lng', { precision: 9, scale: 6 }),
  city: text('city'),
  country: text('country'),                   // ISO 3166-1 alpha-2
  tz: text('tz'),
  // Our own notes (safe to keep regardless of provider terms)
  typicalDurationMin: integer('typical_duration_min'),
  typicalPriceMinor: money('typical_price_minor'),
  typicalPriceCurrency: text('typical_price_currency'),
  priceBasis: costBasis('price_basis'),
  cashOnly: triState('cash_only').notNull().default('unknown'),
  reservable: triState('reservable').notNull().default('unknown'),
  seats: integer('seats'),                    // for group-size checks
  localTags: text('local_tags').array().notNull().default(sql`'{}'::text[]`), // 'for_runners', 'local'
  details: jsonb('details'),                  // wait times, reservation notes, hours summary
  detailsVersion: smallint('details_version').notNull().default(1),
  updatedAt: updatedAt(),
}, (t) => [index('place_city_kind_idx').on(t.country, t.city, t.kind)]);

export const placeProviderRef = app.table('place_provider_ref', {
  provider: text('provider').notNull(),       // 'google', 'mapbox', 'booking', 'agoda', 'overture'
  providerId: text('provider_id').notNull(),
  placeId: uuid('place_id').notNull().references(() => place.id, { onDelete: 'cascade' }),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }),
}, (t) => [
  primaryKey({ columns: [t.provider, t.providerId] }),
  index('place_provider_ref_place_idx').on(t.placeId),
]);

export const visit = app.table('visit', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  placeId: uuid('place_id').notNull().references(() => place.id),
  visitedOn: date('visited_on').notNull(),
  source: visitSource('source').notNull(),
  confidence: real('confidence').notNull().default(1),
  stopId: uuid('stop_id'),
  createdAt: createdAt(),
}, (t) => [index('visit_user_place_idx').on(t.userId, t.placeId, t.visitedOn)]);

/** Kept up to date on each new visit; powers "3rd visit" without counting on every screen. */
export const visitCount = app.table('visit_count', {
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  placeId: uuid('place_id').notNull().references(() => place.id),
  visits: integer('visits').notNull(),
  lastVisitedOn: date('last_visited_on').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.placeId] })]);

/* Plan ---------------------------------------------------------------- */
export const stop = app.table('stop', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  date: date('date'),                         // null = unscheduled ("places to visit")
  sortKey: text('sort_key').notNull(),        // fractional index within the day
  placeId: uuid('place_id').references(() => place.id),
  // Copy of the place details the phone needs (name, coordinates, tz, our notes on duration, cash, waits).
  // The sync engine can't join, so this travels with the stop; refreshed when the place changes.
  placeSnapshot: jsonb('place_snapshot').$type<PlaceSnapshot>(),
  placeSnapshotVersion: smallint('place_snapshot_version').notNull().default(1),
  title: text('title').notNull(),
  kind: stopKind('kind').notNull(),
  durationMin: integer('duration_min').notNull().default(60),
  fixedStartLocal: time('fixed_start_local'), // reservations, flights, timed entry
  tz: text('tz').notNull(),
  costInput: jsonb('cost_input').$type<CostInput>(),
  costInputVersion: smallint('cost_input_version').notNull().default(1),
  note: text('note'),
  bookingId: uuid('booking_id'),
  createdBy: uuid('created_by').notNull().references(() => appUser.id),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: deletedAt(),
}, (t) => [
  index('stop_trip_day_idx').on(t.tripId, t.date, t.sortKey),
  index('stop_place_idx').on(t.placeId),
  check('stop_duration_chk', sql`${t.durationMin} >= 0`),
  unique('stop_id_trip_uq').on(t.id, t.tripId),  // target of stop_attendance's composite foreign key
]);

/** Travel between two consecutive stops. Re-estimated when either stop moves or changes time. */
export const leg = app.table('leg', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  fromStopId: uuid('from_stop_id').notNull().references(() => stop.id, { onDelete: 'cascade' }),
  toStopId: uuid('to_stop_id').notNull().references(() => stop.id, { onDelete: 'cascade' }),
  mode: travelMode('mode').notNull(),
  options: jsonb('options').$type<LegOption[]>().notNull(),
  optionsVersion: smallint('options_version').notNull().default(1),
  estimatedFor: timestamp('estimated_for', { withTimezone: true }),
  estimatedAt: timestamp('estimated_at', { withTimezone: true }),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex('leg_pair_idx').on(t.tripId, t.fromStopId, t.toStopId)]);

/** Only written when someone skips; everyone else is assumed to be going. */
export const stopAttendance = app.table('stop_attendance', {
  stopId: uuid('stop_id').notNull(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  skipping: boolean('skipping').notNull().default(true),
  updatedAt: updatedAt(),
}, (t) => [
  primaryKey({ columns: [t.stopId, t.userId] }),
  index('stop_attendance_trip_idx').on(t.tripId),
  // The attendance row must carry the same trip as its stop
  foreignKey({ columns: [t.stopId, t.tripId], foreignColumns: [stop.id, stop.tripId] }).onDelete('cascade'),
]);

/* Collaboration ------------------------------------------------------- */
export const suggestion = app.table('suggestion', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  authorId: uuid('author_id').notNull().references(() => appUser.id),
  title: text('title').notNull(),
  note: text('note'),
  ops: jsonb('ops').$type<SuggestionOp[]>().notNull(),
  schemaVersion: smallint('schema_version').notNull().default(1),
  status: suggestionStatus('status').notNull().default('pending'),
  acceptedOps: smallint('accepted_ops').array(),   // indexes into ops, for partial accepts
  decidedBy: uuid('decided_by').references(() => appUser.id),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decisionNote: text('decision_note'),
  createdAt: createdAt(),
}, (t) => [index('suggestion_trip_status_idx').on(t.tripId, t.status, t.createdAt)]);

export const comment = app.table('comment', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  authorId: uuid('author_id').notNull().references(() => appUser.id),
  targetType: commentTarget('target_type').notNull(),
  targetId: uuid('target_id'),
  parentId: uuid('parent_id'),
  body: text('body').notNull(),
  createdAt: createdAt(),
  editedAt: timestamp('edited_at', { withTimezone: true }),
  deletedAt: deletedAt(),
}, (t) => [index('comment_target_idx').on(t.tripId, t.targetType, t.targetId, t.createdAt)]);

/** Append-only log of applied changes, with how to reverse them. Powers undo and the daily digest. */
export const activity = app.table('activity', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  actorId: uuid('actor_id').notNull().references(() => appUser.id),
  kind: text('kind').notNull(),               // 'edit', 'suggestion_accepted', 'booking_confirmed', ...
  ops: jsonb('ops').$type<SuggestionOp[]>(),
  inverseOps: jsonb('inverse_ops').$type<SuggestionOp[]>(),
  schemaVersion: smallint('schema_version').notNull().default(1),
  suggestionId: uuid('suggestion_id'),
  tripVersion: integer('trip_version').notNull(),
  createdAt: createdAt(),
}, (t) => [index('activity_trip_time_idx').on(t.tripId, t.createdAt.desc())]);

/* Bookings, flights, documents, inbox -------------------------------- */
export const inboundMessage = app.table('inbound_message', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  tripId: uuid('trip_id').references(() => trip.id, { onDelete: 'set null' }),
  source: ingestSource('source').notNull(),
  r2Key: text('r2_key').notNull(),            // raw email or file
  fromAddress: text('from_address'),
  subject: text('subject'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  status: parseStatus('status').notNull().default('received'),
  parsed: jsonb('parsed'),
  parsedVersion: smallint('parsed_version'),
  bookingId: uuid('booking_id'),
}, (t) => [index('inbound_user_time_idx').on(t.userId, t.receivedAt.desc())]);

export const booking = app.table('booking', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  type: bookingType('type').notNull(),
  status: bookingStatus('status').notNull().default('pending_confirm'),
  provider: text('provider'),                 // 'PAL', 'Booking.com', ...
  confirmationCode: text('confirmation_code'),
  startsAt: timestamp('starts_at', { withTimezone: true }),
  endsAt: timestamp('ends_at', { withTimezone: true }),
  estimateKey: text('estimate_key'),          // which estimate line this booking covers
  details: jsonb('details'),
  detailsVersion: smallint('details_version').notNull().default(1),
  source: ingestSource('source').notNull(),
  inboundMessageId: uuid('inbound_message_id').references(() => inboundMessage.id),
  createdBy: uuid('created_by').notNull().references(() => appUser.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: deletedAt(),
}, (t) => [
  index('booking_trip_type_idx').on(t.tripId, t.type, t.startsAt),
  unique('booking_id_trip_uq').on(t.id, t.tripId),  // target of booking_traveler's composite foreign key
]);

export const bookingTraveler = app.table('booking_traveler', {
  bookingId: uuid('booking_id').notNull(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
}, (t) => [
  primaryKey({ columns: [t.bookingId, t.userId] }),
  index('booking_traveler_trip_idx').on(t.tripId),
  // The traveler row must carry the same trip as its booking
  foreignKey({ columns: [t.bookingId, t.tripId], foreignColumns: [booking.id, booking.tripId] }).onDelete('cascade'),
]);

export const flightSegment = app.table('flight_segment', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  bookingId: uuid('booking_id').references(() => booking.id, { onDelete: 'cascade' }),
  carrier: text('carrier').notNull(),         // IATA, 'PR'
  flightNumber: text('flight_number').notNull(),
  depAirport: text('dep_airport').notNull(),  // IATA, 'MNL'
  arrAirport: text('arr_airport').notNull(),
  depTerminal: text('dep_terminal'),
  arrTerminal: text('arr_terminal'),
  scheduledDep: timestamp('scheduled_dep', { withTimezone: true }).notNull(),
  scheduledArr: timestamp('scheduled_arr', { withTimezone: true }).notNull(),
  depTz: text('dep_tz').notNull(),
  arrTz: text('arr_tz').notNull(),
  cabin: text('cabin'),
  liveStatus: jsonb('live_status'),           // latest status from the flight-status provider
  liveStatusVersion: smallint('live_status_version').notNull().default(1),
  liveStatusAt: timestamp('live_status_at', { withTimezone: true }),
  deletedAt: deletedAt(),
}, (t) => [
  index('flight_segment_trip_idx').on(t.tripId, t.scheduledDep),
  index('flight_segment_tracking_idx').on(t.scheduledDep), // "flights departing in the next 48 hours"
]);

export const document = app.table('document', {
  id: id(),
  tripId: uuid('trip_id').references(() => trip.id, { onDelete: 'cascade' }),
  ownerUserId: uuid('owner_user_id').references(() => appUser.id, { onDelete: 'cascade' }), // null = shared with the trip
  bookingId: uuid('booking_id').references(() => booking.id, { onDelete: 'set null' }),
  kind: documentKind('kind').notNull(),
  title: text('title').notNull(),
  r2Key: text('r2_key').notNull(),
  mime: text('mime').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  sha256: text('sha256').notNull(),
  sensitivity: sensitivity('sensitivity').notNull().default('normal'),
  clientEncrypted: boolean('client_encrypted').notNull().default(false),
  source: ingestSource('source').notNull(),
  createdAt: createdAt(),
  deletedAt: deletedAt(),
}, (t) => [
  index('document_trip_idx').on(t.tripId),
  index('document_owner_idx').on(t.ownerUserId),
  // Passports and visas are always sensitive: owner and trip admins only
  check('document_identity_sensitive_chk', sql`${t.kind} not in ('passport', 'visa') or ${t.sensitivity} = 'sensitive'`),
]);

/* Money ------------------------------------------------------------------ */
export const fxRate = app.table('fx_rate', {
  id: id(),
  base: text('base').notNull(),               // 'JPY'
  quote: text('quote').notNull(),             // 'PHP'
  mid: numeric('mid', { precision: 18, scale: 8 }).notNull(),
  used: numeric('used', { precision: 18, scale: 8 }).notNull(), // 30-day high + cushion
  source: text('source').notNull(),           // 't_and_t', 'frankfurter'
  asOf: date('as_of').notNull(),
}, (t) => [uniqueIndex('fx_rate_pair_day_idx').on(t.base, t.quote, t.asOf, t.source)]);

/** Real money only. Estimates are calculated from the plan; see estimate_snapshot for saved copies. */
export const costItem = app.table('cost_item', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  estimateKey: text('estimate_key'),          // 'flights', 'hotel:tokyo', 'stop:<id>', null = unplanned
  category: costCategory('category').notNull(),
  phase: costPhase('phase').notNull(),
  status: costStatus('status').notNull(),
  amountMinor: money('amount_minor').notNull(),
  currency: currency(),
  chargedPhpMinor: money('charged_php_minor'), // actual peso amount charged, when known
  fxRateId: uuid('fx_rate_id').references(() => fxRate.id),
  paidBy: uuid('paid_by').references(() => appUser.id),
  source: costSource('source').notNull(),
  sourceId: text('source_id'),                // booking id or T&T transaction id
  stopId: uuid('stop_id'),
  spentOn: date('spent_on'),
  note: text('note'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: deletedAt(),
}, (t) => [
  index('cost_item_trip_category_idx').on(t.tripId, t.category),
  index('cost_item_trip_key_idx').on(t.tripId, t.estimateKey),
  uniqueIndex('cost_item_source_idx').on(t.source, t.sourceId),  // re-syncing never duplicates
  unique('cost_item_id_trip_uq').on(t.id, t.tripId),  // target of cost_share's composite foreign key
]);

export const costShare = app.table('cost_share', {
  costItemId: uuid('cost_item_id').notNull(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  shareMinor: money('share_minor').notNull(),    // in the currency of the cost item
}, (t) => [
  primaryKey({ columns: [t.costItemId, t.userId] }),
  index('cost_share_trip_idx').on(t.tripId),
  // The share row must carry the same trip as its cost item
  foreignKey({ columns: [t.costItemId, t.tripId], foreignColumns: [costItem.id, costItem.tripId] }).onDelete('cascade'),
]);

export const estimateSnapshot = app.table('estimate_snapshot', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  reason: snapshotReason('reason').notNull(),
  lines: jsonb('lines').$type<EstimateLine[]>().notNull(),
  schemaVersion: smallint('schema_version').notNull().default(1),
  totalMinor: money('total_minor').notNull(),
  currency: currency(),
  tripVersion: integer('trip_version').notNull(),
  fxRateIds: uuid('fx_rate_ids').array(),
  createdAt: createdAt(),
}, (t) => [index('estimate_snapshot_trip_idx').on(t.tripId, t.createdAt.desc())]);

export const budget = app.table('budget', {
  tripId: uuid('trip_id').primaryKey().references(() => trip.id, { onDelete: 'cascade' }),
  amountMinor: money('amount_minor').notNull(),
  currency: currency(),
  snapshotId: uuid('snapshot_id').notNull().references(() => estimateSnapshot.id),
  setBy: uuid('set_by').notNull().references(() => appUser.id),
  setAt: createdAt(),
});

/** The one stored derived value: lets "Your trips" show totals without recalculating every trip. */
export const tripSummary = app.table('trip_summary', {
  tripId: uuid('trip_id').primaryKey().references(() => trip.id, { onDelete: 'cascade' }),
  tripVersion: integer('trip_version').notNull(),
  estimateTotalMinor: money('estimate_total_minor').notNull(),
  actualTotalMinor: money('actual_total_minor').notNull(),
  currency: currency(),
  updatedAt: updatedAt(),
});

/* Prep, watch, notifications ------------------------------------------ */
export const checklistItem = app.table('checklist_item', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  ruleKey: text('rule_key'),                  // 'visa:JP', 'etravel', 'checkin:<segment>'; null = added by hand
  title: text('title').notNull(),
  detail: text('detail'),
  assigneeIds: uuid('assignee_ids').array().notNull().default(sql`'{}'::uuid[]`),
  dueStart: date('due_start'),
  dueEnd: date('due_end'),
  unlocksAt: timestamp('unlocks_at', { withTimezone: true }),
  doneBy: uuid('done_by').references(() => appUser.id),
  doneAt: timestamp('done_at', { withTimezone: true }),
  sortKey: text('sort_key').notNull(),
  createdAt: createdAt(),
  deletedAt: deletedAt(),
}, (t) => [
  index('checklist_trip_due_idx').on(t.tripId, t.dueStart),
  uniqueIndex('checklist_trip_rule_idx').on(t.tripId, t.ruleKey),
]);

export const priceWatch = app.table('price_watch', {
  id: id(),
  tripId: uuid('trip_id').notNull().references(() => trip.id, { onDelete: 'cascade' }),
  kind: watchKind('kind').notNull(),
  params: jsonb('params').notNull(),          // route, dates, cabin, filter / city, area, class
  paramsVersion: smallint('params_version').notNull().default(1),
  thresholdBp: integer('threshold_bp').notNull().default(800), // alert at 8% under estimate
  lastAlertAt: timestamp('last_alert_at', { withTimezone: true }),
  active: boolean('active').notNull().default(true),
  createdAt: createdAt(),
  deletedAt: deletedAt(),
}, (t) => [
  index('price_watch_active_idx').on(t.active, t.kind),
  index('price_watch_trip_idx').on(t.tripId),
]);

export const notification = app.table('notification', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  tripId: uuid('trip_id').references(() => trip.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  payload: jsonb('payload').notNull(),
  payloadVersion: smallint('payload_version').notNull().default(1),
  createdAt: createdAt(),
  pushedAt: timestamp('pushed_at', { withTimezone: true }),
  readAt: timestamp('read_at', { withTimezone: true }),
}, (t) => [index('notification_user_time_idx').on(t.userId, t.createdAt.desc())]);

// Server only (not synced). Every write carries an Idempotency-Key header; the phone's offline
// upload queue retries, so a repeated key returns the stored response instead of applying twice.
// Rows older than 24 hours are deleted by a worker job.
export const idempotencyKey = app.table('idempotency_key', {
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  requestHash: text('request_hash').notNull(),  // same key with a different body is rejected
  status: smallint('status').notNull(),
  response: jsonb('response'),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.userId, t.key] }),
  index('idempotency_key_created_idx').on(t.createdAt),
]);

// Server only (not synced). Place searches and detail fetches, queued by the API and run by the
// place lookup runner outside every request, so no slow third party sits on the request path.
// A search belongs to the user who asked; a details lookup to the place it refreshes. Rows older
// than 24 hours are deleted by the runner.
export const placeLookup = app.table('place_lookup', {
  id: id(),
  kind: placeLookupKind('kind').notNull(),
  status: placeLookupStatus('status').notNull().default('queued'),
  userId: uuid('user_id').references(() => appUser.id, { onDelete: 'cascade' }),   // searches
  query: text('query'),
  nearLat: doublePrecision('near_lat'),
  nearLng: doublePrecision('near_lng'),
  placeId: uuid('place_id').references(() => place.id, { onDelete: 'cascade' }),  // details
  providerRef: text('provider_ref'),          // details: the provider-qualified reference to fetch, e.g. 'osm:way/1'
  results: jsonb('results'),
  resultsVersion: smallint('results_version').notNull().default(1),
  error: text('error'),                       // 'rate_limited', 'unavailable', 'bad_request'
  attempts: integer('attempts').notNull().default(0),
  createdAt: createdAt(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => [
  check('place_lookup_search_chk', sql`${t.kind} <> 'search' or (${t.userId} is not null and ${t.query} is not null)`),
  check('place_lookup_details_chk', sql`${t.kind} <> 'details' or ${t.placeId} is not null`),
  index('place_lookup_claim_idx').on(t.status, t.createdAt),
  index('place_lookup_created_idx').on(t.createdAt),
  uniqueIndex('place_lookup_details_active_uq').on(t.placeId)
    .where(sql`${t.kind} = 'details' and ${t.status} in ('queued', 'running')`),
]);

// Server only (not synced). Flight lookups by number and local date, queued by the API and run
// by the flight lookup runner outside every request. Only the legs the traveler is shown are kept,
// never the source's raw answer. A lookup is served for 7 days, then deleted by the runner: the
// source's terms allow no shared store of its data past 7 days.
export const flightLookup = app.table('flight_lookup', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => appUser.id, { onDelete: 'cascade' }),
  flightNumber: text('flight_number').notNull(),   // 'ZZ428', as the request's check returns it
  flightDate: date('flight_date').notNull(),       // local date of departure
  status: flightLookupStatus('status').notNull().default('queued'),
  legs: jsonb('legs'),
  legsVersion: smallint('legs_version').notNull().default(1),
  attribution: text('attribution'),                // the source's line at the time of the answer
  attributionUrl: text('attribution_url'),         // the https address that line links to, or null
  busyToday: boolean('busy_today'),                // set once, when the lookup finishes
  error: text('error'),                            // 'not_found', 'unavailable', 'limit_reached', 'bad_request'
  calls: integer('calls').notNull().default(0),    // calls recorded for this lookup, at most 2
  createdAt: createdAt(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => [
  index('flight_lookup_claim_idx').on(t.status, t.createdAt),
  index('flight_lookup_created_idx').on(t.createdAt),
]);

// Server only (not synced). One row per call to the flight source, recorded before the call is
// made: the daily and weekly caps count these. Rows older than 7 days are deleted by the runner.
export const flightSourceCall = app.table('flight_source_call', {
  id: id(),
  calledAt: timestamp('called_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('flight_source_call_called_idx').on(t.calledAt)]);

/* ================================================================== */
/* prices schema: server only, never synced                            */
/* ================================================================== */
export const fareFilter = prices.enum('fare_filter', ['cheapest', 'preferred']);
export const cabin = prices.enum('cabin', ['economy', 'premium_economy', 'business', 'first']);
export const jobKind = prices.enum('job_kind', ['month_calendar', 'exact_dates', 'hotel_search']);
export const jobStatus = prices.enum('job_status', ['queued', 'running', 'done', 'failed', 'paused']);
export const runOutcome = prices.enum('run_outcome', ['ok', 'parse_error', 'blocked', 'timeout', 'error']);
export const score = prices.enum('score', ['good', 'ok', 'avoid']);

export const destination = prices.table('destination', {
  id: id(),
  name: text('name').notNull(),               // 'Tokyo'
  country: text('country').notNull(),
  airports: text('airports').array().notNull(), // ['HND', 'NRT']
  isLocal: boolean('is_local').notNull().default(false),
  defaultNights: smallint('default_nights').notNull(),
  hotelBudgetShare: real('hotel_budget_share'), // weight for the trip-total index
});

export const seasonNote = prices.table('season_note', {
  id: id(),
  destinationId: uuid('destination_id').notNull().references(() => destination.id, { onDelete: 'cascade' }),
  month: smallint('month').notNull(),         // 1 to 12
  adjustment: real('adjustment').notNull(),   // added to the index, e.g. +0.15 for typhoon season
  reason: text('reason').notNull(),
  sourceUrl: text('source_url'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
}, (t) => [index('season_note_dest_month_idx').on(t.destinationId, t.month)]);

export const watchRoute = prices.table('watch_route', {
  id: id(),
  origin: text('origin').notNull(),           // 'MNL'
  destinationId: uuid('destination_id').notNull().references(() => destination.id),
  airports: text('airports').array().notNull(),
  cabins: cabin('cabins').array().notNull(),
  filters: fareFilter('filters').array().notNull(),
  nights: smallint('nights').notNull(),
  everyDays: smallint('every_days').notNull().default(1),
  priority: smallint('priority').notNull().default(5),
  active: boolean('active').notNull().default(true),
});

export const watchHotelArea = prices.table('watch_hotel_area', {
  id: id(),
  destinationId: uuid('destination_id').notNull().references(() => destination.id),
  area: text('area').notNull(),               // 'Shibuya'
  hotelClass: smallint('hotel_class').notNull().default(4),
  everyDays: smallint('every_days').notNull().default(7),
  pinnedProviderIds: text('pinned_provider_ids').array().notNull().default(sql`'{}'::text[]`),
  active: boolean('active').notNull().default(true),
});

export const scrapeJob = prices.table('scrape_job', {
  id: id(),
  source: text('source').notNull(),           // 'google_flights', 'booking', 'agoda'
  kind: jobKind('kind').notNull(),
  params: jsonb('params').notNull(),
  scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
  priority: smallint('priority').notNull().default(5), // 1 = first; planned-trip checks beat calendars
  dedupeKey: text('dedupe_key').notNull(),     // source + kind + params hash + day: the scheduler never queues a job twice
  status: jobStatus('status').notNull().default('queued'),
  attempts: smallint('attempts').notNull().default(0),
  lockedBy: text('locked_by'),                // runner id that claimed it
  startedAt: timestamp('started_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: createdAt(),
}, (t) => [
  index('scrape_job_queue_idx').on(t.status, t.priority, t.scheduledFor),
  uniqueIndex('scrape_job_dedupe_uq').on(t.dedupeKey),
]);

// Back-off per source: a block page, CAPTCHA or 3 failures in a row pause the source.
export const sourceState = prices.table('source_state', {
  source: text('source').primaryKey(),
  pausedUntil: timestamp('paused_until', { withTimezone: true }),
  consecutiveFailures: smallint('consecutive_failures').notNull().default(0),
  lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
  lastBlockAt: timestamp('last_block_at', { withTimezone: true }),
  note: text('note'),
});

export const scrapeRun = prices.table('scrape_run', {
  id: id(),
  jobId: uuid('job_id').notNull().references(() => scrapeJob.id, { onDelete: 'cascade' }),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  outcome: runOutcome('outcome'),
  rawKey: text('raw_key'),                    // BlobStore key of the saved raw responses
  parserVersion: text('parser_version'),
  rowsWritten: integer('rows_written').notNull().default(0),
  peakMemoryMb: integer('peak_memory_mb'),
}, (t) => [index('scrape_run_time_idx').on(t.startedAt.desc())]);

/**
 * Every observed flight price. Partitioned by month of observed_at (declared in a raw SQL migration;
 * Drizzle doesn't model partitions). BRIN on observed_at for range scans; B-tree for date lookups.
 */
export const flightPriceObs = prices.table('flight_price_obs', {
  id: uuid('id').notNull().default(sql`uuidv7()`),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  source: text('source').notNull(),
  routeId: uuid('route_id').notNull(),
  origin: text('origin').notNull(),
  dest: text('dest').notNull(),
  departDate: date('depart_date').notNull(),
  returnDate: date('return_date'),
  nights: smallint('nights'),
  cabin: cabin('cabin').notNull(),
  filter: fareFilter('filter').notNull(),
  carriers: text('carriers').array(),
  stops: smallint('stops'),
  priceMinor: money('price_minor').notNull(),
  currency: currency(),
  runId: uuid('run_id'),
}, (t) => [
  primaryKey({ columns: [t.observedAt, t.id] }),   // partition key must be part of the primary key
  index('flight_obs_date_idx').on(t.routeId, t.cabin, t.filter, t.departDate, t.observedAt.desc()),
  index('flight_obs_observed_brin').using('brin', t.observedAt),
]);

/** One row per route, cabin, fare filter and departure date: what the month view reads. */
export const flightPriceLatest = prices.table('flight_price_latest', {
  routeId: uuid('route_id').notNull(),
  cabin: cabin('cabin').notNull(),
  filter: fareFilter('filter').notNull(),
  departDate: date('depart_date').notNull(),
  nights: smallint('nights'),
  priceMinor: money('price_minor').notNull(),
  currency: currency(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  obsCount: integer('obs_count').notNull().default(1),
  minSeenMinor: money('min_seen_minor').notNull(),
  p25Minor: money('p25_minor'),               // refreshed nightly from history
}, (t) => [primaryKey({ columns: [t.routeId, t.cabin, t.filter, t.departDate] })]);

export const flightItineraryObs = prices.table('flight_itinerary_obs', {
  id: id(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  priceWatchId: uuid('price_watch_id'),
  routeId: uuid('route_id'),
  departDate: date('depart_date').notNull(),
  returnDate: date('return_date'),
  cabin: cabin('cabin').notNull(),
  carriers: text('carriers').array().notNull(),
  flightNumbers: text('flight_numbers').array(),
  priceMinor: money('price_minor').notNull(),
  currency: currency(),
  typicalLowMinor: money('typical_low_minor'),   // Google's "typical price" range when shown
  typicalHighMinor: money('typical_high_minor'),
  details: jsonb('details'),
  runId: uuid('run_id'),
}, (t) => [index('flight_itin_watch_idx').on(t.priceWatchId, t.observedAt.desc())]);

/** Partitioned by month of observed_at, like flight_price_obs. */
export const hotelPriceObs = prices.table('hotel_price_obs', {
  id: uuid('id').notNull().default(sql`uuidv7()`),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  source: text('source').notNull(),
  areaId: uuid('area_id').notNull(),
  providerPropertyId: text('provider_property_id').notNull(),
  placeId: uuid('place_id'),
  stars: real('stars'),
  checkIn: date('check_in').notNull(),
  nights: smallint('nights').notNull(),
  totalMinor: money('total_minor').notNull(),
  currency: currency(),
  taxesIncluded: boolean('taxes_included'),
  freeCancellation: boolean('free_cancellation'),
  runId: uuid('run_id'),
}, (t) => [
  primaryKey({ columns: [t.observedAt, t.id] }),
  index('hotel_obs_area_idx').on(t.areaId, t.checkIn, t.nights, t.observedAt.desc()),
  index('hotel_obs_observed_brin').using('brin', t.observedAt),
]);

export const routeMonthStats = prices.table('route_month_stats', {
  routeId: uuid('route_id').notNull(),
  cabin: cabin('cabin').notNull(),
  filter: fareFilter('filter').notNull(),
  month: date('month').notNull(),             // first day of the departure month
  medianMinor: money('median_minor').notNull(),
  p25Minor: money('p25_minor').notNull(),
  p75Minor: money('p75_minor').notNull(),
  minMinor: money('min_minor').notNull(),
  samples: integer('samples').notNull(),
  currency: currency(),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.routeId, t.cabin, t.filter, t.month] })]);

/** What the year view reads: 12 rows per destination, rebuilt nightly. */
export const windowScore = prices.table('window_score', {
  destinationId: uuid('destination_id').notNull().references(() => destination.id, { onDelete: 'cascade' }),
  month: date('month').notNull(),
  flightIndex: real('flight_index'),
  hotelIndex: real('hotel_index'),
  tripIndex: real('trip_index'),
  adjustment: real('adjustment').notNull().default(0),
  score: score('score').notNull(),
  reasons: jsonb('reasons').notNull(),        // [{ text, kind: 'price' | 'season' | 'holiday' | 'weather' }]
  reasonsVersion: smallint('reasons_version').notNull().default(1),
  historyDays: integer('history_days').notNull(), // under 60 = "early estimate"
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.destinationId, t.month] })]);

// Bumped by the analytics job when a nightly run finishes, so the API can drop its cached
// scores and change ETags. One row per output ('window_score', 'route_month_stats', ...).
export const scoresVersion = prices.table('scores_version', {
  name: text('name').primaryKey(),
  version: integer('version').notNull().default(1),
  builtAt: timestamp('built_at', { withTimezone: true }).notNull().defaultNow(),
  runSeconds: real('run_seconds'),
});
