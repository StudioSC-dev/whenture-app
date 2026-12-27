import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { seedWatchlist } from "../seed/watchlist.ts";
import { createDb } from "../src/client.ts";
import { connect } from "./helpers.ts";

const owner = connect("ownerUrl");
const scraper = connect("scraperUrl");
const db = createDb(inject("db").ownerUrl, { max: 2, role: "owner" });

beforeAll(async () => {
  await owner`DELETE FROM prices.watch_hotel_area`;
  await owner`DELETE FROM prices.watch_route`;
  await owner`DELETE FROM prices.destination`;
});

afterAll(async () => {
  await db.$client.end();
});

describe("watchlist seed", () => {
  it("inserts the Phase 0 watchlist, then nothing on a second run", async () => {
    expect(await seedWatchlist(db)).toEqual({ destinations: 5, routes: 5, hotelAreas: 8 });
    expect(await seedWatchlist(db)).toEqual({ destinations: 0, routes: 0, hotelAreas: 0 });
    const [counts] = await owner`
      SELECT (SELECT count(*)::int FROM prices.destination) AS destinations,
             (SELECT count(*)::int FROM prices.watch_route) AS routes,
             (SELECT count(*)::int FROM prices.watch_hotel_area) AS areas`;
    expect(counts).toEqual({ destinations: 5, routes: 5, areas: 8 });
  });

  it("has the destinations from the brief", async () => {
    const rows = await owner`
      SELECT name, country, airports, is_local, default_nights, hotel_budget_share
        FROM prices.destination ORDER BY name`;
    const table = rows.map((r) => [
      r.name,
      r.country,
      r.airports,
      r.is_local,
      r.default_nights,
      r.hotel_budget_share,
    ]);
    expect(table).toEqual([
      ["Coron", "PH", ["USU"], true, 4, 0.6],
      ["Hong Kong", "HK", ["HKG"], false, 5, 0.65],
      ["Melbourne", "AU", ["MEL"], false, 10, 0.65],
      ["Siargao", "PH", ["IAO"], true, 4, 0.6],
      ["Tokyo", "JP", ["HND", "NRT"], false, 10, 0.7],
    ]);
  });

  it("has the routes from the brief", async () => {
    const rows = await owner`
      SELECT d.name, r.origin, r.airports, r.cabins::text[] AS cabins, r.filters::text[] AS filters,
             r.every_days, r.nights, r.priority, r.active
        FROM prices.watch_route r JOIN prices.destination d ON d.id = r.destination_id
       ORDER BY d.name`;
    const table = rows.map((r) => [
      r.name,
      r.origin,
      r.airports,
      r.cabins,
      r.filters,
      r.every_days,
      r.nights,
      r.priority,
      r.active,
    ]);
    const econ = ["economy"];
    const econBiz = ["economy", "business"];
    const cheap = ["cheapest"];
    const both = ["cheapest", "preferred"];
    expect(table).toEqual([
      ["Coron", "MNL", ["USU"], econ, cheap, 2, 4, 6, true],
      ["Hong Kong", "MNL", ["HKG"], econ, both, 1, 5, 4, true],
      ["Melbourne", "MNL", ["MEL"], econBiz, both, 1, 10, 3, true],
      ["Siargao", "MNL", ["IAO"], econ, cheap, 2, 4, 6, true],
      ["Tokyo", "MNL", ["HND", "NRT"], econBiz, both, 1, 10, 3, true],
    ]);
  });

  it("has the hotel areas from the brief, all class 4", async () => {
    const rows = await owner`
      SELECT d.name, a.area, a.hotel_class, a.every_days
        FROM prices.watch_hotel_area a JOIN prices.destination d ON d.id = a.destination_id
       ORDER BY d.name, a.area`;
    expect(rows.map((r) => [r.name, r.area, r.hotel_class, r.every_days])).toEqual([
      ["Coron", "Town proper", 4, 14],
      ["Hong Kong", "Sheung Wan", 4, 7],
      ["Hong Kong", "Wan Chai", 4, 7],
      ["Melbourne", "CBD", 4, 7],
      ["Melbourne", "Fitzroy", 4, 7],
      ["Siargao", "General Luna", 4, 14],
      ["Tokyo", "Shibuya", 4, 7],
      ["Tokyo", "Shinjuku", 4, 7],
    ]);
  });

  it("is readable by the scraper", async () => {
    const [row] = await scraper`SELECT count(*)::int AS n FROM prices.watch_route WHERE active`;
    expect(row?.n).toBe(5);
  });
});
