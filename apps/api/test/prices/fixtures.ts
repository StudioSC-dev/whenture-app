import { createDb, type Db } from "@whenture/db";
import { FakeIdentity } from "@whenture/ports/fakes";
import type postgres from "postgres";
import { inject } from "vitest";
import { buildApp, insertUser, ownerSql } from "../helpers.ts";

/*
 * Fixtures for the prices scenarios. Every figure is made up. Each file opens its own owner
 * connection and API pool, seeds what a scenario needs and removes it again.
 */

export const ISSUER = "https://issuer.prices.test";
export const TOKEN = "tok-prices-3b8e1d";
export const bearer = { Authorization: `Bearer ${TOKEN}` };
export const CACHE_CONTROL = "private, max-age=300";
export const WEAK_ETAG = /^W\/"[^"]+"$/;

export type Sql = postgres.Sql;

export interface PricesFixture {
  owner: Sql;
  db: Db;
  /** The app with FakeIdentity and a fixed clock. */
  app(options?: { now?: Date; db?: Db }): ReturnType<typeof buildApp>;
  /** Removes every destination, route and quote this fixture seeded. */
  cleanup(): Promise<void>;
  close(): Promise<void>;
  destination(input: { name: string; isLocal?: boolean; country?: string }): Promise<string>;
  score(input: {
    destinationId: string;
    month: string;
    score?: "good" | "ok" | "avoid";
    historyDays?: number;
    reasons?: unknown;
    reasonsVersion?: number;
  }): Promise<void>;
  route(input: {
    destinationId: string;
    id?: string;
    origin?: string;
    cabins?: string[];
    filters?: string[];
    priority?: number;
    active?: boolean;
  }): Promise<string>;
  quote(input: {
    routeId: string;
    date: string;
    filter: "preferred" | "cheapest";
    priceMinor: bigint | number;
    cabin?: string;
    currency?: string;
    nights?: number | null;
    observedAt?: string;
  }): Promise<void>;
}

export const DEFAULT_NOW = new Date("2026-11-17T04:00:00Z");

export async function pricesFixture(): Promise<PricesFixture> {
  const owner = ownerSql(inject("db").ownerUrl);
  const db = createDb(inject("db").apiUrl, { role: "api", max: 2 });
  const identity = new FakeIdentity([
    [TOKEN, { issuer: ISSUER, subject: "sub-prices", email: null }],
  ]);
  const userId = await insertUser(owner, { issuer: ISSUER, subject: "sub-prices" });
  const destinations: string[] = [];
  const routes: string[] = [];

  return {
    owner,
    db,
    app: (options = {}) => {
      const now = options.now ?? DEFAULT_NOW;
      return buildApp({ db: options.db ?? db, identity, now: () => now });
    },
    cleanup: async () => {
      await owner`DELETE FROM prices.flight_price_latest WHERE route_id = ANY(${routes}::uuid[])`;
      await owner`DELETE FROM prices.watch_route WHERE id = ANY(${routes}::uuid[])`;
      await owner`DELETE FROM prices.destination WHERE id = ANY(${destinations}::uuid[])`;
      destinations.length = 0;
      routes.length = 0;
    },
    close: async () => {
      await owner`DELETE FROM app.app_user WHERE id = ${userId}`;
      await owner.end();
      await db.$client.end();
    },
    destination: async ({ name, isLocal = false, country = "Testland" }) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO prices.destination (name, country, airports, is_local, default_nights)
        VALUES (${name}, ${country}, ARRAY['TST'], ${isLocal}, 7)
        RETURNING id`;
      if (!row) throw new Error("no destination inserted");
      destinations.push(row.id);
      return row.id;
    },
    score: async (input) => {
      const reasons = input.reasons ?? [
        { text: "Flights are near the usual price", kind: "price" },
      ];
      await owner`
        INSERT INTO prices.window_score
          (destination_id, month, score, reasons, reasons_version, history_days)
        VALUES (${input.destinationId}, ${`${input.month}-01`}::date, ${input.score ?? "good"},
                ${owner.json(reasons as postgres.JSONValue)}, ${input.reasonsVersion ?? 1},
                ${input.historyDays ?? 90})`;
    },
    route: async (input) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO prices.watch_route
          (id, origin, destination_id, airports, cabins, filters, nights, priority, active)
        VALUES (COALESCE(${input.id ?? null}::uuid, uuidv7()),${input.origin ?? "MNL"}, ${input.destinationId},
                ARRAY['TST'], ${input.cabins ?? ["economy"]}::prices.cabin[],
                ${input.filters ?? ["cheapest", "preferred"]}::prices.fare_filter[], 7,
                ${input.priority ?? 5}, ${input.active ?? true})
        RETURNING id`;
      if (!row) throw new Error("no route inserted");
      routes.push(row.id);
      return row.id;
    },
    quote: async (input) => {
      const price = String(input.priceMinor);
      await owner`
        INSERT INTO prices.flight_price_latest
          (route_id, cabin, filter, depart_date, nights, price_minor, currency, observed_at,
           min_seen_minor)
        VALUES (${input.routeId}, ${input.cabin ?? "economy"}::prices.cabin, ${input.filter},
                ${input.date}::date, ${input.nights === undefined ? 7 : input.nights},
                ${price}::bigint, ${input.currency ?? "PHP"},
                ${input.observedAt ?? "2026-11-16T22:15:30.250Z"}::timestamptz, ${price}::bigint)`;
    },
  };
}

/** GET with the test token; returns the response and its parsed JSON body (null when empty). */
export async function getJson(
  app: ReturnType<typeof buildApp>["app"],
  path: string,
  headers: Record<string, string> = {},
): Promise<{ res: Response; text: string; body: unknown }> {
  const res = await app.request(path, { headers: { ...bearer, ...headers } });
  const text = await res.text();
  return { res, text, body: text === "" ? null : JSON.parse(text) };
}
