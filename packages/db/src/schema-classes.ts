/**
 * The committed classification of every table in the `app` schema. The catalog test
 * (test/schema-rules.test.ts) reads the migrated database and checks it against this file in both
 * directions, so a new table cannot land without a class, and a rule cannot silently stop holding.
 * The same table is published in docs/whenture-data-model.md.
 *
 * Classes describe what a row belongs to (its scope). Whether a table is synced to the phones is a
 * separate fact: for example estimate_snapshot is trip-scoped but not synced.
 *   root         the trip and the user themselves: no `trip_id` or `user_id` of their own
 *   trip         scoped to one trip: `trip_id` NOT NULL and an index that starts with it
 *   personal     scoped to one user: `user_id` NOT NULL
 *   mixed        reachable by trip and by user. notification: `user_id` NOT NULL, `trip_id` nullable.
 *                document: `trip_id` and `owner_user_id` both nullable
 *   server_only  shared reference data and server-managed records, which may be scoped to a user or a
 *                trip, and are never synced
 */

export type TableClass = "root" | "trip" | "personal" | "mixed" | "server_only";

/** The rules a written exception can exempt. An exception exempts only the column and rule it names. */
export type RuleName =
  | "trip_id_not_null"
  | "trip_id_index"
  | "user_id_not_null"
  | "uuid_v7_id"
  | "soft_delete"
  | "jsonb_version"
  | "money_currency";

export type RuleException = {
  rule: RuleName;
  /** The column the exception covers. */
  column: string;
  reason: string;
};

/** A JSONB column carries a version column next to it, or a written reason it has none. */
export type JsonbRule = { versionColumn: string } | { noVersionReason: string };

/**
 * A `*_minor` column carries its currency in a column of the same table, in a column of another
 * table reached through a foreign key (`inherits`), or is fixed to one currency by definition.
 */
export type MoneyRule =
  | { currencyColumn: string }
  | { inherits: { viaColumn: string; table: string; currencyColumn: string } }
  | { fixedCurrency: string; reason: string };

export type TableRules = {
  class: TableClass;
  /** A person can remove it, so it has a nullable `deleted_at timestamptz` (soft delete). */
  removable: boolean;
  /** Why the table is not removable, when that is not obvious. */
  note?: string;
  /** The user column of a `mixed` table. */
  userColumn?: { name: string; notNull: boolean };
  jsonb?: Record<string, JsonbRule>;
  money?: Record<string, MoneyRule>;
  exceptions?: RuleException[];
};

export const appSchemaClasses = {
  // Roots
  app_user: { class: "root", removable: true },
  trip: { class: "root", removable: true },

  // Trip-scoped
  trip_member: {
    class: "trip",
    removable: true,
    exceptions: [
      {
        rule: "soft_delete",
        column: "deleted_at",
        reason:
          "Membership is an access grant. A removed member must lose access in every query and sync bucket at once, so the row is hard-deleted rather than soft-deleted. Undo is a re-invite. activity.kind is free text, so a removal can be logged there, but no member-removal entry is defined yet",
      },
    ],
  },
  invite: { class: "trip", removable: false, note: "Ends by expiry or acceptance" },
  trip_city: { class: "trip", removable: true },
  trip_day: {
    class: "trip",
    removable: false,
    note: "Exists only while a day has a theme, notes or an override; clearing deletes the row",
  },
  stop: {
    class: "trip",
    removable: true,
    jsonb: {
      place_snapshot: { versionColumn: "place_snapshot_version" },
      cost_input: { versionColumn: "cost_input_version" },
    },
  },
  leg: {
    class: "trip",
    removable: false,
    note: "Derived travel between two stops; recalculated or deleted with its stops",
    jsonb: { options: { versionColumn: "options_version" } },
  },
  stop_attendance: {
    class: "trip",
    removable: false,
    note: "Written only when someone skips; un-skipping deletes the row",
  },
  suggestion: {
    class: "trip",
    removable: false,
    note: "Withdrawn through its status, never removed",
    jsonb: { ops: { versionColumn: "schema_version" } },
  },
  comment: { class: "trip", removable: true },
  activity: {
    class: "trip",
    removable: false,
    note: "Append-only log",
    jsonb: {
      ops: { versionColumn: "schema_version" },
      inverse_ops: { versionColumn: "schema_version" },
    },
  },
  booking: {
    class: "trip",
    removable: true,
    jsonb: { details: { versionColumn: "details_version" } },
  },
  booking_traveler: {
    class: "trip",
    removable: true,
    exceptions: [
      {
        rule: "soft_delete",
        column: "deleted_at",
        reason:
          "A join row with no content of its own. Removing a traveler from a booking deletes the row; the parent booking is soft-deletable and holds the booking itself",
      },
    ],
  },
  flight_segment: {
    class: "trip",
    removable: true,
    jsonb: { live_status: { versionColumn: "live_status_version" } },
  },
  cost_item: {
    class: "trip",
    removable: true,
    money: {
      amount_minor: { currencyColumn: "currency" },
      charged_php_minor: {
        fixedCurrency: "PHP",
        reason: "The actual peso amount charged, in PHP by definition",
      },
    },
  },
  cost_share: {
    class: "trip",
    removable: false,
    note: "Join table; shares are replaced with their cost item",
    money: {
      share_minor: {
        inherits: { viaColumn: "cost_item_id", table: "cost_item", currencyColumn: "currency" },
      },
    },
  },
  estimate_snapshot: {
    class: "trip",
    removable: false,
    note: "Immutable saved copy",
    jsonb: { lines: { versionColumn: "schema_version" } },
    money: { total_minor: { currencyColumn: "currency" } },
  },
  budget: {
    class: "trip",
    removable: false,
    note: "One row per trip, replaced when the budget changes",
    money: { amount_minor: { currencyColumn: "currency" } },
  },
  trip_summary: {
    class: "trip",
    removable: false,
    note: "Derived; rebuilt, never removed by a person",
    money: {
      estimate_total_minor: { currencyColumn: "currency" },
      actual_total_minor: { currencyColumn: "currency" },
    },
  },
  checklist_item: { class: "trip", removable: true },
  price_watch: {
    class: "trip",
    removable: true,
    jsonb: { params: { versionColumn: "params_version" } },
  },

  // Personal
  user_settings: { class: "personal", removable: false, note: "One row per user, edited in place" },
  preference: {
    class: "personal",
    removable: true,
    jsonb: { value: { versionColumn: "schema_version" } },
  },
  visit: { class: "personal", removable: false, note: "History; never removed by a person" },
  visit_count: { class: "personal", removable: false, note: "Derived counter" },

  // Mixed
  document: {
    class: "mixed",
    removable: true,
    userColumn: { name: "owner_user_id", notNull: false },
  },
  notification: {
    class: "mixed",
    removable: false,
    note: "Read state lives on the row (read_at)",
    userColumn: { name: "user_id", notNull: true },
    jsonb: { payload: { versionColumn: "payload_version" } },
  },

  // Server only
  user_identity: { class: "server_only", removable: false },
  auth_session: {
    class: "server_only",
    removable: false,
    note: "Browser sessions, stored as a hash; deleted by sign-out, and expired ones during a sign-in",
  },
  idempotency_key: {
    class: "server_only",
    removable: false,
    note: "Deleted by a worker job after 24 hours",
    jsonb: {
      response: {
        noVersionReason:
          "A stored HTTP response replayed verbatim to a retried request; it lives 24 hours, is never synced and is never read by another version of the code",
      },
    },
  },
  place: {
    class: "server_only",
    removable: false,
    note: "Shared reference data; stops carry their own snapshot",
    jsonb: { details: { versionColumn: "details_version" } },
    money: { typical_price_minor: { currencyColumn: "typical_price_currency" } },
  },
  place_provider_ref: { class: "server_only", removable: false },
  fx_rate: { class: "server_only", removable: false, note: "Append-only history of rates" },
  inbound_message: {
    class: "server_only",
    removable: false,
    note: "Raw mail record; kept as the audit trail",
    jsonb: { parsed: { versionColumn: "parsed_version" } },
  },
  place_lookup: {
    class: "server_only",
    removable: false,
    note: "Queued place searches and detail fetches; deleted by the place lookup runner after 24 hours",
    jsonb: { results: { versionColumn: "results_version" } },
  },
  flight_lookup: {
    class: "server_only",
    removable: false,
    note: "Queued flight lookups; served for 7 days, then deleted by the flight lookup runner",
    jsonb: { legs: { versionColumn: "legs_version" } },
  },
  flight_source_call: {
    class: "server_only",
    removable: false,
    note: "One row per call to the flight source, for its caps; deleted after 7 days",
  },
} as const satisfies Record<string, TableRules>;

export type AppTableName = keyof typeof appSchemaClasses;
