import type { AppTableName } from "../src/schema-classes.ts";

/**
 * What the phones sync, table by table. Every `app` table is listed: synced, with the buckets in
 * sync-rules.yaml that deliver it and exactly the columns its data queries return, or not synced,
 * with the reason. test/sync-rules.test.ts checks this file against the migrated catalog, the
 * table classification (src/schema-classes.ts) and the sync rules, so a new table or column is
 * synced only after it is added here and to the rules on purpose.
 *
 * The same synced tables are listed in migration 0002 (the `powersync` publication) and in
 * sql/roles.sql (the `whenture_powersync` grants); the publication test checks all three agree.
 */

/** The buckets in sync-rules.yaml. No other bucket exists. */
export const SYNC_BUCKETS = Object.freeze(["my_trips", "my_admin_trips", "me"] as const);
export type SyncBucket = (typeof SYNC_BUCKETS)[number];

/** Document rows carry metadata only: files download through short-lived signed links. */
export const DOCUMENT_METADATA_COLUMNS = Object.freeze([
  "id",
  "trip_id",
  "owner_user_id",
  "booking_id",
  "kind",
  "title",
  "mime",
  "size_bytes",
  "sensitivity",
  "client_encrypted",
  "source",
  "created_at",
] as const);

export type SyncedTable = {
  readonly synced: true;
  /** Every bucket whose data queries deliver this table. */
  readonly buckets: readonly SyncBucket[];
  /**
   * The physical columns the data queries return, in catalog order. For every table except
   * `document` this is every physical column; `document` returns DOCUMENT_METADATA_COLUMNS.
   * Tables keyed by something other than `id` also return a text `id` built from their key.
   */
  readonly columns: readonly string[];
};

export type NotSyncedTable = {
  readonly synced: false;
  readonly reason: string;
};

export type InventoryEntry = SyncedTable | NotSyncedTable;

export const syncInventory = {
  // Roots
  app_user: {
    synced: false,
    reason:
      "Holds the email. Each user's own name is in user_settings; other members' names travel on trip_member",
  },
  trip: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "owner_id",
      "title",
      "status",
      "start_date",
      "end_date",
      "home_currency",
      "pace_override",
      "food_style_override",
      "version",
      "created_at",
      "updated_at",
      "deleted_at",
    ],
  },

  // Trip-scoped
  trip_member: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "trip_id",
      "user_id",
      "role",
      "display_name",
      "pace_override",
      "walking_limit_m",
      "created_at",
    ],
  },
  invite: {
    synced: false,
    reason: "Holds the token hash and the invitee's email; invites are managed through the API",
  },
  trip_city: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "place_id",
      "name",
      "tz",
      "start_date",
      "end_date",
      "sort_key",
      "deleted_at",
    ],
  },
  trip_day: {
    synced: true,
    buckets: ["my_trips"],
    columns: ["trip_id", "date", "theme", "notes", "pace_override", "start_local", "updated_at"],
  },
  stop: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "date",
      "sort_key",
      "place_id",
      "place_snapshot",
      "place_snapshot_version",
      "title",
      "kind",
      "duration_min",
      "fixed_start_local",
      "tz",
      "cost_input",
      "note",
      "booking_id",
      "created_by",
      "version",
      "created_at",
      "updated_at",
      "deleted_at",
      "cost_input_version",
    ],
  },
  leg: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "from_stop_id",
      "to_stop_id",
      "mode",
      "options",
      "options_version",
      "estimated_for",
      "estimated_at",
      "updated_at",
    ],
  },
  stop_attendance: {
    synced: true,
    buckets: ["my_trips"],
    columns: ["stop_id", "user_id", "trip_id", "skipping", "updated_at"],
  },
  suggestion: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "author_id",
      "title",
      "note",
      "ops",
      "schema_version",
      "status",
      "accepted_ops",
      "decided_by",
      "decided_at",
      "decision_note",
      "created_at",
    ],
  },
  comment: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "author_id",
      "target_type",
      "target_id",
      "parent_id",
      "body",
      "created_at",
      "edited_at",
      "deleted_at",
    ],
  },
  activity: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "actor_id",
      "kind",
      "ops",
      "inverse_ops",
      "schema_version",
      "suggestion_id",
      "trip_version",
      "created_at",
    ],
  },
  booking: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "type",
      "status",
      "provider",
      "confirmation_code",
      "starts_at",
      "ends_at",
      "estimate_key",
      "details",
      "details_version",
      "source",
      "inbound_message_id",
      "created_by",
      "created_at",
      "updated_at",
      "deleted_at",
    ],
  },
  booking_traveler: {
    synced: true,
    buckets: ["my_trips"],
    columns: ["booking_id", "user_id", "trip_id"],
  },
  flight_segment: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "booking_id",
      "carrier",
      "flight_number",
      "dep_airport",
      "arr_airport",
      "dep_terminal",
      "arr_terminal",
      "scheduled_dep",
      "scheduled_arr",
      "dep_tz",
      "arr_tz",
      "cabin",
      "live_status",
      "live_status_at",
      "live_status_version",
      "deleted_at",
    ],
  },
  cost_item: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "estimate_key",
      "category",
      "phase",
      "status",
      "amount_minor",
      "currency",
      "charged_php_minor",
      "fx_rate_id",
      "paid_by",
      "source",
      "source_id",
      "stop_id",
      "spent_on",
      "note",
      "created_at",
      "updated_at",
      "deleted_at",
    ],
  },
  cost_share: {
    synced: true,
    buckets: ["my_trips"],
    columns: ["cost_item_id", "user_id", "trip_id", "share_minor"],
  },
  estimate_snapshot: {
    synced: false,
    reason:
      "Immutable saved estimate copies for the budget and estimate versus actual; the app asks the API when online",
  },
  budget: {
    synced: true,
    buckets: ["my_trips"],
    columns: ["trip_id", "amount_minor", "currency", "snapshot_id", "set_by", "created_at"],
  },
  trip_summary: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "trip_id",
      "trip_version",
      "estimate_total_minor",
      "actual_total_minor",
      "currency",
      "updated_at",
    ],
  },
  checklist_item: {
    synced: true,
    buckets: ["my_trips"],
    columns: [
      "id",
      "trip_id",
      "rule_key",
      "title",
      "detail",
      "assignee_ids",
      "due_start",
      "due_end",
      "unlocks_at",
      "done_by",
      "done_at",
      "sort_key",
      "created_at",
      "deleted_at",
    ],
  },
  price_watch: {
    synced: false,
    reason:
      "Server-side price alerts that read the prices schema; the app manages them through the API",
  },

  // Personal
  user_settings: {
    synced: true,
    buckets: ["me"],
    columns: [
      "user_id",
      "display_name",
      "home_currency",
      "pace",
      "walking_limit_m",
      "food_style",
      "hotel_class",
      "preferred_airlines",
      "earliest_wake",
      "airport_lead_min_intl",
      "appearance",
      "compare_flights",
      "compare_hotels",
      "fx_cushion_bp",
      "inbound_alias",
      "updated_at",
    ],
  },
  preference: {
    synced: true,
    buckets: ["me"],
    columns: [
      "id",
      "user_id",
      "key",
      "value",
      "schema_version",
      "source",
      "confidence",
      "updated_at",
      "deleted_at",
    ],
  },
  visit: {
    synced: false,
    reason:
      "Visit history grows without bound; the phone reads visit_count, kept up to date on every new visit",
  },
  visit_count: {
    synced: true,
    buckets: ["me"],
    columns: ["user_id", "place_id", "visits", "last_visited_on"],
  },

  // Mixed
  document: {
    synced: true,
    buckets: ["my_trips", "my_admin_trips", "me"],
    columns: DOCUMENT_METADATA_COLUMNS,
  },
  notification: {
    synced: true,
    buckets: ["me"],
    columns: [
      "id",
      "user_id",
      "trip_id",
      "kind",
      "payload",
      "created_at",
      "pushed_at",
      "read_at",
      "payload_version",
    ],
  },

  // Server only
  user_identity: {
    synced: false,
    reason: "Sign-in methods (issuer, subject, email) are read only by the API",
  },
  auth_session: {
    synced: false,
    reason: "Browser sessions (token hashes), read and written only by the API",
  },
  idempotency_key: {
    synced: false,
    reason: "Stored API responses for retried writes, deleted after 24 hours",
  },
  place: {
    synced: false,
    reason: "Shared reference data; stops carry their own place_snapshot",
  },
  place_provider_ref: {
    synced: false,
    reason: "Provider ids for shared places, used only by the server",
  },
  fx_rate: {
    synced: false,
    reason: "Shared rate history; the app asks the API for the rates it needs and caches them",
  },
  inbound_message: {
    synced: false,
    reason: "Raw mail records kept as the audit trail; the parsed bookings are synced instead",
  },
  place_lookup: {
    synced: false,
    reason: "Queued place lookups, server only, deleted after 24 hours",
  },
  flight_lookup: {
    synced: false,
    reason: "Queued flight lookups, server only, deleted after 7 days",
  },
  flight_source_call: {
    synced: false,
    reason: "The flight source's call record for its caps, server only, deleted after 7 days",
  },
} as const satisfies Record<AppTableName, InventoryEntry>;

export type InventoryTable = keyof typeof syncInventory;

/** The synced tables, in inventory order. */
export function syncedTables(
  inventory: Readonly<Record<string, InventoryEntry>> = syncInventory,
): string[] {
  return Object.entries(inventory)
    .filter(([, entry]) => entry.synced)
    .map(([table]) => table);
}
