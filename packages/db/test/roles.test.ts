import { beforeAll, describe, expect, it } from "vitest";
import { connect } from "./helpers.ts";

const owner = connect("ownerUrl");
const scraper = connect("scraperUrl");
const analytics = connect("analyticsUrl");

const ROUTE = "00000000-0000-7000-8000-00000000aaaa";
const denied = { code: "42501" };

beforeAll(async () => {
  await owner`DELETE FROM prices.flight_price_latest WHERE route_id = ${ROUTE}`;
  await owner`
    INSERT INTO prices.flight_price_latest
      (route_id, cabin, filter, depart_date, price_minor, currency, observed_at, min_seen_minor)
    VALUES (${ROUTE}, 'economy', 'cheapest', '2027-02-17', 2500000, 'PHP', now(), 2500000)`;
  await owner`
    INSERT INTO prices.flight_price_obs
      (observed_at, source, route_id, origin, dest, depart_date, cabin, filter, price_minor, currency)
    VALUES (now(), 'stub', ${ROUTE}, 'MNL', 'HND', '2027-02-17', 'economy', 'cheapest', 2500000, 'PHP')`;
});

describe("whenture_scraper", () => {
  it("cannot read the app schema", async () => {
    await expect(scraper`SELECT count(*) FROM app.trip`).rejects.toMatchObject(denied);
    await expect(scraper`SELECT count(*) FROM app.app_user`).rejects.toMatchObject(denied);
  });

  it("can insert observations but never delete or change them", async () => {
    await scraper`
      INSERT INTO prices.flight_price_obs
        (observed_at, source, route_id, origin, dest, depart_date, cabin, filter, price_minor, currency)
      VALUES (now(), 'stub', ${ROUTE}, 'MNL', 'HND', '2027-02-18', 'economy', 'cheapest', 2400000, 'PHP')`;
    await expect(
      scraper`DELETE FROM prices.flight_price_obs WHERE route_id = ${ROUTE}`,
    ).rejects.toMatchObject(denied);
    await expect(
      scraper`DELETE FROM prices.hotel_price_obs WHERE nights = 2`,
    ).rejects.toMatchObject(denied);
    await expect(
      scraper`UPDATE prices.flight_price_obs SET price_minor = 1 WHERE route_id = ${ROUTE}`,
    ).rejects.toMatchObject(denied);
  });

  it("can upsert the latest price", async () => {
    await scraper`
      INSERT INTO prices.flight_price_latest
        (route_id, cabin, filter, depart_date, price_minor, currency, observed_at, min_seen_minor)
      VALUES (${ROUTE}, 'economy', 'cheapest', '2027-02-17', 2300000, 'PHP', now(), 2300000)
      ON CONFLICT (route_id, cabin, filter, depart_date) DO UPDATE
        SET price_minor = excluded.price_minor, observed_at = excluded.observed_at,
            obs_count = prices.flight_price_latest.obs_count + 1,
            min_seen_minor = least(prices.flight_price_latest.min_seen_minor, excluded.price_minor)`;
    const [row] = await owner<{ price: string }[]>`
      SELECT price_minor::text AS price FROM prices.flight_price_latest WHERE route_id = ${ROUTE}`;
    expect(row?.price).toBe("2300000");
  });
});

describe("whenture_analytics", () => {
  it("cannot read the app schema", async () => {
    await expect(analytics`SELECT count(*) FROM app.trip`).rejects.toMatchObject(denied);
  });

  it("can update p25_minor on flight_price_latest", async () => {
    const rows = await analytics`
      UPDATE prices.flight_price_latest SET p25_minor = 2200000 WHERE route_id = ${ROUTE}`;
    expect(rows.count).toBe(1);
  });

  it("cannot change any other column, insert or delete there", async () => {
    await expect(
      analytics`UPDATE prices.flight_price_latest SET price_minor = 1 WHERE route_id = ${ROUTE}`,
    ).rejects.toMatchObject(denied);
    await expect(
      analytics`UPDATE prices.flight_price_latest SET p25_minor = 1, obs_count = 9 WHERE route_id = ${ROUTE}`,
    ).rejects.toMatchObject(denied);
    await expect(
      analytics`DELETE FROM prices.flight_price_latest WHERE route_id = ${ROUTE}`,
    ).rejects.toMatchObject(denied);
    await expect(
      analytics`
        INSERT INTO prices.flight_price_latest
          (route_id, cabin, filter, depart_date, price_minor, currency, observed_at, min_seen_minor)
        VALUES (${ROUTE}, 'business', 'cheapest', '2027-02-17', 1, 'PHP', now(), 1)`,
    ).rejects.toMatchObject(denied);
  });

  it("cannot write observations", async () => {
    await expect(
      analytics`DELETE FROM prices.flight_price_obs WHERE route_id = ${ROUTE}`,
    ).rejects.toMatchObject(denied);
  });
});
