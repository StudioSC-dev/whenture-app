CREATE TYPE "app"."flight_lookup_status" AS ENUM('queued', 'running', 'done', 'failed');--> statement-breakpoint
CREATE TABLE "app"."flight_lookup" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"flight_number" text NOT NULL,
	"flight_date" date NOT NULL,
	"status" "app"."flight_lookup_status" DEFAULT 'queued' NOT NULL,
	"legs" jsonb,
	"legs_version" smallint DEFAULT 1 NOT NULL,
	"attribution" text,
	"attribution_url" text,
	"busy_today" boolean,
	"error" text,
	"calls" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app"."flight_source_call" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"called_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."flight_lookup" ADD CONSTRAINT "flight_lookup_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "flight_lookup_claim_idx" ON "app"."flight_lookup" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "flight_lookup_created_idx" ON "app"."flight_lookup" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "flight_source_call_called_idx" ON "app"."flight_source_call" USING btree ("called_at");