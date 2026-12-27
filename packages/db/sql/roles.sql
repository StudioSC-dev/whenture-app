-- Whenture database roles (Postgres 18). Run once per environment, after the first migration,
-- as the database owner (`pnpm db:roles`, after `pnpm db:migrate`).
--
-- Group roles below are NOLOGIN and hold the privileges. Each process logs in with its own user
-- that is a member of one group, so a leaked scraper password can't touch app data.
-- Create login users per environment, with passwords from your secret store, for example:
--   CREATE ROLE scraper_homelab LOGIN PASSWORD '...' IN ROLE whenture_scraper;
--   CREATE ROLE analytics_homelab LOGIN PASSWORD '...' IN ROLE whenture_analytics;
--   CREATE ROLE notebook_dev LOGIN PASSWORD '...' IN ROLE whenture_notebook;
--   CREATE ROLE api_prod LOGIN PASSWORD '...' IN ROLE whenture_api;
--   CREATE ROLE backup_prod LOGIN PASSWORD '...' IN ROLE whenture_backup;
-- PowerSync replicates through its own login, which also needs the REPLICATION attribute (a role
-- attribute, so it is set on the login, not inherited from the group). Its password comes from
-- your secret store and never enters the repo. The same command is in README.md:
--   CREATE ROLE powersync_replication LOGIN REPLICATION PASSWORD '<password from your secret store>' IN ROLE whenture_powersync;
-- Migrations run as the owner, never as one of these.

DO $$ BEGIN
  CREATE ROLE whenture_api NOLOGIN;       EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE whenture_scraper NOLOGIN;   EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE whenture_analytics NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE whenture_notebook NOLOGIN;  EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE whenture_powersync NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE whenture_backup NOLOGIN;    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- API and worker: read and write the app; read prices
GRANT USAGE ON SCHEMA app, prices TO whenture_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO whenture_api;
GRANT SELECT ON ALL TABLES IN SCHEMA prices TO whenture_api;
GRANT INSERT, UPDATE ON prices.watch_route, prices.watch_hotel_area, prices.scrape_job TO whenture_api; -- exact-date watches for planned trips
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO whenture_api;
ALTER DEFAULT PRIVILEGES IN SCHEMA prices GRANT SELECT ON TABLES TO whenture_api;

-- Scraper: read the watchlist, claim jobs, write observations and run logs. Nothing in app
GRANT USAGE ON SCHEMA prices TO whenture_scraper;
GRANT SELECT ON prices.destination, prices.watch_route, prices.watch_hotel_area TO whenture_scraper;
GRANT SELECT, INSERT, UPDATE ON prices.scrape_job, prices.scrape_run, prices.source_state TO whenture_scraper;
GRANT INSERT ON prices.flight_price_obs, prices.hotel_price_obs, prices.flight_itinerary_obs TO whenture_scraper;
GRANT SELECT, INSERT, UPDATE ON prices.flight_price_latest TO whenture_scraper;
-- The scheduler keeps monthly partitions ready (function from sql/partitions.sql, applied by db:migrate)
GRANT EXECUTE ON FUNCTION prices.ensure_partitions(int) TO whenture_scraper;

-- Analytics: read all price data, write stats and scores. Nothing in app
GRANT USAGE ON SCHEMA prices TO whenture_analytics;
GRANT SELECT ON ALL TABLES IN SCHEMA prices TO whenture_analytics;
GRANT INSERT, UPDATE, DELETE ON prices.route_month_stats, prices.window_score, prices.scores_version TO whenture_analytics;
GRANT UPDATE (p25_minor) ON prices.flight_price_latest TO whenture_analytics;
ALTER DEFAULT PRIVILEGES IN SCHEMA prices GRANT SELECT ON TABLES TO whenture_analytics;
-- Staging tables for COPY-then-swap live in the session (CREATE TEMP TABLE), which needs TEMP
DO $$ BEGIN EXECUTE format('GRANT TEMP ON DATABASE %I TO whenture_analytics', current_database()); END $$;

-- Notebooks: read-only price data for exploration
GRANT USAGE ON SCHEMA prices TO whenture_notebook;
GRANT SELECT ON ALL TABLES IN SCHEMA prices TO whenture_notebook;
ALTER DEFAULT PRIVILEGES IN SCHEMA prices GRANT SELECT ON TABLES TO whenture_notebook;

-- PowerSync: read exactly the synced app tables (packages/db/sync/inventory.ts), which are also the
-- tables in the `powersync` publication (migration 0002). No default privileges: a new table is
-- synced only after it is added to the inventory, the publication and this list.
GRANT USAGE ON SCHEMA app TO whenture_powersync;
GRANT SELECT ON
  app.trip,
  app.trip_member,
  app.trip_city,
  app.trip_day,
  app.stop,
  app.leg,
  app.stop_attendance,
  app.suggestion,
  app.comment,
  app.activity,
  app.booking,
  app.booking_traveler,
  app.flight_segment,
  app.cost_item,
  app.cost_share,
  app.budget,
  app.trip_summary,
  app.checklist_item,
  app.document,
  app.user_settings,
  app.preference,
  app.visit_count,
  app.notification
  TO whenture_powersync;

-- Backup: read every table in the schemas the dump covers, and nothing else. The dump takes the
-- app and prices schemas plus drizzle, which holds the migration journal that a restore needs so
-- the matching release's migrations apply only what is missing. No write privilege anywhere, no
-- access to any other schema, and no EXECUTE on prices.ensure_partitions (a SECURITY DEFINER
-- function that is revoked from PUBLIC in sql/partitions.sql). Sequences need SELECT for the
-- dump to read their current values.
GRANT USAGE ON SCHEMA app, prices TO whenture_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA app, prices TO whenture_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA app, prices TO whenture_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA app, prices GRANT SELECT ON TABLES TO whenture_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA app, prices GRANT SELECT ON SEQUENCES TO whenture_backup;

-- The drizzle schema exists only after drizzle's migrator has run (it creates the journal table).
-- Test setups that apply the raw migration SQL never create it, so these grants run only when the
-- schema is there.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA drizzle TO whenture_backup';
    EXECUTE 'GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO whenture_backup';
    EXECUTE 'GRANT SELECT ON ALL SEQUENCES IN SCHEMA drizzle TO whenture_backup';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA drizzle GRANT SELECT ON TABLES TO whenture_backup';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA drizzle GRANT SELECT ON SEQUENCES TO whenture_backup';
  END IF;
END $$;
