import type { Db } from "@whenture/db";
import {
  flightItineraryObs,
  flightPriceLatest,
  flightPriceObs,
  hotelPriceObs,
} from "@whenture/db/schema";
import { sql } from "drizzle-orm";
import type {
  FlightItineraryObservation,
  FlightObservation,
  HotelObservation,
  SourceId,
} from "../sources/types.ts";

/** A Drizzle transaction on the scraper's pool. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const CHUNK = 500;

function chunks<T>(rows: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
}

export type RunContext = { runId: string; observedAt: Date; source: SourceId };

type LatestRow = typeof flightPriceLatest.$inferInsert;

/**
 * Pure: one row per (cabin, filter, depart date) for `flight_price_latest`, the cheapest when a
 * batch holds several (an upsert can't touch the same row twice in one statement).
 */
export function latestRows(
  routeId: string,
  observedAt: Date,
  obs: readonly FlightObservation[],
): LatestRow[] {
  const byKey = new Map<string, LatestRow>();
  for (const o of obs) {
    const key = `${o.cabin}|${o.filter}|${o.departDate}`;
    const prev = byKey.get(key);
    if (prev !== undefined && prev.priceMinor <= o.priceMinor) continue;
    byKey.set(key, {
      routeId,
      cabin: o.cabin,
      filter: o.filter,
      departDate: o.departDate,
      nights: o.nights,
      priceMinor: o.priceMinor,
      currency: o.currency,
      observedAt,
      obsCount: 1,
      minSeenMinor: o.priceMinor,
    });
  }
  return [...byKey.values()];
}

/**
 * Batched inserts into `flight_price_obs`, then the `flight_price_latest` upsert: the newest price
 * wins, the count goes up by one and the minimum seen is kept. Run inside the job's transaction.
 */
export async function writeFlightObservations(
  tx: Tx,
  ctx: RunContext & { routeId: string },
  obs: readonly FlightObservation[],
): Promise<number> {
  if (obs.length === 0) return 0;
  for (const part of chunks(obs)) {
    await tx.insert(flightPriceObs).values(
      part.map((o) => ({
        observedAt: ctx.observedAt,
        source: ctx.source,
        routeId: ctx.routeId,
        origin: o.origin,
        dest: o.dest,
        departDate: o.departDate,
        returnDate: o.returnDate,
        nights: o.nights,
        cabin: o.cabin,
        filter: o.filter,
        carriers: o.carriers,
        stops: o.stops,
        priceMinor: o.priceMinor,
        currency: o.currency,
        runId: ctx.runId,
      })),
    );
  }
  for (const part of chunks(latestRows(ctx.routeId, ctx.observedAt, obs))) {
    await tx
      .insert(flightPriceLatest)
      .values(part)
      .onConflictDoUpdate({
        target: [
          flightPriceLatest.routeId,
          flightPriceLatest.cabin,
          flightPriceLatest.filter,
          flightPriceLatest.departDate,
        ],
        set: {
          nights: sql`excluded.nights`,
          priceMinor: sql`excluded.price_minor`,
          currency: sql`excluded.currency`,
          observedAt: sql`excluded.observed_at`,
          obsCount: sql`${flightPriceLatest.obsCount} + 1`,
          minSeenMinor: sql`least(${flightPriceLatest.minSeenMinor}, excluded.min_seen_minor)`,
        },
        setWhere: sql`excluded.observed_at >= ${flightPriceLatest.observedAt}`,
      });
  }
  return obs.length;
}

export async function writeItineraryObservations(
  tx: Tx,
  ctx: RunContext & { routeId: string | null },
  obs: readonly FlightItineraryObservation[],
): Promise<number> {
  for (const part of chunks(obs)) {
    await tx.insert(flightItineraryObs).values(
      part.map((o) => ({
        observedAt: ctx.observedAt,
        routeId: ctx.routeId,
        departDate: o.departDate,
        returnDate: o.returnDate,
        cabin: o.cabin,
        carriers: o.carriers,
        flightNumbers: o.flightNumbers,
        priceMinor: o.priceMinor,
        currency: o.currency,
        typicalLowMinor: o.typicalLowMinor,
        typicalHighMinor: o.typicalHighMinor,
        details: o.details,
        runId: ctx.runId,
      })),
    );
  }
  return obs.length;
}

export async function writeHotelObservations(
  tx: Tx,
  ctx: RunContext & { areaId: string },
  obs: readonly HotelObservation[],
): Promise<number> {
  for (const part of chunks(obs)) {
    await tx.insert(hotelPriceObs).values(
      part.map((o) => ({
        observedAt: ctx.observedAt,
        source: ctx.source,
        areaId: ctx.areaId,
        providerPropertyId: o.providerPropertyId,
        stars: o.stars,
        checkIn: o.checkIn,
        nights: o.nights,
        totalMinor: o.totalMinor,
        currency: o.currency,
        taxesIncluded: o.taxesIncluded,
        freeCancellation: o.freeCancellation,
        runId: ctx.runId,
      })),
    );
  }
  return obs.length;
}
