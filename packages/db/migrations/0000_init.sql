-- Hand-edited after drizzle-kit generate: flight_price_obs and hotel_price_obs end with
-- PARTITION BY RANGE ("observed_at") (docs/reference/whenture-price-partitions.sql).
-- Partitions are created by prices.ensure_partitions() in sql/partitions.sql.
CREATE SCHEMA "app";
--> statement-breakpoint
CREATE SCHEMA "prices";
--> statement-breakpoint
CREATE TYPE "app"."appearance" AS ENUM('auto', 'light', 'dark');--> statement-breakpoint
CREATE TYPE "app"."booking_status" AS ENUM('pending_confirm', 'confirmed', 'cancelled');--> statement-breakpoint
CREATE TYPE "app"."booking_type" AS ENUM('flight', 'hotel', 'train', 'activity', 'car', 'other');--> statement-breakpoint
CREATE TYPE "prices"."cabin" AS ENUM('economy', 'premium_economy', 'business', 'first');--> statement-breakpoint
CREATE TYPE "app"."comment_target" AS ENUM('trip', 'day', 'stop', 'suggestion', 'booking', 'document');--> statement-breakpoint
CREATE TYPE "app"."cost_basis" AS ENUM('per_person', 'per_group', 'per_room', 'per_vehicle');--> statement-breakpoint
CREATE TYPE "app"."cost_category" AS ENUM('flights', 'hotels', 'food', 'transport', 'activities', 'wellness', 'shopping', 'fees', 'other');--> statement-breakpoint
CREATE TYPE "app"."cost_phase" AS ENUM('pre_trip', 'in_trip');--> statement-breakpoint
CREATE TYPE "app"."cost_source" AS ENUM('booking', 't_and_t', 'manual', 'upload');--> statement-breakpoint
CREATE TYPE "app"."cost_status" AS ENUM('booked_unpaid', 'paid', 'refunded', 'cancelled');--> statement-breakpoint
CREATE TYPE "app"."document_kind" AS ENUM('passport', 'visa', 'ticket', 'boarding_pass', 'hotel', 'insurance', 'receipt', 'itinerary', 'other');--> statement-breakpoint
CREATE TYPE "prices"."fare_filter" AS ENUM('cheapest', 'preferred');--> statement-breakpoint
CREATE TYPE "app"."food_style" AS ENUM('lean', 'usual', 'generous');--> statement-breakpoint
CREATE TYPE "app"."ingest_source" AS ENUM('email', 'upload', 'share', 'scan', 'manual');--> statement-breakpoint
CREATE TYPE "prices"."job_kind" AS ENUM('month_calendar', 'exact_dates', 'hotel_search');--> statement-breakpoint
CREATE TYPE "prices"."job_status" AS ENUM('queued', 'running', 'done', 'failed', 'paused');--> statement-breakpoint
CREATE TYPE "app"."pace" AS ENUM('easy', 'usual', 'packed');--> statement-breakpoint
CREATE TYPE "app"."parse_status" AS ENUM('received', 'parsing', 'parsed', 'needs_review', 'failed', 'ignored');--> statement-breakpoint
CREATE TYPE "app"."place_kind" AS ENUM('airport', 'station', 'hotel', 'restaurant', 'cafe', 'bar', 'park', 'trail', 'bathhouse', 'shop', 'sight', 'area', 'other');--> statement-breakpoint
CREATE TYPE "app"."pref_source" AS ENUM('stated', 'inferred');--> statement-breakpoint
CREATE TYPE "prices"."run_outcome" AS ENUM('ok', 'parse_error', 'blocked', 'timeout', 'error');--> statement-breakpoint
CREATE TYPE "prices"."score" AS ENUM('good', 'ok', 'avoid');--> statement-breakpoint
CREATE TYPE "app"."sensitivity" AS ENUM('normal', 'sensitive');--> statement-breakpoint
CREATE TYPE "app"."snapshot_reason" AS ENUM('budget_set', 'booking_confirmed', 'trip_start', 'trip_end', 'manual');--> statement-breakpoint
CREATE TYPE "app"."stop_kind" AS ENUM('flight', 'stay', 'food', 'coffee', 'activity', 'run', 'hike', 'wellness', 'shopping', 'transit', 'sight', 'other');--> statement-breakpoint
CREATE TYPE "app"."suggestion_status" AS ENUM('pending', 'accepted', 'partly_accepted', 'declined', 'withdrawn', 'stale');--> statement-breakpoint
CREATE TYPE "app"."travel_mode" AS ENUM('walk', 'train', 'bus', 'taxi', 'car', 'ferry', 'flight', 'airport_bus', 'other');--> statement-breakpoint
CREATE TYPE "app"."tri_state" AS ENUM('yes', 'likely', 'no', 'unknown');--> statement-breakpoint
CREATE TYPE "app"."trip_role" AS ENUM('admin', 'co_admin', 'traveler', 'viewer');--> statement-breakpoint
CREATE TYPE "app"."trip_status" AS ENUM('idea', 'planning', 'booked', 'active', 'done', 'archived');--> statement-breakpoint
CREATE TYPE "app"."visit_source" AS ENUM('trip', 'transaction', 'import');--> statement-breakpoint
CREATE TYPE "app"."watch_kind" AS ENUM('flight', 'hotel');--> statement-breakpoint
CREATE TABLE "app"."activity" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ops" jsonb,
	"inverse_ops" jsonb,
	"schema_version" smallint DEFAULT 1 NOT NULL,
	"suggestion_id" uuid,
	"trip_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."app_user" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."booking" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"type" "app"."booking_type" NOT NULL,
	"status" "app"."booking_status" DEFAULT 'pending_confirm' NOT NULL,
	"provider" text,
	"confirmation_code" text,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"estimate_key" text,
	"details" jsonb,
	"details_version" smallint DEFAULT 1 NOT NULL,
	"source" "app"."ingest_source" NOT NULL,
	"inbound_message_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."booking_traveler" (
	"booking_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	CONSTRAINT "booking_traveler_booking_id_user_id_pk" PRIMARY KEY("booking_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "app"."budget" (
	"trip_id" uuid PRIMARY KEY NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"set_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."checklist_item" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"rule_key" text,
	"title" text NOT NULL,
	"detail" text,
	"assignee_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"due_start" date,
	"due_end" date,
	"unlocks_at" timestamp with time zone,
	"done_by" uuid,
	"done_at" timestamp with time zone,
	"sort_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."comment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"target_type" "app"."comment_target" NOT NULL,
	"target_id" uuid,
	"parent_id" uuid,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."cost_item" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"estimate_key" text,
	"category" "app"."cost_category" NOT NULL,
	"phase" "app"."cost_phase" NOT NULL,
	"status" "app"."cost_status" NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"charged_php_minor" bigint,
	"fx_rate_id" uuid,
	"paid_by" uuid,
	"source" "app"."cost_source" NOT NULL,
	"source_id" text,
	"stop_id" uuid,
	"spent_on" date,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."cost_share" (
	"cost_item_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	"share_minor" bigint NOT NULL,
	CONSTRAINT "cost_share_cost_item_id_user_id_pk" PRIMARY KEY("cost_item_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "prices"."destination" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"name" text NOT NULL,
	"country" text NOT NULL,
	"airports" text[] NOT NULL,
	"is_local" boolean DEFAULT false NOT NULL,
	"default_nights" smallint NOT NULL,
	"hotel_budget_share" real
);
--> statement-breakpoint
CREATE TABLE "app"."document" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid,
	"owner_user_id" uuid,
	"booking_id" uuid,
	"kind" "app"."document_kind" NOT NULL,
	"title" text NOT NULL,
	"r2_key" text NOT NULL,
	"mime" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"sensitivity" "app"."sensitivity" DEFAULT 'normal' NOT NULL,
	"client_encrypted" boolean DEFAULT false NOT NULL,
	"source" "app"."ingest_source" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."estimate_snapshot" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"reason" "app"."snapshot_reason" NOT NULL,
	"lines" jsonb NOT NULL,
	"schema_version" smallint DEFAULT 1 NOT NULL,
	"total_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"trip_version" integer NOT NULL,
	"fx_rate_ids" uuid[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices"."flight_itinerary_obs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"price_watch_id" uuid,
	"route_id" uuid,
	"depart_date" date NOT NULL,
	"return_date" date,
	"cabin" "prices"."cabin" NOT NULL,
	"carriers" text[] NOT NULL,
	"flight_numbers" text[],
	"price_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"typical_low_minor" bigint,
	"typical_high_minor" bigint,
	"details" jsonb,
	"run_id" uuid
);
--> statement-breakpoint
CREATE TABLE "prices"."flight_price_latest" (
	"route_id" uuid NOT NULL,
	"cabin" "prices"."cabin" NOT NULL,
	"filter" "prices"."fare_filter" NOT NULL,
	"depart_date" date NOT NULL,
	"nights" smallint,
	"price_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"obs_count" integer DEFAULT 1 NOT NULL,
	"min_seen_minor" bigint NOT NULL,
	"p25_minor" bigint,
	CONSTRAINT "flight_price_latest_route_id_cabin_filter_depart_date_pk" PRIMARY KEY("route_id","cabin","filter","depart_date")
);
--> statement-breakpoint
CREATE TABLE "prices"."flight_price_obs" (
	"id" uuid DEFAULT uuidv7() NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"route_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"dest" text NOT NULL,
	"depart_date" date NOT NULL,
	"return_date" date,
	"nights" smallint,
	"cabin" "prices"."cabin" NOT NULL,
	"filter" "prices"."fare_filter" NOT NULL,
	"carriers" text[],
	"stops" smallint,
	"price_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"run_id" uuid,
	CONSTRAINT "flight_price_obs_observed_at_id_pk" PRIMARY KEY("observed_at","id")
) PARTITION BY RANGE ("observed_at");
--> statement-breakpoint
CREATE TABLE "app"."flight_segment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"booking_id" uuid,
	"carrier" text NOT NULL,
	"flight_number" text NOT NULL,
	"dep_airport" text NOT NULL,
	"arr_airport" text NOT NULL,
	"dep_terminal" text,
	"arr_terminal" text,
	"scheduled_dep" timestamp with time zone NOT NULL,
	"scheduled_arr" timestamp with time zone NOT NULL,
	"dep_tz" text NOT NULL,
	"arr_tz" text NOT NULL,
	"cabin" text,
	"live_status" jsonb,
	"live_status_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."fx_rate" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"base" text NOT NULL,
	"quote" text NOT NULL,
	"mid" numeric(18, 8) NOT NULL,
	"used" numeric(18, 8) NOT NULL,
	"source" text NOT NULL,
	"as_of" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices"."hotel_price_obs" (
	"id" uuid DEFAULT uuidv7() NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"area_id" uuid NOT NULL,
	"provider_property_id" text NOT NULL,
	"place_id" uuid,
	"stars" real,
	"check_in" date NOT NULL,
	"nights" smallint NOT NULL,
	"total_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"taxes_included" boolean,
	"free_cancellation" boolean,
	"run_id" uuid,
	CONSTRAINT "hotel_price_obs_observed_at_id_pk" PRIMARY KEY("observed_at","id")
) PARTITION BY RANGE ("observed_at");
--> statement-breakpoint
CREATE TABLE "app"."idempotency_key" (
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" smallint NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_key_user_id_key_pk" PRIMARY KEY("user_id","key")
);
--> statement-breakpoint
CREATE TABLE "app"."inbound_message" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"trip_id" uuid,
	"source" "app"."ingest_source" NOT NULL,
	"r2_key" text NOT NULL,
	"from_address" text,
	"subject" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" "app"."parse_status" DEFAULT 'received' NOT NULL,
	"parsed" jsonb,
	"parsed_version" smallint,
	"booking_id" uuid
);
--> statement-breakpoint
CREATE TABLE "app"."invite" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"role" "app"."trip_role" DEFAULT 'traveler' NOT NULL,
	"token_hash" text NOT NULL,
	"email" text,
	"created_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_by" uuid,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invite_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "app"."leg" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"from_stop_id" uuid NOT NULL,
	"to_stop_id" uuid NOT NULL,
	"mode" "app"."travel_mode" NOT NULL,
	"options" jsonb NOT NULL,
	"options_version" smallint DEFAULT 1 NOT NULL,
	"estimated_for" timestamp with time zone,
	"estimated_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."notification" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"trip_id" uuid,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"pushed_at" timestamp with time zone,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."place" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"name" text NOT NULL,
	"kind" "app"."place_kind" NOT NULL,
	"lat" numeric(9, 6),
	"lng" numeric(9, 6),
	"city" text,
	"country" text,
	"tz" text,
	"typical_duration_min" integer,
	"typical_price_minor" bigint,
	"typical_price_currency" text,
	"price_basis" "app"."cost_basis",
	"cash_only" "app"."tri_state" DEFAULT 'unknown' NOT NULL,
	"reservable" "app"."tri_state" DEFAULT 'unknown' NOT NULL,
	"seats" integer,
	"local_tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"details" jsonb,
	"details_version" smallint DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."place_provider_ref" (
	"provider" text NOT NULL,
	"provider_id" text NOT NULL,
	"place_id" uuid NOT NULL,
	"fetched_at" timestamp with time zone,
	CONSTRAINT "place_provider_ref_provider_provider_id_pk" PRIMARY KEY("provider","provider_id")
);
--> statement-breakpoint
CREATE TABLE "app"."preference" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"schema_version" smallint DEFAULT 1 NOT NULL,
	"source" "app"."pref_source" NOT NULL,
	"confidence" real,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."price_watch" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"kind" "app"."watch_kind" NOT NULL,
	"params" jsonb NOT NULL,
	"params_version" smallint DEFAULT 1 NOT NULL,
	"threshold_bp" integer DEFAULT 800 NOT NULL,
	"last_alert_at" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices"."route_month_stats" (
	"route_id" uuid NOT NULL,
	"cabin" "prices"."cabin" NOT NULL,
	"filter" "prices"."fare_filter" NOT NULL,
	"month" date NOT NULL,
	"median_minor" bigint NOT NULL,
	"p25_minor" bigint NOT NULL,
	"p75_minor" bigint NOT NULL,
	"min_minor" bigint NOT NULL,
	"samples" integer NOT NULL,
	"currency" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "route_month_stats_route_id_cabin_filter_month_pk" PRIMARY KEY("route_id","cabin","filter","month")
);
--> statement-breakpoint
CREATE TABLE "prices"."scores_version" (
	"name" text PRIMARY KEY NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	"run_seconds" real
);
--> statement-breakpoint
CREATE TABLE "prices"."scrape_job" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"source" text NOT NULL,
	"kind" "prices"."job_kind" NOT NULL,
	"params" jsonb NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"priority" smallint DEFAULT 5 NOT NULL,
	"dedupe_key" text NOT NULL,
	"status" "prices"."job_status" DEFAULT 'queued' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"locked_by" text,
	"started_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices"."scrape_run" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"job_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" "prices"."run_outcome",
	"raw_key" text,
	"parser_version" text,
	"rows_written" integer DEFAULT 0 NOT NULL,
	"peak_memory_mb" integer
);
--> statement-breakpoint
CREATE TABLE "prices"."season_note" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"destination_id" uuid NOT NULL,
	"month" smallint NOT NULL,
	"adjustment" real NOT NULL,
	"reason" text NOT NULL,
	"source_url" text,
	"reviewed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "prices"."source_state" (
	"source" text PRIMARY KEY NOT NULL,
	"paused_until" timestamp with time zone,
	"consecutive_failures" smallint DEFAULT 0 NOT NULL,
	"last_ok_at" timestamp with time zone,
	"last_block_at" timestamp with time zone,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "app"."stop" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"date" date,
	"sort_key" text NOT NULL,
	"place_id" uuid,
	"place_snapshot" jsonb,
	"place_snapshot_version" smallint DEFAULT 1 NOT NULL,
	"title" text NOT NULL,
	"kind" "app"."stop_kind" NOT NULL,
	"duration_min" integer DEFAULT 60 NOT NULL,
	"fixed_start_local" time,
	"tz" text NOT NULL,
	"cost_input" jsonb,
	"note" text,
	"booking_id" uuid,
	"created_by" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "stop_duration_chk" CHECK ("app"."stop"."duration_min" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."stop_attendance" (
	"stop_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	"skipping" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stop_attendance_stop_id_user_id_pk" PRIMARY KEY("stop_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "app"."suggestion" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"title" text NOT NULL,
	"note" text,
	"ops" jsonb NOT NULL,
	"schema_version" smallint DEFAULT 1 NOT NULL,
	"status" "app"."suggestion_status" DEFAULT 'pending' NOT NULL,
	"accepted_ops" smallint[],
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."trip" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" "app"."trip_status" DEFAULT 'planning' NOT NULL,
	"start_date" date,
	"end_date" date,
	"home_currency" text DEFAULT 'PHP' NOT NULL,
	"pace_override" "app"."pace",
	"food_style_override" "app"."food_style",
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "trip_dates_chk" CHECK ("app"."trip"."end_date" is null or "app"."trip"."start_date" is null or "app"."trip"."end_date" >= "app"."trip"."start_date")
);
--> statement-breakpoint
CREATE TABLE "app"."trip_city" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"trip_id" uuid NOT NULL,
	"place_id" uuid,
	"name" text NOT NULL,
	"tz" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"sort_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."trip_day" (
	"trip_id" uuid NOT NULL,
	"date" date NOT NULL,
	"theme" text,
	"notes" text,
	"pace_override" "app"."pace",
	"start_local" time,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trip_day_trip_id_date_pk" PRIMARY KEY("trip_id","date")
);
--> statement-breakpoint
CREATE TABLE "app"."trip_member" (
	"trip_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "app"."trip_role" NOT NULL,
	"display_name" text NOT NULL,
	"pace_override" "app"."pace",
	"walking_limit_m" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trip_member_trip_id_user_id_pk" PRIMARY KEY("trip_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "app"."trip_summary" (
	"trip_id" uuid PRIMARY KEY NOT NULL,
	"trip_version" integer NOT NULL,
	"estimate_total_minor" bigint NOT NULL,
	"actual_total_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."user_identity" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"email" text,
	"email_verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_sign_in_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."user_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"display_name" text,
	"home_currency" text DEFAULT 'PHP' NOT NULL,
	"pace" "app"."pace" DEFAULT 'usual' NOT NULL,
	"walking_limit_m" integer,
	"food_style" "app"."food_style" DEFAULT 'usual' NOT NULL,
	"hotel_class" smallint DEFAULT 4 NOT NULL,
	"preferred_airlines" text[] DEFAULT '{}'::text[] NOT NULL,
	"earliest_wake" time DEFAULT '05:00' NOT NULL,
	"airport_lead_min_intl" integer DEFAULT 150 NOT NULL,
	"appearance" "app"."appearance" DEFAULT 'auto' NOT NULL,
	"compare_flights" boolean DEFAULT true NOT NULL,
	"compare_hotels" boolean DEFAULT true NOT NULL,
	"fx_cushion_bp" integer DEFAULT 200 NOT NULL,
	"inbound_alias" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_settings_inbound_alias_unique" UNIQUE("inbound_alias")
);
--> statement-breakpoint
CREATE TABLE "app"."visit" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"place_id" uuid NOT NULL,
	"visited_on" date NOT NULL,
	"source" "app"."visit_source" NOT NULL,
	"confidence" real DEFAULT 1 NOT NULL,
	"stop_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."visit_count" (
	"user_id" uuid NOT NULL,
	"place_id" uuid NOT NULL,
	"visits" integer NOT NULL,
	"last_visited_on" date NOT NULL,
	CONSTRAINT "visit_count_user_id_place_id_pk" PRIMARY KEY("user_id","place_id")
);
--> statement-breakpoint
CREATE TABLE "prices"."watch_hotel_area" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"destination_id" uuid NOT NULL,
	"area" text NOT NULL,
	"hotel_class" smallint DEFAULT 4 NOT NULL,
	"every_days" smallint DEFAULT 7 NOT NULL,
	"pinned_provider_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices"."watch_route" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"origin" text NOT NULL,
	"destination_id" uuid NOT NULL,
	"airports" text[] NOT NULL,
	"cabins" "prices"."cabin"[] NOT NULL,
	"filters" "prices"."fare_filter"[] NOT NULL,
	"nights" smallint NOT NULL,
	"every_days" smallint DEFAULT 1 NOT NULL,
	"priority" smallint DEFAULT 5 NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices"."window_score" (
	"destination_id" uuid NOT NULL,
	"month" date NOT NULL,
	"flight_index" real,
	"hotel_index" real,
	"trip_index" real,
	"adjustment" real DEFAULT 0 NOT NULL,
	"score" "prices"."score" NOT NULL,
	"reasons" jsonb NOT NULL,
	"reasons_version" smallint DEFAULT 1 NOT NULL,
	"history_days" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "window_score_destination_id_month_pk" PRIMARY KEY("destination_id","month")
);
--> statement-breakpoint
ALTER TABLE "app"."activity" ADD CONSTRAINT "activity_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."activity" ADD CONSTRAINT "activity_actor_id_app_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."booking" ADD CONSTRAINT "booking_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."booking" ADD CONSTRAINT "booking_inbound_message_id_inbound_message_id_fk" FOREIGN KEY ("inbound_message_id") REFERENCES "app"."inbound_message"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."booking" ADD CONSTRAINT "booking_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."booking_traveler" ADD CONSTRAINT "booking_traveler_booking_id_booking_id_fk" FOREIGN KEY ("booking_id") REFERENCES "app"."booking"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."booking_traveler" ADD CONSTRAINT "booking_traveler_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."booking_traveler" ADD CONSTRAINT "booking_traveler_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."budget" ADD CONSTRAINT "budget_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."budget" ADD CONSTRAINT "budget_snapshot_id_estimate_snapshot_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "app"."estimate_snapshot"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."budget" ADD CONSTRAINT "budget_set_by_app_user_id_fk" FOREIGN KEY ("set_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."checklist_item" ADD CONSTRAINT "checklist_item_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."checklist_item" ADD CONSTRAINT "checklist_item_done_by_app_user_id_fk" FOREIGN KEY ("done_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."comment" ADD CONSTRAINT "comment_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."comment" ADD CONSTRAINT "comment_author_id_app_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."cost_item" ADD CONSTRAINT "cost_item_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."cost_item" ADD CONSTRAINT "cost_item_fx_rate_id_fx_rate_id_fk" FOREIGN KEY ("fx_rate_id") REFERENCES "app"."fx_rate"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."cost_item" ADD CONSTRAINT "cost_item_paid_by_app_user_id_fk" FOREIGN KEY ("paid_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."cost_share" ADD CONSTRAINT "cost_share_cost_item_id_cost_item_id_fk" FOREIGN KEY ("cost_item_id") REFERENCES "app"."cost_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."cost_share" ADD CONSTRAINT "cost_share_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."cost_share" ADD CONSTRAINT "cost_share_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."document" ADD CONSTRAINT "document_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."document" ADD CONSTRAINT "document_owner_user_id_app_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."document" ADD CONSTRAINT "document_booking_id_booking_id_fk" FOREIGN KEY ("booking_id") REFERENCES "app"."booking"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."estimate_snapshot" ADD CONSTRAINT "estimate_snapshot_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."flight_segment" ADD CONSTRAINT "flight_segment_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."flight_segment" ADD CONSTRAINT "flight_segment_booking_id_booking_id_fk" FOREIGN KEY ("booking_id") REFERENCES "app"."booking"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."idempotency_key" ADD CONSTRAINT "idempotency_key_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."inbound_message" ADD CONSTRAINT "inbound_message_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."inbound_message" ADD CONSTRAINT "inbound_message_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."invite" ADD CONSTRAINT "invite_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."invite" ADD CONSTRAINT "invite_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."invite" ADD CONSTRAINT "invite_accepted_by_app_user_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."leg" ADD CONSTRAINT "leg_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."leg" ADD CONSTRAINT "leg_from_stop_id_stop_id_fk" FOREIGN KEY ("from_stop_id") REFERENCES "app"."stop"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."leg" ADD CONSTRAINT "leg_to_stop_id_stop_id_fk" FOREIGN KEY ("to_stop_id") REFERENCES "app"."stop"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."notification" ADD CONSTRAINT "notification_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."notification" ADD CONSTRAINT "notification_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."place_provider_ref" ADD CONSTRAINT "place_provider_ref_place_id_place_id_fk" FOREIGN KEY ("place_id") REFERENCES "app"."place"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."preference" ADD CONSTRAINT "preference_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."price_watch" ADD CONSTRAINT "price_watch_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices"."scrape_run" ADD CONSTRAINT "scrape_run_job_id_scrape_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "prices"."scrape_job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices"."season_note" ADD CONSTRAINT "season_note_destination_id_destination_id_fk" FOREIGN KEY ("destination_id") REFERENCES "prices"."destination"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."stop" ADD CONSTRAINT "stop_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."stop" ADD CONSTRAINT "stop_place_id_place_id_fk" FOREIGN KEY ("place_id") REFERENCES "app"."place"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."stop" ADD CONSTRAINT "stop_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."stop_attendance" ADD CONSTRAINT "stop_attendance_stop_id_stop_id_fk" FOREIGN KEY ("stop_id") REFERENCES "app"."stop"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."stop_attendance" ADD CONSTRAINT "stop_attendance_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."stop_attendance" ADD CONSTRAINT "stop_attendance_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."suggestion" ADD CONSTRAINT "suggestion_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."suggestion" ADD CONSTRAINT "suggestion_author_id_app_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."suggestion" ADD CONSTRAINT "suggestion_decided_by_app_user_id_fk" FOREIGN KEY ("decided_by") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."trip" ADD CONSTRAINT "trip_owner_id_app_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "app"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."trip_city" ADD CONSTRAINT "trip_city_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."trip_city" ADD CONSTRAINT "trip_city_place_id_place_id_fk" FOREIGN KEY ("place_id") REFERENCES "app"."place"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."trip_day" ADD CONSTRAINT "trip_day_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."trip_member" ADD CONSTRAINT "trip_member_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."trip_member" ADD CONSTRAINT "trip_member_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."trip_summary" ADD CONSTRAINT "trip_summary_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "app"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."user_identity" ADD CONSTRAINT "user_identity_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."user_settings" ADD CONSTRAINT "user_settings_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."visit" ADD CONSTRAINT "visit_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."visit" ADD CONSTRAINT "visit_place_id_place_id_fk" FOREIGN KEY ("place_id") REFERENCES "app"."place"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."visit_count" ADD CONSTRAINT "visit_count_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."visit_count" ADD CONSTRAINT "visit_count_place_id_place_id_fk" FOREIGN KEY ("place_id") REFERENCES "app"."place"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices"."watch_hotel_area" ADD CONSTRAINT "watch_hotel_area_destination_id_destination_id_fk" FOREIGN KEY ("destination_id") REFERENCES "prices"."destination"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices"."watch_route" ADD CONSTRAINT "watch_route_destination_id_destination_id_fk" FOREIGN KEY ("destination_id") REFERENCES "prices"."destination"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices"."window_score" ADD CONSTRAINT "window_score_destination_id_destination_id_fk" FOREIGN KEY ("destination_id") REFERENCES "prices"."destination"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_trip_time_idx" ON "app"."activity" USING btree ("trip_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "booking_trip_type_idx" ON "app"."booking" USING btree ("trip_id","type","starts_at");--> statement-breakpoint
CREATE INDEX "checklist_trip_due_idx" ON "app"."checklist_item" USING btree ("trip_id","due_start");--> statement-breakpoint
CREATE UNIQUE INDEX "checklist_trip_rule_idx" ON "app"."checklist_item" USING btree ("trip_id","rule_key");--> statement-breakpoint
CREATE INDEX "comment_target_idx" ON "app"."comment" USING btree ("trip_id","target_type","target_id","created_at");--> statement-breakpoint
CREATE INDEX "cost_item_trip_category_idx" ON "app"."cost_item" USING btree ("trip_id","category");--> statement-breakpoint
CREATE INDEX "cost_item_trip_key_idx" ON "app"."cost_item" USING btree ("trip_id","estimate_key");--> statement-breakpoint
CREATE UNIQUE INDEX "cost_item_source_idx" ON "app"."cost_item" USING btree ("source","source_id");--> statement-breakpoint
CREATE INDEX "document_trip_idx" ON "app"."document" USING btree ("trip_id");--> statement-breakpoint
CREATE INDEX "document_owner_idx" ON "app"."document" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "estimate_snapshot_trip_idx" ON "app"."estimate_snapshot" USING btree ("trip_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "flight_itin_watch_idx" ON "prices"."flight_itinerary_obs" USING btree ("price_watch_id","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "flight_obs_date_idx" ON "prices"."flight_price_obs" USING btree ("route_id","cabin","filter","depart_date","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "flight_obs_observed_brin" ON "prices"."flight_price_obs" USING brin ("observed_at");--> statement-breakpoint
CREATE INDEX "flight_segment_trip_idx" ON "app"."flight_segment" USING btree ("trip_id","scheduled_dep");--> statement-breakpoint
CREATE INDEX "flight_segment_tracking_idx" ON "app"."flight_segment" USING btree ("scheduled_dep");--> statement-breakpoint
CREATE UNIQUE INDEX "fx_rate_pair_day_idx" ON "app"."fx_rate" USING btree ("base","quote","as_of","source");--> statement-breakpoint
CREATE INDEX "hotel_obs_area_idx" ON "prices"."hotel_price_obs" USING btree ("area_id","check_in","nights","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "hotel_obs_observed_brin" ON "prices"."hotel_price_obs" USING brin ("observed_at");--> statement-breakpoint
CREATE INDEX "idempotency_key_created_idx" ON "app"."idempotency_key" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "inbound_user_time_idx" ON "app"."inbound_message" USING btree ("user_id","received_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "invite_trip_idx" ON "app"."invite" USING btree ("trip_id");--> statement-breakpoint
CREATE UNIQUE INDEX "leg_pair_idx" ON "app"."leg" USING btree ("trip_id","from_stop_id","to_stop_id");--> statement-breakpoint
CREATE INDEX "notification_user_time_idx" ON "app"."notification" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "place_city_kind_idx" ON "app"."place" USING btree ("country","city","kind");--> statement-breakpoint
CREATE INDEX "place_provider_ref_place_idx" ON "app"."place_provider_ref" USING btree ("place_id");--> statement-breakpoint
CREATE INDEX "preference_user_key_idx" ON "app"."preference" USING btree ("user_id","key");--> statement-breakpoint
CREATE INDEX "price_watch_active_idx" ON "app"."price_watch" USING btree ("active","kind");--> statement-breakpoint
CREATE INDEX "scrape_job_queue_idx" ON "prices"."scrape_job" USING btree ("status","priority","scheduled_for");--> statement-breakpoint
CREATE UNIQUE INDEX "scrape_job_dedupe_uq" ON "prices"."scrape_job" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "scrape_run_time_idx" ON "prices"."scrape_run" USING btree ("started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "season_note_dest_month_idx" ON "prices"."season_note" USING btree ("destination_id","month");--> statement-breakpoint
CREATE INDEX "stop_trip_day_idx" ON "app"."stop" USING btree ("trip_id","date","sort_key");--> statement-breakpoint
CREATE INDEX "stop_place_idx" ON "app"."stop" USING btree ("place_id");--> statement-breakpoint
CREATE INDEX "stop_attendance_trip_idx" ON "app"."stop_attendance" USING btree ("trip_id");--> statement-breakpoint
CREATE INDEX "suggestion_trip_status_idx" ON "app"."suggestion" USING btree ("trip_id","status","created_at");--> statement-breakpoint
CREATE INDEX "trip_owner_idx" ON "app"."trip" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "trip_start_idx" ON "app"."trip" USING btree ("start_date");--> statement-breakpoint
CREATE INDEX "trip_city_trip_idx" ON "app"."trip_city" USING btree ("trip_id","start_date");--> statement-breakpoint
CREATE UNIQUE INDEX "trip_member_user_trip_idx" ON "app"."trip_member" USING btree ("user_id","trip_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_identity_issuer_subject_uq" ON "app"."user_identity" USING btree ("issuer","subject");--> statement-breakpoint
CREATE INDEX "user_identity_user_idx" ON "app"."user_identity" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "visit_user_place_idx" ON "app"."visit" USING btree ("user_id","place_id","visited_on");