# Whenture: Data Model (draft v0.1)

The next MVP step after the price scrapers. Companion to `whenture-code-stack.md` and `whenture-tech-design.md`.

- **Schema code:** `whenture-schema.ts` (Drizzle, Postgres 18). It type-checks, and its generated SQL applies cleanly to a real Postgres 18: 48 tables, 99 indexes
- **Partitioning notes:** `whenture-price-partitions.sql`
- **Database roles:** `packages/db/sql/roles.sql` (one role per process; tested on Postgres 18)
- **Goal:** excellent performance and room to scale, without making two people's app complicated

## Principles

1. **Everything belongs to a trip or a user.** Trip data carries `trip_id` (even join tables like `booking_traveler`, `cost_share`, `stop_attendance`), and personal data carries `user_id`. That keeps every query to one trip's rows and makes the phone sync rules simple
2. **Two Postgres schemas.** `app` is synced to phones and the web. `prices` is server only (scraped prices, scores, scrape jobs). The split keeps the heavy price data away from the app tables, and makes it easy to move `prices` to its own database later. If a sign-in library that keeps its own tables is chosen later, those go in a third schema, `auth`
3. **Our own user identity.** `app_user` (UUID v7) is what every table references. `user_identity` maps each sign-in method's `(issuer, subject)` to it, so the sign-in provider can change, and one person can use Apple, Google and email, without touching app data
4. **IDs are UUID v7**, created on the device so phones can add things offline. The server default uses Postgres 18's built-in `uuidv7()`. Time-ordered IDs also keep indexes tidy as data grows
5. **Money** is a whole number in the currency's smallest unit (yen has none, pesos have two), plus an ISO currency code. **Plan times** are local date + local time + IANA time zone. **Real moments** (flights, events) are timestamps with a time zone
6. **Calculated, not stored.** Estimates, day timelines and day-fit come from shared code (TypeScript on the server, the Swift copy on the phone). The only stored derived values are `trip_summary` (one row per trip) and the nightly price scores
7. **JSON with rules.** Every JSONB column has a version next to it, is checked going in and out (zod in TypeScript, Codable in Swift), and becomes a real column the moment we filter or join on it
8. **Soft delete** (`deleted_at`) on anything a person can remove, for undo, the digest and sync

## Classification of the `app` tables

Every `app` table has a class, kept in `packages/db/src/schema-classes.ts` and checked against the migrated database by `packages/db/test/schema-rules.test.ts`. A new table, or a rule that stops holding, fails the test.

The class says what a row belongs to. Whether it is synced is a separate fact, stated under "Not synced" below.

- **root:** the trip and the user themselves
- **trip:** scoped to one trip. `trip_id` NOT NULL and an index that starts with it, join tables included. A child row (`booking_traveler`, `cost_share`, `stop_attendance`) also cannot carry a different trip from its parent: a composite foreign key on `(parent_id, trip_id)` enforces it
- **personal:** scoped to one user. `user_id` NOT NULL
- **mixed:** reachable by trip and by user. `notification` has `user_id` NOT NULL and a nullable `trip_id`. `document` has a nullable `trip_id` and a nullable `owner_user_id`
- **server_only:** shared reference data and server-managed records, which may be scoped to a user or a trip, and are never synced
- **Sync is separate from class.** For example `estimate_snapshot` is `trip` by scope (it has a `trip_id` and the index) but is not synced
- **Removable** means a person can remove it, so it has a nullable `deleted_at`. A written exception exempts only the column and rule it names. Two exist: `trip_member` and `booking_traveler` are removed by deleting the row, for the reasons in the table
- Passports and visas are always `sensitive`: a check constraint on `document` rejects a normal one

| Table | Class | Removable | JSONB versions, money currencies and notes |
| ----- | ----- | --------- | ------------------------------------------ |
| `app_user` | root | yes |  |
| `trip` | root | yes |  |
| `trip_member` | trip | yes | Exception (soft_delete, `deleted_at`): Membership is an access grant. A removed member must lose access in every query and sync bucket at once, so the row is hard-deleted rather than soft-deleted. Undo is a re-invite. activity.kind is free text, so a removal can be logged there, but no member-removal entry is defined yet |
| `invite` | trip | no | Ends by expiry or acceptance |
| `trip_city` | trip | yes |  |
| `trip_day` | trip | no | Exists only while a day has a theme, notes or an override; clearing deletes the row |
| `stop` | trip | yes | JSONB `place_snapshot` has `place_snapshot_version`. JSONB `cost_input` has `cost_input_version` |
| `leg` | trip | no | Derived travel between two stops; recalculated or deleted with its stops. JSONB `options` has `options_version` |
| `stop_attendance` | trip | no | Written only when someone skips; un-skipping deletes the row |
| `suggestion` | trip | no | Withdrawn through its status, never removed. JSONB `ops` has `schema_version` |
| `comment` | trip | yes |  |
| `activity` | trip | no | Append-only log. JSONB `ops` has `schema_version`. JSONB `inverse_ops` has `schema_version` |
| `booking` | trip | yes | JSONB `details` has `details_version` |
| `booking_traveler` | trip | yes | Exception (soft_delete, `deleted_at`): A join row with no content of its own. Removing a traveler from a booking deletes the row; the parent booking is soft-deletable and holds the booking itself |
| `flight_segment` | trip | yes | JSONB `live_status` has `live_status_version` |
| `cost_item` | trip | yes | `amount_minor` in `currency`. `charged_php_minor` is always PHP |
| `cost_share` | trip | no | Join table; shares are replaced with their cost item. `share_minor` in cost_item.currency |
| `estimate_snapshot` | trip | no | Immutable saved copy. JSONB `lines` has `schema_version`. `total_minor` in `currency` |
| `budget` | trip | no | One row per trip, replaced when the budget changes. `amount_minor` in `currency` |
| `trip_summary` | trip | no | Derived; rebuilt, never removed by a person. `estimate_total_minor` in `currency`. `actual_total_minor` in `currency` |
| `checklist_item` | trip | yes |  |
| `price_watch` | trip | yes | JSONB `params` has `params_version` |
| `user_settings` | personal | no | One row per user, edited in place |
| `preference` | personal | yes | JSONB `value` has `schema_version` |
| `visit` | personal | no | History; never removed by a person |
| `visit_count` | personal | no | Derived counter |
| `document` | mixed | yes |  |
| `notification` | mixed | no | Read state lives on the row (read_at). JSONB `payload` has `payload_version` |
| `user_identity` | server_only | no |  |
| `auth_session` | server_only | no | Browser sessions, stored as a hash; deleted by sign-out, and expired ones during a sign-in |
| `idempotency_key` | server_only | no | Deleted by a worker job after 24 hours. JSONB `response` has no version: A stored HTTP response replayed verbatim to a retried request; it lives 24 hours, is never synced and is never read by another version of the code |
| `place` | server_only | no | Shared reference data; stops carry their own snapshot. JSONB `details` has `details_version`. `typical_price_minor` in `typical_price_currency` |
| `place_provider_ref` | server_only | no |  |
| `fx_rate` | server_only | no | Append-only history of rates |
| `inbound_message` | server_only | no | Raw mail record; kept as the audit trail. JSONB `parsed` has `parsed_version` |
| `place_lookup` | server_only | no | Queued place searches and detail fetches; deleted by the place lookup runner after 24 hours. JSONB `results` has `results_version` |
| `flight_lookup` | server_only | no | Queued flight lookups by number and date; served for 7 days, then deleted by the flight lookup runner. `attribution` and `attribution_url` are the source's line and its link address at the time of the answer. JSONB `legs` has `legs_version` |
| `flight_source_call` | server_only | no | One row per call to the flight source, counted by its daily and weekly caps; deleted after 7 days |

## Tables at a glance

### `app` (synced)

| Area          | Tables                                                                              | Notes                                                                                                                                                                                                                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| People        | `app_user`, `user_identity` and `auth_session` (both not synced), `user_settings`, `preference` | `app_user` holds the email, so it stays on the server; other members' names travel on `trip_member.display_name`. Settings hold what the maths uses (pace, food style, hotel class, preferred airlines, earliest wake-up, currency cushion, appearance). Preferences are one row each, with where they came from |
| Trips         | `trip`, `trip_member`, `invite`, `trip_city`, `trip_day`                            | `trip.version` goes up with every applied change. Days come from the trip dates; `trip_day` only exists for a theme, notes or an override. `trip_city` gives time zones and cost by destination                                                                                                                  |
| Places        | `place`, `place_provider_ref`, `visit`, `visit_count`                               | Our own place IDs, with each provider's ID kept separately. `visit_count` is kept up to date on every new visit, so "3rd visit" never needs counting on screen                                                                                                                                                   |
| Plan          | `stop`, `leg`, `stop_attendance`                                                    | Stops are ordered with sortable string keys. `stop.place_snapshot` copies the place details the phone needs. `leg` is the travel between two stops, with every mode's estimate and when it was estimated for. Attendance rows exist only for people skipping                                                     |
| Collaboration | `suggestion`, `comment`, `activity`                                                 | Suggestions and edits use the same change types; `activity` stores each applied change and its reverse                                                                                                                                                                                                           |
| Bookings      | `inbound_message`, `booking`, `booking_traveler`, `flight_segment`, `document`      | One row per reservation, flights of a connecting or return ticket included: its title, parts with printed local times, price, paid and note are in `booking.details`, checked by one zod schema. `stop.booking_id` is the only link to the plan. Raw emails and files live in file storage; rows hold what was read from them. `document` holds up to 10 live files per booking, a PDF, JPEG or PNG each; one condition in `packages/db/src/queries/trip.ts` says which rows count (ADR 0005). `flight_segment` and `booking_traveler` are not written yet (ADR 0002). `flight_segment` has its own index for "flights in the next 48 hours" |
| Money         | `fx_rate`, `cost_item`, `cost_share`, `estimate_snapshot`, `budget`, `trip_summary` | Real money only in `cost_item`, linked to the estimate it replaces by `estimate_key`, or through its booking (see Costs below). Saved estimate copies for the budget and for estimate versus actual                                                                                                              |
| Prep          | `checklist_item`, `price_watch`, `notification`                                     | Checklist items generated from rules are unique per trip and rule, so re-running the rules never duplicates them                                                                                                                                                                                                 |
| Plumbing      | `idempotency_key` (not synced)                                                      | Every write carries an Idempotency-Key; a retried upload returns the stored response instead of applying twice. Cleared after 24 hours                                                                                                                                                                           |

### `prices` (server only)

| Tables                                                                        | Notes                                                                                                                                  |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `destination`, `season_note`                                                  | Curated seasons and holidays, with sources and when they were reviewed                                                                 |
| `watch_route`, `watch_hotel_area`, `scrape_job`, `scrape_run`, `source_state` | The watchlist, the scraper's job queue (priority, dedupe key) and run log including peak memory per run, and back-off state per source |
| `flight_price_obs`, `hotel_price_obs`                                         | Every observed price. **Partitioned by month**                                                                                         |
| `flight_price_latest`                                                         | One row per route, cabin, fare type and date. What the month view reads                                                                |
| `flight_itinerary_obs`                                                        | Exact-date checks for planned trips, including Google's "typical price" range                                                          |
| `route_month_stats`, `window_score`                                           | Rebuilt nightly by the Python analytics job. What the year view reads: 12 rows per destination                                         |
| `scores_version`                                                              | Bumped when a nightly run finishes, so the API drops cached scores and changes ETags                                                   |

## The two key designs

**Suggestions** store a list of changes (`add_stop`, `remove_stop`, `replace_stop`, `update_stop`, `move_stop`, `set_leg_mode`, `set_day`), each with the values it was based on. The same change types record admin edits in `activity` with their reverse, which gives undo, the digest and partial accepts from one engine. A suggestion goes stale only if the fields it touches changed.

**Costs:** estimates are calculated from the plan, keyed by `estimate_key` (`flights`, `hotel:tokyo`, `stop:<id>`, `leg:<from>-<to>`, `fee:visa`). Real money goes in `cost_item`, and the calculation skips any key that has a booked or paid actual. A live, confirmed booking with a price has exactly one live `cost_item` (source `booking`, `source_id` the booking's id, no `estimate_key`), which replaces the estimate of every live stop linked to the booking. When the booking stops counting, that row is soft-deleted and the estimates come back; counting again revives the same row. A T&T transaction that matches an existing booking (amount, merchant, date) fills in the actual peso amount instead of adding a second cost.

## Phone sync rules (PowerSync)

The sync rules live in `packages/db/sync/sync-rules.yaml`, the only copy. In short, PowerSync syncs trip data by membership, personal data by ownership, and document metadata according to the document access rules:

- **Trip data by membership:** the `my_trips` bucket gives each member every trip they belong to, with its plan, bookings, costs and checklist
- **Personal data by ownership:** the `me` bucket gives each person only their own settings, preferences, visit counts, notifications and personal documents
- **Document metadata according to the document access rules:** trip-shared normal documents go to every member, sensitive documents (passports and visas always) to the owner and `SENSITIVE_DOCUMENT_ROLES` (`my_admin_trips`), and file contents never sync
- **Every query names its columns,** so a new column syncs only once it is added on purpose. `packages/db/sync/inventory.ts` lists every `app` table as synced (with its buckets and columns) or not synced (with the reason), and `packages/db/test/sync-rules.test.ts` checks the rules against the catalog, the inventory and the permission policy
- PowerSync's sync rules pick rows by a parameter and can't join tables, which is why trip-level tables all carry `trip_id`, and stops carry `place_snapshot`
- **Writes never go straight to the database:** the phone's upload queue calls the API, which checks roles and applies changes through the shared change engine
- **Not synced:** everything in `prices`, and the `app` tables marked not synced in the inventory. The app asks the API for these when online, and caches what it needs
- The `powersync` publication (migration `0002_powersync_publication`) and the `whenture_powersync` role (`packages/db/sql/roles.sql`) cover exactly the synced tables

## Performance targets

| Path                                                             | Target                     | Measured on a test database*                  |
| ---------------------------------------------------------------- | -------------------------- | --------------------------------------------- |
| Opening the itinerary on the phone                               | One frame (16 ms), offline | Runs on the phone's own copy                  |
| Recalculating a day after an edit (Swift)                        | Under 16 ms                | Loop over about 100 stops and legs            |
| Itinerary for one trip on the server (50,000 stops in the table) | Under 5 ms database time   | **0.17 ms**                                   |
| Cost by category for one trip                                    | Under 5 ms                 | **0.14 ms**                                   |
| Bookings of one trip, with their linked stops                    | Under 5 ms                 | **0.13 ms**                                   |
| Month view: one month of prices for a route                      | Under 5 ms                 | **0.05 ms**                                   |
| How one date's price has moved (a year of history)               | Under 20 ms                | **about 1 ms** (+3 ms planning)               |
| Nightly month stats for all routes                               | Under 1 s                  | **4 ms**                                      |
| Nightly 30-day percentile per date (about 150,000 rows)          | Under 5 s                  | **0.19 s**                                    |
| API response for a trip read, from Manila                        | p95 under 150 ms           | Measure on the chosen host (Singapore region) |
| API handler time, excluding network                              | p95 under 10 ms            | Budget enforced in CI (code stack, section 5) |
| Accepting a suggestion end to end                                | p95 under 300 ms           | Measure once the API exists                   |
| First sync of a trip on 4G                                       | Under 2 s                  | Measure in the PowerSync spike                |

*Postgres 18 with 1,022,000 flight price observations across monthly partitions (about a year at the MVP watchlist), 1,000 trips with 50 stops, 30 costs and 10 bookings each, warm cache. Real numbers on a hosted database will add network time but should keep the same shape.

**What the test showed:**

- **Every read path uses its index.** Database time is a rounding error next to network time, so speed depends on how many round trips a screen needs and on the database being warm, not on queries
- **Bound history reads by date:** reads of price history should always limit `observed_at` (e.g. the last 365 days) so Postgres only looks at the partitions that can match
- **Storage:** about a quarter of a GB per million price rows, indexes included. On the home server that's nothing; on a hosted free tier (typically 0.5 to 1 GB) expect to outgrow it around the end of year one. Then pay for storage, or archive older months to Parquet in file storage
- **The only slow query** (190 ms) is a nightly batch job, and that's fine

## Scaling path (only when needed)

1. **Now:** indexes by trip and user, a connection pool, precomputed price scores, partitioned price history, ETags on price data. Phase 0 runs on Postgres in Docker on the home server
2. **When the app ships:** the database host is chosen (Singapore region, always on, no cold starts), with a pooler in front (PgBouncer or the host's own)
3. **More users:** cache year-view scores through the `Cache` port (in-process first, Redis or Valkey later), rate limits per user on the API
4. **Heavy analytics:** a read replica for nightly jobs and notebooks, so they never slow the app
5. **Lots of price history:** archive old months to Parquet in file storage and query them with DuckDB; the `prices` schema can move to its own database without touching the app
6. **Many trips per user:** PowerSync's sync rules can narrow to active and upcoming trips, with past trips loaded on demand

## Migrations and setup notes

- **Postgres 18 on any host** (needed for `uuidv7()`). Phase 0: Docker on the home server; confirm the chosen host offers 18
- **Sign-in:** the API resolves `(issuer, subject)` from a verified token to `app_user.id`. A sign-in creates neither row: an identity we do not know is refused, and travelers are added by us. A browser then holds our own session: `auth_session` stores its SHA-256 and points at the identity, so deleting an identity ends its sessions (`docs/adr/0004-server-side-sign-in.md`). A sign-in library with its own tables, if chosen, gets the `auth` schema and links through `user_identity`
- **Roles:** run `packages/db/sql/roles.sql` after the first migration; each process logs in as its own user
- **Partitioned tables:** edit the first generated migration by hand (see `whenture-price-partitions.sql`); the scheduler creates partitions three months ahead
- **PowerSync** needs logical replication turned on at the host and a read-only replication user
- **Defense in depth (optional):** Postgres row-level security on `app` tables keyed to `trip_member`, as a backstop to the API's permission checks

## Keeping it fast as it grows

- A **seed script** (realistic trips plus a year of prices) lives in `packages/db` and runs in CI
- **Query budgets in CI:** each main path above runs under `EXPLAIN ANALYZE` against the seeded database. The build fails if a path stops using its index or goes over its time budget
- **Production watch:** `pg_stat_statements` for slow queries and the API's request timings by route (OpenTelemetry), with an alert when p95 drifts
