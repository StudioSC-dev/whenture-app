import { and, eq, sql } from "drizzle-orm";
import { ownerDatabaseUrl } from "../scripts/env.ts";
import type { Db } from "../src/client.ts";
import { createDb } from "../src/client.ts";
import { destination, watchHotelArea, watchRoute } from "../src/schema.ts";

type Cabin = "economy" | "premium_economy" | "business" | "first";
type FareFilter = "cheapest" | "preferred";

type DestinationSeed = {
  name: string;
  country: string; // ISO 3166-1 alpha-2
  airports: string[];
  isLocal: boolean;
  defaultNights: number;
  hotelBudgetShare: number;
  route: {
    cabins: Cabin[];
    filters: FareFilter[];
    everyDays: number;
    nights: number;
    priority: number;
  };
  hotelAreas: { areas: string[]; everyDays: number };
};

export const ORIGIN = "MNL";
export const HOTEL_CLASS = 4;

/** The Phase 0 watchlist, read by the scheduler (apps/scraper/src/jobs/scheduler.ts). Hotel shares are starting guesses. */
export const WATCHLIST: readonly DestinationSeed[] = [
  {
    name: "Tokyo",
    country: "JP",
    airports: ["HND", "NRT"],
    isLocal: false,
    defaultNights: 10,
    hotelBudgetShare: 0.7,
    route: {
      cabins: ["economy", "business"],
      filters: ["cheapest", "preferred"],
      everyDays: 1,
      nights: 10,
      priority: 3,
    },
    hotelAreas: { areas: ["Shibuya", "Shinjuku"], everyDays: 7 },
  },
  {
    name: "Hong Kong",
    country: "HK",
    airports: ["HKG"],
    isLocal: false,
    defaultNights: 5,
    hotelBudgetShare: 0.65,
    route: {
      cabins: ["economy"],
      filters: ["cheapest", "preferred"],
      everyDays: 1,
      nights: 5,
      priority: 4,
    },
    hotelAreas: { areas: ["Sheung Wan", "Wan Chai"], everyDays: 7 },
  },
  {
    name: "Melbourne",
    country: "AU",
    airports: ["MEL"],
    isLocal: false,
    defaultNights: 10,
    hotelBudgetShare: 0.65,
    route: {
      cabins: ["economy", "business"],
      filters: ["cheapest", "preferred"],
      everyDays: 1,
      nights: 10,
      priority: 3,
    },
    hotelAreas: { areas: ["CBD", "Fitzroy"], everyDays: 7 },
  },
  {
    name: "Coron",
    country: "PH",
    airports: ["USU"],
    isLocal: true,
    defaultNights: 4,
    hotelBudgetShare: 0.6,
    route: { cabins: ["economy"], filters: ["cheapest"], everyDays: 2, nights: 4, priority: 6 },
    hotelAreas: { areas: ["Town proper"], everyDays: 14 },
  },
  {
    name: "Siargao",
    country: "PH",
    airports: ["IAO"],
    isLocal: true,
    defaultNights: 4,
    hotelBudgetShare: 0.6,
    route: { cabins: ["economy"], filters: ["cheapest"], everyDays: 2, nights: 4, priority: 6 },
    hotelAreas: { areas: ["General Luna"], everyDays: 14 },
  },
];

export type SeedResult = { destinations: number; routes: number; hotelAreas: number };

/**
 * Inserts the watchlist rows that are missing, keyed by destination name, (origin, destination)
 * and (destination, area). Existing rows are left alone, so tuned values survive a re-run.
 * Returns how many rows were inserted.
 */
export async function seedWatchlist(db: Db): Promise<SeedResult> {
  return db.transaction(async (tx) => {
    // Two seeds at once would otherwise both see a row missing.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('whenture.seed.watchlist'))`);
    const result: SeedResult = { destinations: 0, routes: 0, hotelAreas: 0 };

    for (const d of WATCHLIST) {
      let [dest] = await tx
        .select({ id: destination.id })
        .from(destination)
        .where(eq(destination.name, d.name));
      if (!dest) {
        [dest] = await tx
          .insert(destination)
          .values({
            name: d.name,
            country: d.country,
            airports: d.airports,
            isLocal: d.isLocal,
            defaultNights: d.defaultNights,
            hotelBudgetShare: d.hotelBudgetShare,
          })
          .returning({ id: destination.id });
        result.destinations++;
      }
      if (!dest) throw new Error(`could not create destination ${d.name}`);
      const destinationId = dest.id;

      const [route] = await tx
        .select({ id: watchRoute.id })
        .from(watchRoute)
        .where(and(eq(watchRoute.origin, ORIGIN), eq(watchRoute.destinationId, destinationId)));
      if (!route) {
        await tx.insert(watchRoute).values({
          origin: ORIGIN,
          destinationId,
          airports: d.airports,
          cabins: d.route.cabins,
          filters: d.route.filters,
          nights: d.route.nights,
          everyDays: d.route.everyDays,
          priority: d.route.priority,
        });
        result.routes++;
      }

      for (const area of d.hotelAreas.areas) {
        const [existing] = await tx
          .select({ id: watchHotelArea.id })
          .from(watchHotelArea)
          .where(
            and(eq(watchHotelArea.destinationId, destinationId), eq(watchHotelArea.area, area)),
          );
        if (!existing) {
          await tx.insert(watchHotelArea).values({
            destinationId,
            area,
            hotelClass: HOTEL_CLASS,
            everyDays: d.hotelAreas.everyDays,
          });
          result.hotelAreas++;
        }
      }
    }
    return result;
  });
}

if (import.meta.main) {
  const db = createDb(ownerDatabaseUrl(), { max: 1, role: "owner" });
  try {
    const r = await seedWatchlist(db);
    console.log(
      `watchlist: inserted ${r.destinations} destinations, ${r.routes} routes, ${r.hotelAreas} hotel areas`,
    );
  } finally {
    await db.$client.end();
  }
}
