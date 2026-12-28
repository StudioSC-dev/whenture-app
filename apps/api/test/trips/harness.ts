import {
  BookingsResponse,
  BudgetSummary,
  ItineraryResponse,
  TripListResponse,
} from "@whenture/contracts";
import { createDb, type Db } from "@whenture/db";
import {
  type BlobStore,
  type Identity,
  IdentityError,
  type Routing,
  type VerifiedIdentity,
} from "@whenture/ports";
import { FakeRouting } from "@whenture/ports/fakes";
import type postgres from "postgres";
import { expect, inject } from "vitest";
import type { ApiApp, Profile } from "../../src/app.ts";
import { type FeatureRoutes, NO_FEATURES } from "../../src/features/flags.ts";
import { uuidv7 } from "../../src/middleware/request-id.ts";
import type { PlaceLookups } from "../../src/types.ts";
import { buildApp, ownerSql } from "../helpers.ts";

/*
 * Shared setup for the trip and place search scenarios: an app on the shared test database as the
 * API login, an Identity whose tokens tests add as they create users, a query counter, and small
 * request helpers. Every id is a fresh UUID v7, so files never collide on the shared database.
 */

let lastMs = 0;
/** A fresh UUID v7; each call gets a later millisecond, so ids sort in creation order. */
export function newId(): string {
  lastMs = Math.max(Date.now(), lastMs + 1);
  return uuidv7(lastMs);
}

/** A provider reference no other test uses. */
export const freshRef = () => `osm:node/${Date.now()}${Math.floor(Math.random() * 1e6)}`;

/** A fresh `Idempotency-Key`. */
export const newKey = () => `key-${newId()}`;

class TestIdentity implements Identity {
  readonly tokens = new Map<string, VerifiedIdentity>();
  async verify(token: string): Promise<VerifiedIdentity> {
    const found = this.tokens.get(token);
    if (!found) throw new IdentityError("malformed", "Unknown token");
    return found;
  }
}

/** A response: the body is the parsed JSON object, or `{}` when there is none. */
export type Reply = { status: number; headers: Headers; body: Record<string, unknown> };

export interface TestUser {
  id: string;
  token: string;
}

export interface Harness {
  owner: postgres.Sql;
  db: Db;
  app: ApiApp;
  /** The tokens the app accepts; another harness can share them. */
  identity: TestIdentity;
  /** The app's log lines, for diagnosing a failure. */
  logText(): string;
  /** SQL text of every statement the app's pool sent since the last `resetQueries`. */
  queries: string[];
  resetQueries(): void;
  user(options?: { displayName?: string }): Promise<TestUser>;
  call(
    user: TestUser | null,
    method: string,
    path: string,
    body?: unknown,
    options?: { key?: string | null; headers?: Record<string, string> },
  ): Promise<Reply>;
  /** `POST /v1/trips` with a fresh key; expects 201 and returns the trip id. */
  createTrip(user: TestUser, input?: Record<string, unknown>): Promise<string>;
  /** `POST /v1/trips/{tripId}/changes` with a fresh key unless one is given. */
  change(user: TestUser, tripId: string, changes: unknown[], key?: string): Promise<Reply>;
  /** `change`, expecting 200. */
  apply(user: TestUser, tripId: string, changes: unknown[]): Promise<Reply>;
  itinerary(user: TestUser, tripId: string): Promise<ItineraryResponse>;
  budget(user: TestUser, tripId: string): Promise<BudgetSummary>;
  /** The trip's bookings, as the read lists them. */
  bookings(user: TestUser, tripId: string): Promise<BookingsResponse["bookings"]>;
  list(user: TestUser, query?: string): Promise<TripListResponse>;
  /** Adds `user` to the trip with `role` (fixture; membership changes are a later ticket). */
  addMember(tripId: string, user: TestUser, role: string): Promise<void>;
  close(): Promise<void>;
}

const ISSUER = "https://issuer.trips.test";

export type HarnessOptions = {
  routing?: Routing;
  profile?: Profile;
  db?: Db;
  lookups?: PlaceLookups;
  identity?: TestIdentity;
  files?: BlobStore | null;
  storageLimitMs?: number;
  /** A test's own routes, mounted behind the `comments` flag with every middleware in front. */
  testRoutes?: FeatureRoutes["comments"];
};

/** Builds the harness; call `close` in `afterAll`. */
export function harness(options: HarnessOptions = {}): Harness {
  const { ownerUrl, apiUrl } = inject("db");
  const owner = ownerSql(ownerUrl);
  const queries: string[] = [];
  const db =
    options.db ?? createDb(apiUrl, { role: "api", max: 4, onQuery: (t) => queries.push(t) });
  const identity = options.identity ?? new TestIdentity();
  const { app, logs } = buildApp(
    {
      db,
      identity,
      routing: options.routing ?? new FakeRouting(),
      ...(options.profile === undefined ? {} : { profile: options.profile }),
      ...(options.lookups === undefined ? {} : { lookups: options.lookups }),
      ...(options.files === undefined ? {} : { files: options.files }),
      ...(options.testRoutes === undefined ? {} : { features: { ...NO_FEATURES, comments: true } }),
    },
    {
      ...(options.storageLimitMs === undefined ? {} : { storageLimitMs: options.storageLimitMs }),
      ...(options.testRoutes === undefined
        ? {}
        : { featureRoutes: { comments: options.testRoutes } }),
    },
  );

  const call: Harness["call"] = async (user, method, path, body, callOptions = {}) => {
    const headers: Record<string, string> = { ...callOptions.headers };
    if (user !== null) headers.Authorization = `Bearer ${user.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const key =
      callOptions.key === undefined ? (method === "POST" ? newKey() : null) : callOptions.key;
    if (key !== null) headers["Idempotency-Key"] = key;
    const res = await app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      if (text !== "") parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { text };
    }
    return { status: res.status, headers: res.headers, body: parsed };
  };

  const h: Harness = {
    owner,
    db,
    app,
    identity,
    logText: () => logs.text(),
    queries,
    resetQueries: () => {
      queries.length = 0;
    },
    async user(userOptions = {}) {
      const subject = `sub-${newId()}`;
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO app.app_user DEFAULT VALUES RETURNING id`;
      if (!row) throw new Error("no user");
      await owner`INSERT INTO app.user_identity (user_id, issuer, subject)
                  VALUES (${row.id}, ${ISSUER}, ${subject})`;
      if (userOptions.displayName !== undefined) {
        await owner`INSERT INTO app.user_settings (user_id, display_name, inbound_alias)
                    VALUES (${row.id}, ${userOptions.displayName}, ${`alias-${newId()}`})`;
      }
      const token = `tok-${subject}`;
      identity.tokens.set(token, { issuer: ISSUER, subject, email: null });
      return { id: row.id, token };
    },
    call,
    async createTrip(user, input = {}) {
      const id = (input.id as string | undefined) ?? newId();
      const reply = await call(user, "POST", "/v1/trips", { id, title: "Trip", ...input });
      if (reply.status !== 201) {
        throw new Error(`createTrip: ${reply.status} ${JSON.stringify(reply.body)}`);
      }
      return id;
    },
    change: (user, tripId, changes, key) =>
      call(
        user,
        "POST",
        `/v1/trips/${tripId}/changes`,
        { changes },
        key === undefined ? {} : { key },
      ),
    async apply(user, tripId, changes) {
      const reply = await h.change(user, tripId, changes);
      if (reply.status !== 200) {
        throw new Error(`apply: ${reply.status} ${JSON.stringify(reply.body)}`);
      }
      return reply;
    },
    async itinerary(user, tripId) {
      const reply = await call(user, "GET", `/v1/trips/${tripId}`);
      if (reply.status !== 200) throw new Error(`itinerary: ${reply.status}`);
      return ItineraryResponse.parse(reply.body);
    },
    async budget(user, tripId) {
      const reply = await call(user, "GET", `/v1/trips/${tripId}/budget`);
      if (reply.status !== 200) throw new Error(`budget: ${reply.status}`);
      return BudgetSummary.parse(reply.body);
    },
    async bookings(user, tripId) {
      const reply = await call(user, "GET", `/v1/trips/${tripId}/bookings`);
      if (reply.status !== 200) throw new Error(`bookings: ${reply.status}`);
      return BookingsResponse.parse(reply.body).bookings;
    },
    async list(user, query = "") {
      const reply = await call(user, "GET", `/v1/trips${query}`);
      if (reply.status !== 200) throw new Error(`list: ${reply.status}`);
      return TripListResponse.parse(reply.body);
    },
    async addMember(tripId, user, role) {
      await owner`INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
                  VALUES (${tripId}, ${user.id}, ${role}::app.trip_role, 'Member')`;
    },
    async close() {
      await owner.end();
      if (options.db === undefined) await db.$client.end({ timeout: 5 });
    },
  };
  return h;
}

/** Statements that read or write data, without transaction control. */
export function dataQueries(queries: readonly string[]): string[] {
  return queries.filter((q) => !/^\s*(begin|commit|rollback|savepoint|release)/i.test(q));
}

/** Counts of the rows a trip owns, for "nothing changed" assertions. */
export async function tripState(owner: postgres.Sql, tripId: string) {
  const [row] = await owner<Record<string, unknown>[]>`
    SELECT (SELECT version FROM app.trip WHERE id = ${tripId}) AS version,
           (SELECT deleted_at FROM app.trip WHERE id = ${tripId}) AS deleted_at,
           (SELECT count(*)::int FROM app.trip_city WHERE trip_id = ${tripId}) AS cities,
           (SELECT count(*)::int FROM app.trip_city WHERE trip_id = ${tripId} AND deleted_at IS NULL) AS live_cities,
           (SELECT count(*)::int FROM app.trip_day WHERE trip_id = ${tripId}) AS days,
           (SELECT count(*)::int FROM app.stop WHERE trip_id = ${tripId}) AS stops,
           (SELECT count(*)::int FROM app.stop WHERE trip_id = ${tripId} AND deleted_at IS NULL) AS live_stops,
           (SELECT coalesce(sum(version), 0)::int FROM app.stop WHERE trip_id = ${tripId}) AS stop_versions,
           (SELECT count(*)::int FROM app.leg WHERE trip_id = ${tripId}) AS legs,
           (SELECT count(*)::int FROM app.cost_item WHERE trip_id = ${tripId}) AS costs,
           (SELECT count(*)::int FROM app.cost_item WHERE trip_id = ${tripId} AND deleted_at IS NULL) AS live_costs,
           (SELECT count(*)::int FROM app.estimate_snapshot WHERE trip_id = ${tripId}) AS snapshots,
           (SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM app.trip t WHERE id = ${tripId}) AS trip_row,
           (SELECT md5(coalesce(string_agg(c::text, ',' ORDER BY c::text), '')) FROM app.trip_city c WHERE trip_id = ${tripId}) AS city_rows,
           (SELECT md5(coalesce(string_agg(s::text, ',' ORDER BY s::text), '')) FROM app.stop s WHERE trip_id = ${tripId}) AS stop_rows,
           (SELECT md5(coalesce(string_agg(l::text, ',' ORDER BY l::text), '')) FROM app.leg l WHERE trip_id = ${tripId}) AS leg_rows,
           (SELECT md5(coalesce(string_agg(ci::text, ',' ORDER BY ci::text), '')) FROM app.cost_item ci WHERE trip_id = ${tripId}) AS cost_rows,
           (SELECT md5(coalesce(string_agg(d::text, ',' ORDER BY d::text), '')) FROM app.trip_day d WHERE trip_id = ${tripId}) AS day_rows,
           (SELECT md5(coalesce(string_agg(b::text, ',' ORDER BY b::text), '')) FROM app.booking b WHERE trip_id = ${tripId}) AS booking_rows,
           (SELECT md5(coalesce(string_agg(o::text, ',' ORDER BY o::text), '')) FROM app.document o WHERE trip_id = ${tripId}) AS file_rows,
           (SELECT md5(coalesce(string_agg(e::text, ',' ORDER BY e::text), '')) FROM app.estimate_snapshot e WHERE trip_id = ${tripId}) AS snapshot_rows,
           (SELECT md5(coalesce(string_agg(u::text, ',' ORDER BY u::text), '')) FROM app.budget u WHERE trip_id = ${tripId}) AS budget_rows`;
  return row as Record<string, unknown>;
}

/** How many idempotency rows a user holds. */
export async function keyCount(owner: postgres.Sql, userId: string): Promise<number> {
  const [row] = await owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM app.idempotency_key WHERE user_id = ${userId}`;
  return row?.n ?? 0;
}

/** Two cities over 2027-02-17..27: Tokyo to the 21st, Kyoto from the 21st (a shared travel day). */
type City = { id: string; name: string; tz: string; startDate: string; endDate: string };

export function tokyoKyoto(): { startDate: string; endDate: string; cities: [City, City] } {
  return {
    startDate: "2027-02-17",
    endDate: "2027-02-27",
    cities: [
      {
        id: newId(),
        name: "Tokyo",
        tz: "Asia/Tokyo",
        startDate: "2027-02-17",
        endDate: "2027-02-21",
      },
      {
        id: newId(),
        name: "Kyoto",
        tz: "Asia/Tokyo",
        startDate: "2027-02-21",
        endDate: "2027-02-27",
      },
    ],
  };
}

/** A `stop.add` change with sensible defaults. */
export function stopAdd(fields: Record<string, unknown> = {}) {
  return {
    type: "stop.add",
    id: newId(),
    date: "2027-02-18",
    afterStopId: null,
    title: "Stop",
    kind: "sight",
    ...fields,
  };
}

/**
 * Sends one batch that must be refused with `status`, and checks that it wrote nothing: every row
 * of `trips` (the batch's trip when not given), removed rows included, and the number of the
 * user's idempotency keys are as before.
 */
export async function expectRefused(
  h: Harness,
  user: TestUser,
  tripId: string,
  changes: unknown[],
  status: number,
  trips: string[] = [tripId],
): Promise<void> {
  const state = async () => ({
    trips: await Promise.all(trips.map((id) => tripState(h.owner, id))),
    keys: await keyCount(h.owner, user.id),
  });
  const before = await state();
  const reply = await h.change(user, tripId, changes);
  const what = JSON.stringify({ changes, reply: reply.body }).slice(0, 2000);
  const codes: Record<number, string> = {
    400: "invalid_request",
    403: "forbidden",
    404: "not_found",
    409: "conflict",
  };
  expect([reply.status, reply.body.code], what).toEqual([status, codes[status]]);
  expect(await state(), what).toEqual(before);
}

/** One end of a booking's part, as a request sends it. */
export type EndFields = {
  date: string;
  tz: string;
  time?: string | null;
  name?: string | null;
  airport?: string | null;
  terminal?: string | null;
  address?: string | null;
};
export type PartFields = { number?: string | null; start: EndFields; end?: EndFields | null };

export const BOOKING_TYPES = [
  "flight",
  "hotel",
  "train",
  "restaurant",
  "activity",
  "other",
] as const;
export type BookingTypeName = (typeof BOOKING_TYPES)[number];

/** The parts of the smallest valid booking of a type: nothing that its rules do not need. */
export function smallestParts(type: BookingTypeName): PartFields[] {
  const tz = "Asia/Tokyo";
  switch (type) {
    case "flight":
      return [
        {
          start: { date: "2027-02-17", time: "08:00", tz: "Asia/Manila", airport: "MNL" },
          end: { date: "2027-02-17", time: "13:20", tz, airport: "HND" },
        },
      ];
    case "train":
      return [
        {
          start: { date: "2027-02-21", time: "10:00", tz, name: "Tokyo" },
          end: { date: "2027-02-21", time: "12:15", tz, name: "Kyoto" },
        },
      ];
    case "hotel":
      return [{ start: { date: "2027-02-17", tz }, end: { date: "2027-02-18", tz } }];
    case "restaurant":
      return [{ start: { date: "2027-02-18", time: "19:00", tz } }];
    default:
      return [{ start: { date: "2027-02-18", tz } }];
  }
}

/** A `booking.add` change: the smallest valid booking of `bookingType` plus `fields`. */
export function bookingAdd(
  bookingType: BookingTypeName = "flight",
  fields: Record<string, unknown> = {},
) {
  return {
    type: "booking.add",
    id: newId(),
    bookingType,
    title: "Booking",
    parts: smallestParts(bookingType),
    ...fields,
  };
}

/** The smallest bytes the API takes as a PDF. */
export const PDF = new TextEncoder().encode("%PDF-1.7 ");

/** A row of `app.document` as a fixture: a file of the booking unless `fields` says otherwise. */
export async function seedFile(
  h: Harness,
  tripId: string,
  bookingId: string | null,
  fields: Record<string, unknown> = {},
): Promise<{ id: string; key: string }> {
  const id = newId();
  const row = {
    id,
    trip_id: tripId,
    booking_id: bookingId,
    kind: "other",
    title: "seeded.pdf",
    r2_key: `booking-files/${tripId}/${newId()}`,
    mime: "application/pdf",
    size_bytes: PDF.byteLength,
    sha256: "0".repeat(64),
    source: "upload",
    ...fields,
  };
  await h.owner`INSERT INTO app.document ${h.owner(row)}`;
  return { id, key: row.r2_key };
}
