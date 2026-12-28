# Whenture

A personal travel app for two people. Its core value is **timing intelligence**: telling us _when_ to go, from flight and hotel prices we collect ourselves, before helping plan the trip. Phase 0 (price collection) runs today; the web app, the API and the analytics are being built on top of it, and a native iOS app is planned. It is built for two users first and designed so more can join trips later.

## What is public and what is not

This repository holds the app: the API, the web app, the scraper framework, the analytics jobs, the database schema and the docs. Two things are kept private:

- **The price data.** The prices the scraper collects are for the two of us only. Nothing public is built on them, and none of them is in this repository.
- **The price source client.** The client that reads a real flight search site, its parser, its request notes and its captured responses stay private, so the site's internals are not published and nobody can point the code at the site from here. The public scraper ships the scheduler, the runner, the storage and a `stub` source that opens no browser and contacts no site, which is what the tests and dry runs use.

All rights reserved. The code is published to be read; no licence is granted to copy, modify or redistribute it. `NOTICE` lists the third-party data the app uses and their licences.

## Architecture

| Part | What it does |
| --- | --- |
| `apps/api` | The TypeScript API (Hono on Node 24). Reads small precomputed tables; never pulls price history into a request |
| `apps/web` | The web app (Vite, React 19, TanStack Router and Query, Tailwind v4 on design tokens, React Aria), installable as a PWA, which is also the Android route |
| `apps/scraper` | Playwright price collection on the home server: a scheduler queues jobs in Postgres, a runner claims them over an outbound connection (`FOR UPDATE SKIP LOCKED`) |
| `apps/analytics` | Python 3.13 nightly jobs (polars, DuckDB, psycopg 3) that turn price history into scores |
| `packages/*` | Shared code: `db` (Drizzle schema, migrations, roles), `contracts` (zod, OpenAPI), `ports` and `adapters` (interfaces and vendor code), `core`, `tokens`, `backup`, `config` |
| `infra/compose/dev.yml` | The development Postgres 18 |
| `docs/` | Design docs, decision records, reference SQL and the screen designs (`docs/README.md` lists them) |

## Stack

| Part | Choice |
| --- | --- |
| API | Hono, TypeScript, Node 24 |
| Worker | pg-boss jobs on Postgres |
| Scraper | Playwright, TypeScript, Node 24, on the home server |
| Analytics | Python 3.13, uv, polars, DuckDB, psycopg 3 |
| Database | Postgres 18, Drizzle ORM + drizzle-kit (SQL migrations committed), postgres.js |
| Contracts | zod in `packages/contracts` to OpenAPI 3.1 to Swift and web clients |
| Web | Vite, React 19, TanStack Router and Query, Tailwind v4 on design tokens, React Aria, PWA |
| iOS | Swift 6, SwiftUI, Observation, local Swift packages, PowerSync Swift SDK, MapLibre |
| Sync | PowerSync (to confirm); writes always go through the API |
| Tooling | mise, pnpm, Turborepo, uv, Biome, ruff, pyright, swift-format, lefthook, GitHub Actions |

## Principles

1. **Provider-agnostic.** Business code depends on interfaces in `packages/ports`; vendor SDKs are imported only inside `packages/adapters`. Standards over vendors: Postgres, S3 API, Web Fetch API, OpenAPI, OpenID Connect and JWT, OpenTelemetry, SMTP and MIME, APNs and Web Push. Hosting is chosen in `docs/adr/0009-hosting.md`; no code assumes a provider
2. **Fast and lightweight.** Heavy crunching runs nightly (Python or set-based SQL) into small precomputed tables. A request reads a few rows, does one query per screen where possible, and never loads a large table into memory. Budgets in CI fail the build when a path gets slow (`docs/whenture-code-stack.md`, section 5)
3. **Timing intelligence first.** Phase 0 is price collection; every day it isn't running is history lost
4. **Offline on the phone.** The phone reads its own SQLite copy; the server is never on the path of editing an itinerary
5. **Explicit decisions.** What was chosen, what was rejected and why goes in `docs/adr/`

## Conventions

- **IDs:** UUID v7 everywhere; clients create their own; server default `uuidv7()`
- **Money:** integer minor units plus ISO currency code. Never floats for money
- **Time:** plans use local date + local time + IANA zone; real moments use `timestamptz`
- **Soft delete** with `deleted_at` on anything a person can remove
- **JSONB** always has a version column next to it and is validated with zod (TS), Codable (Swift) or pydantic (Python); if it's filtered or joined on, it becomes a column
- **TypeScript:** strict, ESM, `erasableSyntaxOnly` (no `enum`, `namespace` or parameter properties; use string unions), no `any`, env validated with zod at startup
- **Writes are idempotent:** every API write carries an `Idempotency-Key`; every job can run twice safely
- **Database roles:** each process logs in with its own role (`packages/db/sql/roles.sql`); the scraper never touches `app`
- **Commits:** Conventional Commits; `chore(infra):` for infrastructure config
- **Writing:** no em-dashes anywhere (docs, comments, commit messages, UI copy)
- **Never:** import a vendor SDK outside `packages/adapters`; call an LLM, a scraper or any slow third party inside an API request (queue a job; booking files are the one bounded exception, `docs/adr/0005-booking-files.md`); pull price history into the API; run migrations at app startup; commit secrets; use CAPTCHA-solving services, log in to scraped sites or raise scraping volume beyond the scraper's pacing; build anything public on scraped prices; put names, emails, passport or booking numbers, or exact locations into analytics events or logs

## Setup

Tools are pinned in `mise.toml`; run everything through mise (`mise exec -- ...`, or activate mise in your shell).

```
mise install
pnpm install
pnpm check
pnpm test
```

Copy `.env.example` to `.env` and fill it from your secret store. Never commit real values. `pnpm test` needs Docker for its Postgres 18 containers.

## Commands

| Command | What it does |
|---|---|
| `mise install` | Installs Node 24, pnpm 10, Python 3.13 and uv |
| `pnpm install` | Installs the TypeScript workspace and the git hooks |
| `pnpm lint` | Biome on TypeScript and JSON |
| `pnpm check` | `tsc --noEmit` in every package |
| `pnpm test` | Vitest in every package (needs Docker for the Postgres 18 containers) |
| `pnpm format` | Biome format, TypeScript and JSON only |
| `docker compose -f infra/compose/dev.yml up -d` | Dev Postgres 18 on `127.0.0.1:${WHENTURE_DEV_PG_PORT:-5433}` |
| `pnpm db:migrate` | Migrations, then `ensure_partitions`, as the owner (`OWNER_DATABASE_URL`) |
| `pnpm db:roles` | Applies `packages/db/sql/roles.sql` |
| `CREATE ROLE powersync_replication LOGIN REPLICATION PASSWORD '<password from your secret store>' IN ROLE whenture_powersync;` | Setup, once per environment, as the owner after `pnpm db:roles`: the PowerSync replication login. The password comes from your secret store and never enters the repo. Needs `wal_level=logical` (the dev compose file sets it) |
| `pnpm --filter @whenture/db db:client-schemas` | Regenerates the PowerSync client schemas (`packages/db/sync/generated/schema.ts` and `Schema.swift`) from the Drizzle schema and `packages/db/sync/inventory.ts`; a test fails if the committed files are stale |
| `pnpm --filter @whenture/backup backup` | Nightly database backup: custom-format `pg_dump` of `app`, `prices` and `drizzle` as the backup login (`BACKUP_DATABASE_URL`) into the backup bucket (`BACKUP_S3_*`), with a manifest, then retention (`BACKUP_KEEP_DAYS`, default 30). Needs PostgreSQL 18 client tools; `PG_DUMP_BIN=packages/backup/pg18/pg_dump` runs them from Docker. See `docs/deploy/backup-restore.md` |
| `pnpm --filter @whenture/backup age-check` | Exits non-zero when the newest verified backup is older than `BACKUP_MAX_AGE_HOURS` (default 26) |
| `pnpm --filter @whenture/backup restore` | Restores the newest verified backup (or `RESTORE_BACKUP_KEY`) into a fresh empty Postgres 18 (`RESTORE_OWNER_DATABASE_URL`): sha256, `pg_restore`, migrations, roles, privilege checks; prints `READY FOR CUTOVER` only at the end |
| `pnpm db:seed` | Watchlist seed (idempotent) |
| `pnpm db:seed-mock` | Dev only: made-up daily economy prices for every watchlist route for the next 12 months, plus placeholder year scores; same guard as `db:reset`; never touches scraped rows; idempotent (`source = 'mock'`, `parser_version = 'mock/1'`) |
| `pnpm db:reset` | Dev only: needs `WHENTURE_ENV=dev` and a localhost URL |
| `pnpm --filter @whenture/db db:generate` | Generates a migration with drizzle-kit after a schema change |
| `pnpm --filter @whenture/scraper dev` | `run` mode from source (scheduler and runner). Needs `SCRAPER_EXACT_WATCHES_FILE`, a JSON file of exact-date watches; a relative path is read from `apps/scraper`, so `./watchlist.example.json` there gives made-up ones; `SCRAPER_SOURCES=stub` for a dry run with no browser |
| `pnpm --filter @whenture/scraper build` | Bundles `dist/main.js` with tsdown |
| `pnpm db:dev-api --subject <subject>` | Dev only: creates the `api_dev` login and a dev user linked to the dev issuer; needs `API_DEV_PASSWORD` and a localhost owner URL |
| `pnpm --filter @whenture/api dev` | API from source with watch (run `dev:keys` first; needs `WHENTURE_ENV=dev` and `OIDC_JWKS_FILE`) |
| `pnpm --filter @whenture/api build` | Bundles `dist/main.js` with tsdown (drizzle-orm bundled in) |
| `node apps/api/dist/migrate.js` | Deploy step (after `pnpm --filter @whenture/api build`; `node dist/migrate.js` in the cloud image): migrations, then `ensure_partitions`, as the owner (`OWNER_DATABASE_URL`); idempotent; exits 1 on failure. The API never runs it at startup |
| `docker build -f apps/api/Dockerfile .` | Cloud image: the API under `WHENTURE_PROFILE=cloud` serving the cloud web build and `/v1` on one origin; the sign-in settings are runtime API variables, not build args (`docs/deploy/cloud-build.md`) |
| `pnpm --filter @whenture/api openapi` | Regenerates `packages/contracts/openapi.json` from the routes; CI fails if it is stale |
| `pnpm --filter @whenture/tokens build` | Regenerates `packages/tokens/dist/tokens.css` from `src/tokens.ts`; CI fails if the committed file is stale |
| `pnpm --filter @whenture/api budgets` | Performance budgets: query time, handler p95 from `Server-Timing`, idle memory, cold start; non-zero exit on failure (needs Docker) |
| `pnpm --filter @whenture/api import-trip --source <name> --file <path> --user <app_user id>` | Imports one file as a trip for that user through the trip change service, in one transaction, as the API login (`API_DATABASE_URL`); the same file again prints `replayed <tripId>` and writes nothing. No source is registered yet (Wanderlog comes with E6) |
| `pnpm --filter @whenture/api dev:keys` | Needs `WHENTURE_ENV=dev`. Creates the local ES256 dev key pair and JWKS in the gitignored `apps/api/.dev/` |
| `pnpm --filter @whenture/api dev:token` | Prints a signed dev bearer token: `--sub <subject> [--email] [--ttl 15m]`; needs `WHENTURE_ENV=dev` |
| `pnpm --filter @whenture/web dev` | Web app on Vite with `/v1` proxied to the API on `127.0.0.1:8787` (`WEB_API_PROXY_TARGET` changes it); sign in by pasting a `dev:token` bearer |
| `pnpm --filter @whenture/web build` | Production build to `apps/web/dist` (service worker and manifest included); `vite preview` serves it with the same `/v1` proxy |
| `pnpm --filter @whenture/web test:e2e` | Playwright (headless Chromium) against `vite preview` of the built app; needs a running API and `E2E_BEARER` |
| `pnpm --filter @whenture/web e2e:local` | Whole end-to-end run: throwaway Postgres 18, migrate, roles, seeds, API, bearer, build, then Playwright (needs Docker) |
| `pnpm --filter @whenture/web e2e:cloud` | Cloud build end to end: throwaway Postgres 18, a local test OIDC issuer, the cloud web builds served by the API under the cloud profile, then the `e2e-cloud/` Playwright scenarios (needs Docker; also part of `pnpm test`) |
| `pnpm contract:check` | Breaking-change check: compares the working-tree `packages/contracts/openapi.json` with the one at the local `origin/main` using the pinned oasdiff (installed under `~/.cache/whenture/oasdiff/<version>/`, see `scripts/contract-check.sh`); exit non-zero on a change oasdiff classes as breaking at error level. CI runs the same check as the `contract` job |
| `pnpm --filter @whenture/web gen:api` | Regenerates `apps/web/src/api/schema.gen.ts` from `packages/contracts/openapi.json`; CI fails if the committed file is stale |
| `cd apps/analytics && uv sync` | Installs the Python project |
| `uv run python -m whenture_analytics nightly` | Nightly job (`ANALYTICS_DATABASE_URL`); from `apps/analytics` |
| `uv run ruff check && uv run ruff format --check && uv run pyright && uv run pytest` | Python checks; from `apps/analytics` |
