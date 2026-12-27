-- Custom migration (drizzle-kit generate --custom): the publication PowerSync replicates from.
-- It lists exactly the synced tables in packages/db/sync/inventory.ts, never FOR ALL TABLES, with
-- every row and column of each (no row filters, no column lists): the sync rules choose rows and
-- columns. A table added to the sync rules needs a new migration that adds it here.
-- db:reset drops the schemas but not the publication, so it is dropped and created again here.
DROP PUBLICATION IF EXISTS "powersync";--> statement-breakpoint
CREATE PUBLICATION "powersync" FOR TABLE
  "app"."trip",
  "app"."trip_member",
  "app"."trip_city",
  "app"."trip_day",
  "app"."stop",
  "app"."leg",
  "app"."stop_attendance",
  "app"."suggestion",
  "app"."comment",
  "app"."activity",
  "app"."booking",
  "app"."booking_traveler",
  "app"."flight_segment",
  "app"."cost_item",
  "app"."cost_share",
  "app"."budget",
  "app"."trip_summary",
  "app"."checklist_item",
  "app"."document",
  "app"."user_settings",
  "app"."preference",
  "app"."visit_count",
  "app"."notification"
  WITH (publish = 'insert, update, delete, truncate');
