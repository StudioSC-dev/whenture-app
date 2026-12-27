CREATE TYPE "app"."place_lookup_kind" AS ENUM('search', 'details');--> statement-breakpoint
CREATE TYPE "app"."place_lookup_status" AS ENUM('queued', 'running', 'done', 'failed');--> statement-breakpoint
CREATE TABLE "app"."place_lookup" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" "app"."place_lookup_kind" NOT NULL,
	"status" "app"."place_lookup_status" DEFAULT 'queued' NOT NULL,
	"user_id" uuid,
	"query" text,
	"near_lat" double precision,
	"near_lng" double precision,
	"place_id" uuid,
	"provider_ref" text,
	"results" jsonb,
	"results_version" smallint DEFAULT 1 NOT NULL,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "place_lookup_search_chk" CHECK ("app"."place_lookup"."kind" <> 'search' or ("app"."place_lookup"."user_id" is not null and "app"."place_lookup"."query" is not null)),
	CONSTRAINT "place_lookup_details_chk" CHECK ("app"."place_lookup"."kind" <> 'details' or "app"."place_lookup"."place_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."place_lookup" ADD CONSTRAINT "place_lookup_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."place_lookup" ADD CONSTRAINT "place_lookup_place_id_place_id_fk" FOREIGN KEY ("place_id") REFERENCES "app"."place"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "place_lookup_claim_idx" ON "app"."place_lookup" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "place_lookup_created_idx" ON "app"."place_lookup" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "place_lookup_details_active_uq" ON "app"."place_lookup" USING btree ("place_id") WHERE "app"."place_lookup"."kind" = 'details' and "app"."place_lookup"."status" in ('queued', 'running');