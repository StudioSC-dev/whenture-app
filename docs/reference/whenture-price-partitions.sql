-- Whenture: partitioning for the price history tables (Postgres 18)
--
-- Drizzle doesn't model partitioned tables. After `drizzle-kit generate` writes the first
-- migration, edit it by hand: add PARTITION BY RANGE ("observed_at") to the end of the two
-- CREATE TABLE statements below. Both tables already include observed_at in their primary key,
-- which Postgres requires for partitioned tables. Indexes created on the parent apply to every
-- partition automatically.
--
--   CREATE TABLE "prices"."flight_price_obs" ( ... ) PARTITION BY RANGE ("observed_at");
--   CREATE TABLE "prices"."hotel_price_obs"  ( ... ) PARTITION BY RANGE ("observed_at");
--
-- Then a scheduled job (the scraper's scheduler, monthly) keeps three months of partitions ready
-- ahead of time. Example for one month:

CREATE TABLE IF NOT EXISTS prices.flight_price_obs_2026_12
  PARTITION OF prices.flight_price_obs FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
CREATE TABLE IF NOT EXISTS prices.hotel_price_obs_2026_12
  PARTITION OF prices.hotel_price_obs FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');

-- Archiving a past month (after exporting it to Parquet in file storage):
--   ALTER TABLE prices.flight_price_obs DETACH PARTITION prices.flight_price_obs_2026_01;
--   DROP TABLE prices.flight_price_obs_2026_01;
--
-- Query tip: always bound observed_at with constants (e.g. the last 365 days) when reading
-- history, so Postgres can skip partitions that can't match.
