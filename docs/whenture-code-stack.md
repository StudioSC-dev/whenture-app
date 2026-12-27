# Whenture: Code Stack (v1)

The in-code technology decisions: languages, frameworks, libraries, repo layout and the rules that keep the codebase provider-agnostic and fast. Hosting and service providers (database host, sign-in provider, email, file storage, places data) are **decided later** and plug in behind the interfaces described here.

Companion docs: `travel-app-concept.md` (product), `whenture-tech-design.md` (platform and features), `whenture-data-model.md` + `whenture-schema.ts` (database).

**Status labels**

- **Decided:** agreed by the project owner
- **Default:** the pick to scaffold with; not debated yet, so change it freely before that part is built

---

## 0. Two rules above everything else

1. **Provider-agnostic.** Commit to open standards, not vendors: Postgres, the S3 API, the Web Fetch API (`Request`/`Response`), OpenAPI, OpenID Connect and JWT, OpenTelemetry, SMTP and MIME, APNs and Web Push. Anything vendor-specific sits behind an interface (a "port") with one adapter per vendor. **Decided**
2. **Fast, responsive and lightweight.** The backend crunches a lot of price data, so speed is designed in, not tuned later: heavy work happens off the request path, each screen is one small read of precomputed rows, and every main path has a time budget that CI enforces. See section 5. **Decided**

---

## 1. Ports and adapters (Decided)

Business code never imports a vendor SDK. It depends on a small interface in `packages/ports`, and the app's **composition root** (`createApp(deps)` in the API, `createWorker(deps)` in the worker) chooses the adapter from config. Every port ships with an in-memory **fake** used by tests, so tests never need a network or an account.

| Port            | Job                                                 | Standard it speaks        | First adapter (dev and Phase 0)     | Candidates later                                                   |
| --------------- | --------------------------------------------------- | ------------------------- | ----------------------------------- | ------------------------------------------------------------------ |
| `Db`            | All app and price data                              | Postgres wire protocol    | Postgres 18 in Docker               | Neon, Supabase, RDS, home server                                   |
| `BlobStore`     | Raw scrape responses, documents, uploads, map tiles | S3 API                    | Local filesystem (home server disk) | R2, S3, MinIO, Supabase Storage                                    |
| `JobQueue`      | Background jobs and schedules                       | (Postgres)                | pg-boss on the same Postgres        | Same, or a hosted queue                                            |
| `Identity`      | Verify sign-in tokens, map them to our user         | OpenID Connect, JWT, JWKS | Dev issuer (local keys)             | Better Auth, Clerk, Auth0, WorkOS, Supabase Auth, Zitadel, our own |
| `SignIn`        | Run a browser sign-in: start it, finish it          | OpenID Connect, PKCE      | `oidc-sign-in` (any issuer)         | Same                                                               |
| `Mailer`        | Send sign-in links, invites, digests                | SMTP (MIME)               | Mailpit (local inbox) over SMTP     | Resend, Postmark, SES, Cloudflare Email Sending                    |
| `InboundMail`   | Receive forwarded bookings                          | Raw MIME (RFC 5322)       | Upload a `.eml` file                | Cloudflare Email Routing, SES inbound, Postmark inbound            |
| `Push`          | Phone and browser notifications                     | APNs (HTTP/2), Web Push   | Log to console                      | Direct APNs and Web Push (no middleman needed)                     |
| `Notifier`      | Ops alerts to the owner                                 | HTTP                      | ntfy (self-hosted)                  | Email, Pushover                                                    |
| `Llm`           | Booking parsing, prompts                            | JSON schema output        | Fake that returns fixtures          | An LLM API                                                       |
| `Routing`       | Travel times for a given day and hour               | (none)                    | Fixtures                            | Google Routes API, others                                          |
| `Places`        | Place search and details                            | (none)                    | Fixtures                            | Open: see tech design section 7                                    |
| `FlightStatus`  | Live flight status                                  | (none)                    | Fixtures                            | AeroDataBox, FlightAware                                           |
| `Fx`            | Exchange rates                                      | (none)                    | Fixtures                            | T&T's API, Frankfurter fallback                                    |
| `Analytics`     | Product events                                      | (none)                    | Log                                 | PostHog (self-hostable)                                            |
| `ErrorReporter` | Crashes and exceptions                              | (none)                    | Log                                 | Sentry (self-hostable)                                             |
| `Cache`         | Hot reads that outlive one request                  | (none)                    | In-process LRU                      | Redis or Valkey, Cloudflare KV                                     |

Rules:

- **One real adapter at a time.** Write the second adapter only when switching. Interfaces stay small (3 to 6 methods).
- **Capability flags, not vendor checks.** If an adapter can't do something (for example, signed upload URLs), the port says so with a flag; business code never asks "is this R2?".
- **Config picks adapters** through environment variables validated at startup with zod (`BLOB_STORE=fs|s3`, `S3_ENDPOINT=…`). A missing or bad variable stops the process at boot, not mid-request.
- **Sync engine and sign-in UI are the two exceptions** that touch the apps directly (PowerSync's client SDKs; Apple's sign-in sheet). Both stay behind a client-side interface (`SyncEngine` in Swift and TypeScript; `AuthClient` in Swift).

---

## 2. Languages and runtimes

| Language                                           | Owns                                                                                           | Runtime                                               | Status  |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------- |
| **TypeScript**                                     | API, background worker, scrapers, web app, shared rules (`packages/core`)                      | **Node 24 LTS** for everything TypeScript (see below) | Decided |
| **Swift 6**                                        | iOS app (and iPad later)                                                                       | Xcode, Swift Package Manager                          | Decided |
| **Python 3.13** (match T&T's version if different) | Price analytics: stats, scores, later forecasts and seat-sale detection; exploration notebooks | CPython in Docker                                     | Decided |
| **SQL**                                            | Set-based crunching inside Postgres                                                            | Postgres 18                                           | Decided |

**Who does what:** TypeScript collects (scrapers) and serves (API, worker, web). Python analyzes. Swift displays and works offline. **Postgres is the contract between them:** Python reads observations and writes score tables; the API reads those tables. Nothing calls Python over HTTP, so either side can change without breaking the other.

**Why the API is TypeScript, not Python:** the web app (also the Android route, as a PWA) shares the estimate engine, permissions and types with the API. A Python API would mean a third copy of those rules (Python, Swift, TypeScript). Sign-in did not decide this: under the agnostic rule, any OpenID Connect provider works with any language.

**Node, not Bun (Decided 17 Nov).** Bun measured faster and lighter (appendix: about 1.6 times the requests and 40% of the memory of Hono on Node), but its support is still limited: OpenTelemetry auto-instrumentation, Sentry, native modules, Playwright and parts of the Node API are partial or unofficial. Choosing it now would narrow our options later. Node 24 LTS runs the API, worker and scraper. The speed gap is closed by design instead (section 5), and Hono's Web-standard code keeps a future move possible without us maintaining it now: no Bun CI job, no Bun-specific code.

**TypeScript settings (Decided):** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `erasableSyntaxOnly` (no enums, namespaces or parameter properties, so Node can run `.ts` directly), `verbatimModuleSyntax`, ESM only.

**Swift settings (Decided):** Swift 6 language mode with strict concurrency, main actor by default for the app target, Swift Package Manager only (no CocoaPods).

---

## 3. Repo and tooling

**One monorepo (Decided).** pnpm workspaces + Turborepo for TypeScript, a uv workspace for Python, the Xcode project with local Swift packages for iOS.

```
apps/
  api/          Hono API (Node 24). Publishes the OpenAPI contract
  worker/       Background jobs on pg-boss: email in, booking parse, notifications,
                price watch, FX refresh, checklist reminders
  scraper/      Playwright price collection (runs on the home server)
  analytics/    Python: nightly stats and scores, later forecasts; notebooks/
  web/          Vite + React PWA
  ios/          Xcode project (SwiftUI app + extensions) and Packages/
packages/
  core/         Shared rules in TypeScript: estimates, day-fit, timelines, FX conversion,
                suggestion apply/undo, permissions, visit counts. Pure functions, no I/O
  contracts/    zod schemas for every API request and response; generates openapi.json
  ports/        Port interfaces + in-memory fakes
  adapters/     One folder per adapter (s3, fs-blob, smtp, apns, web-push, pg-boss,
                llm, posthog, sentry, ntfy, oidc-jwks, ...)
  db/           Drizzle schema, migrations (SQL, committed), seed, query budgets
  fixtures/     Shared test cases (JSON in, JSON out) run by TypeScript, Swift and Python
  emails/       React Email templates
  tokens/       Design tokens to CSS variables and an iOS asset catalog
  config/       Shared tsconfig, Biome config, env schema helpers
infra/
  compose/      Docker Compose for local dev and the home server
                (postgres, mailpit, scraper, analytics, ntfy)
docs/           These docs, the design canvases, ADRs
```

| Tool                               | Choice                                                                | Status                            |
| ---------------------------------- | --------------------------------------------------------------------- | --------------------------------- |
| Versions of Node, pnpm, Python, uv | **mise** (`mise.toml` at the root)                                    | Decided                           |
| Package managers                   | **pnpm** (TypeScript), **uv** (Python), **SwiftPM** (Swift)           | Decided                           |
| Task running and caching           | **Turborepo**                                                         | Decided                           |
| Run TypeScript in dev              | Directly (`node --watch src/main.ts`); no build step while developing | Decided                           |
| Bundle what gets deployed          | **tsdown** (single-file output per app, tree-shaken)                  | Default                           |
| Lint and format, TypeScript        | **Biome** (one fast tool) + `tsc --noEmit` for types                  | Default                           |
| Lint and format, Python            | **ruff** + **pyright**                                                | Default (match T&T if it differs) |
| Lint and format, Swift             | **swift-format** (ships with the toolchain)                           | Default                           |
| Git hooks                          | **lefthook** (format staged files, type check changed packages)       | Default                           |
| Commits                            | Conventional Commits; `chore(infra):` for infrastructure config       | Decided                           |
| Decision records                   | Short ADRs in `docs/adr/`, each with what was rejected and why        | Decided                           |

---

## 4. Backend API

**Framework: Hono (Decided).** Chosen on measured performance (appendix), not familiarity: lightest memory, fastest start, top-tier throughput, and built on the Web Fetch API, so the same code isn't tied to one runtime or host. Its routing and middleware are Express-shaped, so Express experience carries over directly.

**Layout (Default):**

```
apps/api/src/
  main.ts                 reads env, builds adapters, calls createApp(deps), listens
  app.ts                  createApp(deps): middleware + feature routers. No globals. ETag (weak) is set here
  env.ts                  validated API environment
  problem.ts  types.ts  shutdown.ts
  middleware/             request-id, auth (verify JWT), errors, compression, logging, timing
  features/
    prices/  routes.ts (OpenAPI route definitions) · handlers.ts · service.ts · queries.ts
    (later: trips/ plan/ suggestions/ bookings/ documents/ sync/ me/, same four files each)
```

- **Handlers are thin:** parse (already validated by the route schema), call a service, return.
- **Services** hold the logic and call `packages/core` for rules and `queries.ts` for data. They receive ports through `deps`, never import adapters.
- **Contract first:** routes are declared with `@hono/zod-openapi` using schemas from `packages/contracts`, so validation, types and `openapi.json` come from one source.

**API conventions (Default):**

- Versioned paths (`/v1/...`), JSON only, money as integer minor units + currency, dates as ISO strings with explicit time zones
- **Errors** as RFC 9457 `application/problem+json` with a stable `code`
- **Idempotency-Key** header required on every write. The phone's offline upload queue retries, so a write applied twice must have no extra effect. Keys stored for 24 hours in an `idempotency_key` table
- **Cursor pagination** (by UUID v7, which is time-ordered) for lists
- **One endpoint per screen** where it saves round trips: `GET /v1/year?from=2026-12` returns the 12 month cards in one response
- **Conditional requests:** price and score responses carry `ETag` and `Cache-Control: private, max-age=300`; repeat visits get `304 Not Modified`
- **Compression:** gzip or brotli for responses over 1 KB
- **Auth middleware** verifies the bearer JWT with `jose` against the issuer's JWKS (cached), then resolves `(issuer, subject)` to our `app_user.id`
- **Permissions** checked in services through `packages/core/permissions` (the same rules the sync layer relies on)

---

## 5. Performance by design (Decided)

**Where the crunching happens.** Measured on 1 million price rows (about a year of MVP data), percentiles per departure date take 11 to 50 ms in any of the candidate languages. So speed comes from _where_ work runs, not which language:

| Work                                                             | Where                                                             | Why                                                                                           |
| ---------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Stats over price history (medians, percentiles, indexes, scores) | **Nightly**: Python (polars, DuckDB) or set-based SQL in Postgres | Results land in small tables (`route_month_stats`, `window_score`, `flight_price_latest.p25`) |
| Year view, month view, price checks                              | **API reads precomputed rows**                                    | Year view is 12 rows; month view about 31                                                     |
| Itinerary edits, day timelines, cost totals                      | **On the phone** (Swift, offline)                                 | The server isn't on this path at all                                                          |
| Booking parsing, LLM prompts, travel-time refresh                | **Worker jobs**                                                   | Never inside a request                                                                        |

**Rules for the request path:**

1. **One query per screen** where possible; never N+1. Joins and aggregates happen in SQL, not by loading rows into TypeScript
2. **Never pull a large table into the API.** If a request needs more than a few thousand rows, it's a nightly job or a SQL aggregate
3. **Protect the event loop:** any TypeScript computation expected to exceed about 20 ms moves to a worker thread or a job
4. **Prepared statements and a connection pool** (postgres.js), sized for the host; pooled through PgBouncer or the host's pooler when that's chosen
5. **Cache what changes daily:** ETags plus a short in-process cache for score tables, invalidated when the nightly job finishes (it bumps a `scores_version` row)
6. **Bound history reads by date** so Postgres only scans the matching monthly partitions
7. **Lean payloads:** only the fields the screen uses; no nested objects the client doesn't render
8. **Stay warm and close:** an always-on process in a Singapore region, so no cold starts on the user's path (provider decision later)
9. **One read may wait:** a poll of an unfinished place search waits for the lookup runner, for at most 2 seconds and with no database connection held, so a host that gives CPU only during requests still finishes the search. The provider is still called outside the request, and no other request waits for a lookup (see the place lookups record in `docs/adr/`)

**Budgets enforced in CI:**

| Path                                                                   | Budget                                                                               |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Database time per main query (seeded test DB, `EXPLAIN ANALYZE`)       | Per query, as in `whenture-data-model.md`; fails if an index stops being used        |
| Trip itinerary query (Q5) and trip cost by category and currency query (Q6), `tripItinerary` and `tripCostByCategory` in `packages/db`, one seeded trip, `EXPLAIN ANALYZE` | Median execution under 5 ms each (`BUDGET_ITINERARY_QUERY_MS`, `BUDGET_COST_QUERY_MS`); each also fails when its plan has no index starting with `trip_id` or scans the table sequentially |
| API handler time, excluding network (year view, month view, trip read) | Month view and trip read: p95 under 10 ms. Year view: p95 under 25 ms at the 50-destination test size, because the seeded year response is about 152 KB (50 destinations x 12 months x 3 reasons, about ten times today's watchlist), measured 9 to 10 ms on a quiet machine and up to 19 ms under load, and responses are cached for five minutes with an ETag, so this is not user-visible (decided 17 Nov 2026). Measured on the CI runner: the built server, sequential requests on loopback against a seeded database, each timed by its `Server-Timing: app;dur=` header |
| Trip list query, `tripsForUser` in `packages/db`, the perf user's first page (51 rows), `EXPLAIN ANALYZE` | Median execution under 5 ms (`BUDGET_TRIP_LIST_QUERY_MS`); also fails when its plan reads `trip_member` without an index starting with `user_id`, or scans `trip` or `trip_member` sequentially |
| Trip bookings query, `tripBookings` in `packages/db`: the whole statement `GET /v1/trips/{tripId}/bookings` runs, for one seeded trip with 10 bookings, each linked to one stop, `EXPLAIN ANALYZE` | Median execution under 5 ms (`BUDGET_BOOKINGS_QUERY_MS`); also fails when a plan reads `booking` without an index starting with `trip_id` or scans it sequentially |
| Trip API handler time (`GET /v1/trips`, `GET /v1/trips/{tripId}`, and `POST /v1/trips/{tripId}/changes` with one `stop.update`), measured the same way as the year and month views | Trip list and trip read: p95 under 10 ms (`BUDGET_TRIP_LIST_HANDLER_P95_MS`, `BUDGET_TRIP_HANDLER_P95_MS`). Trip write: p95 under 20 ms (`BUDGET_TRIP_WRITE_HANDLER_P95_MS`) |
| API process memory at idle                                             | Under 128 MB (RSS). 80 MB is not reachable with this stack: bare Node 24 is about 43 MB, the runtime libraries alone reach about 83 MB, and the built API with drizzle-orm bundled idles at about 102 MB (decided 17 Nov 2026) |
| API cold start to first response                                       | Under 300 ms                                                                         |
| Nightly analytics run at MVP scale                                     | Under 60 s end to end                                                                |
| Phone: recalculate a day after an edit                                 | Under 16 ms (one frame)                                                              |

On the shared GitHub runner only, the cold start limit is 450 ms and the year view handler p95 limit is 40 ms (set as `BUDGET_COLD_START_MS` and `BUDGET_YEAR_HANDLER_P95_MS` in the `budgets` job), because five runs measured cold start 226 to 324 ms and year view p95 15.4 to 27.9 ms on that runner; the limits above stay the targets on the home server (decided 17 Nov 2026).

---

## 6. Data access (Decided unless marked)

- **Postgres 18** everywhere (dev, CI, production), for `uuidv7()` and current planner improvements
- **Drizzle ORM** for TypeScript queries and schema; **drizzle-kit** generates SQL migrations that are **committed and reviewed** (hand-edited for partitions; see `whenture-price-partitions.sql`)
- **Driver: postgres.js** (Default): fast, small, no native build step
- **Hot queries** written with Drizzle's query builder or `sql` templates and kept in each feature's `queries.ts`, so the CI query budgets can import and run them
- **Python** reads with **psycopg 3** (or polars `read_database`) and writes results with `COPY` into a staging table, then one `INSERT ... ON CONFLICT` swap in a transaction, so the API never sees half-written scores
- **Database roles:** `app_api` (app schema read/write, prices read), `scraper` (prices observations and jobs only), `analytics` (prices read, score tables write), `notebook` (read only). Each process gets only its role
- **Migrations run once per deploy** from CI or a one-off container, never at app startup

---

## 7. Contracts and code generation (Decided)

| Source of truth            | Generates                                      | Used by                                                                                                     |
| -------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `packages/contracts` (zod) | `openapi.json` (OpenAPI 3.1)                   | Swift client (Apple's **swift-openapi-generator**), web client (**openapi-typescript** + **openapi-fetch**) |
| `packages/db` (Drizzle)    | PowerSync client schema (TypeScript and Swift) | Web and iOS local databases                                                                                 |
| `packages/tokens`          | CSS variables, iOS asset catalog color sets    | Web and iOS theming (light and dark)                                                                        |
| `packages/fixtures` (JSON) | Nothing; read directly by each test suite      | Vitest, Swift Testing, pytest                                                                               |

- **Breaking-change check:** the `contract` job in `.github/workflows/ci.yml` runs a pinned oasdiff through `scripts/contract-check.sh`, comparing `openapi.json` in GitHub's merge commit for a pull request with the target branch tip (its first parent), and a run started by hand on `main` with its first parent, and fails on any change oasdiff classes as breaking at error level. `pnpm contract:check` runs the same comparison locally against `origin/main`
- Generated code is committed for Swift (Xcode builds stay offline-friendly) and regenerated in CI to check it's current

---

## 8. Sign-in, in code (Decided: agnostic; provider later)

- **Our own user identity.** `app.app_user` (UUID v7) is what every table references. `app.user_identity` maps each sign-in `(issuer, subject)` to it, so a user can have Apple, Google and email at once, and the sign-in provider can change without touching app data
- **Browsers sign in through the API** (cloud profile; `docs/adr/0004-server-side-sign-in.md`). The `SignIn` port starts and finishes a standard OpenID Connect code flow with PKCE and a client secret. The API keeps only the issuer and subject, then sets its own session cookie. The web app never sees a token
- **Bearer tokens are only verified:** `Identity.verify(token)` checks the JWT signature against the issuer's JWKS, plus issuer, audience and expiry, then returns `{ issuer, subject, email }`
- **Browser session:** one opaque `__Host-session` cookie (`HttpOnly`, `SameSite=Lax`), stored as a hash in `app.auth_session`. It ends 30 days after its last renewal, and never later than 180 days after sign-in. A write with it needs our own `Origin`
- **iOS tokens:** short-lived access token (about 15 minutes) and a rotating refresh token, kept in the Keychain
- **Sync token:** the API mints a short-lived JWT for the sync service from a valid session, signed with our own key (PowerSync accepts a custom JWKS)
- **iOS `AuthClient`:** Sign in with Apple and passkeys through Apple's AuthenticationServices; other providers through `ASWebAuthenticationSession` (standard OpenID Connect with PKCE)
- **Dev issuer:** a tiny local issuer with its own keys, so the whole stack runs with no sign-in provider at all
- **Provider candidates** (decided with the other providers): Better Auth inside the API, a hosted service (Clerk, Auth0, WorkOS, Supabase Auth, Cognito), a self-hosted server (Zitadel, Authentik), or our own minimal Apple + passkeys + email link

---

## 9. Background jobs (Default)

- **`apps/worker`** runs **pg-boss** on the same Postgres: queues, retries with backoff, cron schedules, dead letters. No extra infrastructure, and it works on any Postgres host
- Jobs are **idempotent** (safe to run twice) and keyed, so a retry never sends a second notification or double-counts a cost
- **Schedules:** FX refresh, price watch checks after each exact-date scrape, travel-time re-estimates as trips approach, checklist reminders, daily digest, partition creation three months ahead
- **The scraper is separate:** it claims `prices.scrape_job` rows with `SELECT ... FOR UPDATE SKIP LOCKED` over an outbound connection, so nothing has to connect in
- **Analytics** runs as its own container on a timer after the day's scraping window, and bumps `scores_version` when done

---

## 10. Offline sync (Default, confirm in a spike)

- **PowerSync**: Postgres to SQLite on the device, Swift SDK for iOS and web SDK for the PWA. Open source and self-hostable, so it's not a lock-in
- **Reads** come from the local SQLite database through a `SyncEngine` interface in each client
- **Writes** go to the local database and an upload queue, which calls `POST /v1/sync/upload` in batches with idempotency keys. The API applies them through the same services and permission checks as normal requests
- **Spike pass criteria:** first sync of a 50-stop trip under 2 s on 4G, an edit made offline in a subway appears on the other phone within 5 s of reconnecting, and the phone app's memory stays under 150 MB
- **Fallback if it fails:** hand-rolled sync (pull by `updated_at` cursor, push the same upload batches). The admin-approval model leaves very few conflicts to merge

---

## 11. iOS app architecture (Default)

- **SwiftUI** with the **Observation** framework (`@Observable` view models), UIKit only where SwiftUI falls short
- **Thin app target, logic in local packages** (`apps/ios/Packages`):
  - `WhentureCore`: Swift port of the offline rules (timeline, day-fit, cost totals, FX conversion), tested against `packages/fixtures`
  - `WhentureAPI`: generated OpenAPI client plus auth middleware
  - `WhentureData`: `SyncEngine` (PowerSync), repositories that return domain types
  - `WhentureUI`: tokens, shared components (price chips, day timeline, stop card)
  - `Features/*`: Year, Month, Plan, Prep, FlightDay, Settings
- **Navigation:** `NavigationStack` with typed routes; deep links map to the same routes
- **Dependencies:** passed in through initializers and the SwiftUI environment. No third-party architecture framework (TCA was considered; too much ceremony while learning Swift)
- **Tests:** Swift Testing for packages, XCUITest for a few key flows
- **Project file:** Xcode's synchronized folders to keep the project file small and merge-friendly; no XcodeGen or Tuist unless that becomes painful

---

## 12. Web app (Default)

- **Vite + React 19 + TanStack Router + TanStack Query**, TypeScript strict
- **Styling:** Tailwind CSS v4 with its theme mapped to the token CSS variables (so light and dark, corners, shadows, type and motion come from `packages/tokens`)
- **Accessible building blocks:** shadcn/ui components in the `aria-nova` style, copied into `apps/web/src/components/ui/` and built on React Aria Components (`docs/adr/0008-component-library.md`). Edits to a generated file are listed in `docs/design/README.md`
- **Icons:** Phosphor (`@phosphor-icons/react`)
- **Typeface:** IBM Plex Sans 400, 500 and 600, Latin and Latin Extended, from the app's own origin (`@fontsource/ibm-plex-sans`)
- **API client:** openapi-fetch, typed from `openapi.json`; TanStack Query for caching and retries
- **Offline and PWA:** vite-plugin-pwa (service worker, install prompt); PowerSync web SDK for the current trip's data
- **Forms:** TanStack Form with zod schemas from `packages/contracts`
- **Dates and time zones:** Temporal (through `temporal-polyfill` until runtimes ship it), shared with `packages/core`

---

## 13. Python analytics (Decided: production Python from day one)

```
apps/analytics/
  pyproject.toml          uv-managed; Python 3.13
  src/whenture_analytics/
    __main__.py           `python -m whenture_analytics nightly`
    db.py                 connection, advisory lock 4242 (exclusive)
    jobs/                 refresh_p25.py, month_stats.py, window_scores.py
    models.py             typed rows (pydantic), checked against the live schema
    finish.py             bumps scores_version
    scoring/              (from week 6) price index, trip-total index, curated adjustments, reasons
  tests/                  pytest, including packages/fixtures cases and a seeded-DB run
  notebooks/              Jupyter exploration with polars + DuckDB, using the read-only role
  Dockerfile
```

- **Libraries:** polars, DuckDB, psycopg 3, pydantic, pytest, ruff, pyright (match T&T's choices where they differ)
- **Phase 0 job list:** refresh `flight_price_latest.p25`, rebuild `route_month_stats`, compute `window_score` with reasons. Heavy aggregates can stay as SQL that the job runs; Python handles weighting, curated adjustments and reason text
- **Later:** fare-dip forecasting and best-time-to-book, seasonality, anomaly and seat-sale detection, Parquet archives of old partitions queried with DuckDB
- **Typed rows** are checked against the live schema in CI (a test reads `information_schema` on the seeded database), so Drizzle and Python can't drift silently
- **Runs** as a container on the home server first, after the scraping window

---

## 14. Testing and quality (Default)

| Layer                           | Tool                                                                                          |
| ------------------------------- | --------------------------------------------------------------------------------------------- |
| TypeScript unit and integration | **Vitest**; integration tests against **Postgres 18 in Docker** (Testcontainers), seeded      |
| Shared rules                    | `packages/fixtures` cases run by Vitest, Swift Testing and pytest                             |
| API contract                    | oasdiff breaking-change check; schema tests on every route                                    |
| Performance                     | Query budgets (`EXPLAIN ANALYZE`) and API handler time budgets (sequential requests, measured with `Server-Timing: app;dur=`) on the seeded database |
| Scrapers                        | Parser tests on saved raw responses                                                           |
| Web end to end                  | **Playwright** on key flows (sign in, year view, plan, accept suggestion)                     |
| iOS                             | Swift Testing, XCUITest                                                                       |
| Python                          | pytest, plus a seeded-database run of each job                                                |

**CI (GitHub Actions):** lint, types and tests per changed package (Turborepo filters); budgets on the seeded database; iOS build and tests on a macOS runner; container images built for `scraper` and `analytics` (amd64 for the home server).

**When CI runs:** on every pull request, and on `main` only when started by hand (Actions, `ci`, Run workflow, branch `main`), so a merge does not spend minutes on files the pull request already tested. After a merge, the coordinator compares the tree now on `main` with the tree the pull request tested: if they are equal, nothing runs; if they differ, or the merge was made another way, the coordinator starts the full run on `main` by hand and waits for it. Starting it also refreshes the image build cache that pull requests share.

---

## 15. Observability, LLM, email, files and push libraries (Default)

- **Logs:** pino, JSON, with request ID, user and trip IDs hashed
- **Traces and metrics:** OpenTelemetry SDK with OTLP export (send anywhere later). Every request records handler time and database time separately
- **Errors:** Sentry SDKs (iOS, web, Node) behind `ErrorReporter`; Sentry can be self-hosted, so it isn't a lock-in
- **Product analytics:** PostHog SDKs behind `Analytics`; no personal data in events
- **LLM:** an LLM API behind `Llm`; every call has a zod schema for its output, a per-feature model and budget, and is logged with tokens, cost and latency; prompts live in the repo with versions
- **Email out:** React Email renders HTML and text; the `smtp` adapter (Nodemailer) works with any provider, and API adapters can come later
- **Email in:** `postal-mime` parses raw messages; attachments go to `BlobStore`; the `Llm` port extracts fields
- **Files:** `@aws-sdk/client-s3` for any S3-compatible store; the `fs` adapter for the home server and dev; signed URLs where the store supports them (a capability flag), but never for booking files, which go through the API (`docs/adr/0005-booking-files.md`)
- **Push:** APNs over HTTP/2 with token auth, and `web-push` for the PWA, both in `packages/adapters`

---

## 16. Considered and rejected

| Option                                                                              | Rejected because                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **NestJS** (the owner's most-used framework)                                             | Measured: about 40% more memory, 3 to 4 times slower start, no throughput gain over Hono; decorators need a compile step that conflicts with running TypeScript directly; its structure pays off more on teams than for one developer |
| **Express 5** (the owner's other most-used framework)                                    | Measured: about half Hono's throughput, 3 times worse slowest-1% latency, higher peak memory                                                                                                                                          |
| **Fastify**                                                                         | Close second on speed, but Node-only and slower to start; Hono runs on any runtime and has first-class OpenAPI from zod                                                                                                               |
| **Bun as the runtime**                                                              | Faster and lighter in the benchmark, but support is still limited (tracing, error reporting, native modules, Playwright, parts of the Node API), which would narrow options later. Decided 17 Nov                                     |
| **Go for the API**                                                                  | Faster and much lighter than Node here, but not enough to matter at our scale once the request path reads precomputed rows; a Go API would add a third copy of the estimate logic and lose shared types with the web app              |
| **Python for the whole backend** (FastAPI)                                          | A web app that works offline would need the estimate engine in a third language; TypeScript stays the API, Python takes analytics                                                                                                     |
| **Python only later**                                                               | T&T already runs on Python, so the toolchain cost is already paid, and starting the scoring in Python avoids rewriting it when forecasting arrives                                                                                    |
| **Better Auth as a hard requirement**                                               | Not needed: the API speaks standard OpenID Connect itself, so sign-in is a provider decision                                                                                                                                           |
| **Vendor-specific runtimes as the target** (Workers-only APIs, D1, Durable Objects) | Conflicts with the provider-agnostic rule; Workers stays possible because Hono runs there unchanged                                                                                                                                   |
| **Prisma**                                                                          | Heavier runtime, weaker fit for hand-tuned SQL and partitions; Drizzle stays close to SQL                                                                                                                                             |
| **A separate queue service** (SQS, Cloudflare Queues) for now                       | pg-boss on Postgres covers the volume with one less moving part                                                                                                                                                                       |
| **The Composable Architecture (TCA)** for iOS                                       | Too much ceremony while learning Swift; plain SwiftUI + Observation first                                                                                                                                                             |

---

## Appendix: benchmark (16 Nov 2026)

**Setup:** each server pinned to 1 CPU core, load generator (autocannon, 50 connections, 10 s after a 3 s warm-up) on the other core. Same endpoint everywhere: `GET /v1/routes/:route/month/:ym` returning 31 days of prices (about 3.6 KB of JSON). Node 22, Bun 1.4, Go 1.24; Hono 4.13, Fastify 5.12, Express 5.3, NestJS 11.2. Two passes; ranges show both.

| Server                   | Start (ms) | Idle memory (MB) | Peak under load (MB) | Requests per second | p50 / p99 latency (ms) |
| ------------------------ | ---------- | ---------------- | -------------------- | ------------------- | ---------------------- |
| Hono on Bun              | 21*        | 22 to 23         | 38                   | 31,000 to 33,000    | 1 / 3                  |
| Go net/http              | 36 to 41   | 7                | 13                   | 23,400 to 25,000    | 1 to 2 / 5             |
| Hono on Node             | 78 to 115  | 55               | 93 to 94             | 18,500 to 20,500    | 2 / 5                  |
| Fastify                  | 173 to 191 | 64 to 65         | 96 to 97             | 19,800 to 21,900    | 2 / 4 to 5             |
| NestJS (Fastify adapter) | 383 to 386 | 78               | 109                  | 18,000 to 18,400    | 2 / 5                  |
| Express 5                | 116 to 151 | 55 to 56         | 123 to 124           | 9,100               | 4 / 15                 |
| NestJS (Express adapter) | 320 to 463 | 79 to 80         | 167                  | 6,900 to 7,500      | 5 / 18 to 20           |

*Bun's first-ever start was 1.65 s while it built its cache; 21 ms after that.

**Crunching:** p25, median and p75 per route and departure date over 1,000,000 rows (5 routes, 365 dates), best of 4 runs:

| Engine              | Time (ms) |
| ------------------- | --------- |
| Bun (typed arrays)  | 11 to 15  |
| polars (Python)     | 25        |
| Node (typed arrays) | 42 to 53  |
| Go (slices.Sort)    | 48 to 51  |
| DuckDB (Python)     | 50        |

**Caveats:** a 2-core cloud container, not the production host; no database in the request (real endpoints add database and network time, which shrinks the gaps between frameworks). The benchmark scripts are kept in private notes; re-run them on the home server and on the chosen host before switching runtimes.
