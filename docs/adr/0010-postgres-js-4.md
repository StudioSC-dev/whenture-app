# 0010: Move to postgres.js 4.3.0

Date: 2026-12-19. Status: accepted. Replaces 0001.

## Problem

postgres.js 3.4.9 mishandles a lost connection in two more ways than the one in 0001. The tests in `apps/api/test/trips/connection-loss.test.ts` and `itinerary-snapshot.test.ts` show both through the API routes.

1. **The next request fails.** When Postgres ends a connection while a statement runs, the driver keeps the server's 57P01 error after the close and rejects the first statement on the reopened connection with it. One later request gets a 500 although the database is healthy.
2. **Requests hang.** Between a socket's `error` and its `close` the driver still gives new statements to that connection, and they never settle. If a statement without values was running at the reset, the replacement connection then blocks too, and every later request hangs.

The cloud database will be remote and will end idle connections, so both would happen in normal use.

## Decision

Every direct user (`apps/api`, `apps/scraper`, `packages/db`, `packages/backup`) uses postgres.js 4.3.0 exactly: the manifests ask for `^4.3.0` and the lockfile holds 4.3.0. The 3.4.9 patch is gone. Version 4 takes a connection out of the pool inside its `error` handler, so a statement sent after that waits for a new connection.

The change merges only once 4.3.0 is two weeks old, our release-age rule. It was published on 2026-12-08 at 21:53 UTC, so it qualified on 2026-12-22. 4.4.0 came out on 2026-12-26 and is too new for that rule, so this record stays on 4.3.0.

`createDb` sets `eager_types: true`. By default version 4 loads the enum and array types when a query first needs one. It borrows an idle connection for that, and when there is none it opens an extra one that `max` does not count. The home server allows 20 connections in total, so the types are loaded on the pool's first connection, as before.

No retry was added to our code: a request the loss interrupts still gets a 500, and the client retries with the same `Idempotency-Key`.

## What changes in a connection URL and the environment

- **The URL's query can move the connection.** Version 4 reads `host`, `port`, `user`, `password` and `dbname` from the query before the URL's own parts; 3.4.9 did not. Both versions send `database` to the server as the database to open. Version 4 also takes the host after a raw `#`, where `new URL` stops. So a URL that looks like localhost could open another server. `databaseUrlOverride` in `packages/config` finds such URLs, and everything that checks a URL or hands its parts to a PostgreSQL tool refuses them: the dev scripts (`db:reset`, `db:dev-api`, `db:seed-mock`), backup and restore. The apps only connect, so they don't check.
- **`PGSSLMODE` now counts.** 3.4.9 ignored it. With `PGSSLMODE=require`, a connection to a server without TLS now fails, unless the URL sets its own `sslmode`.
- **`~/.pgpass` (or `PGPASSFILE`) now counts**, only when neither the URL nor `PGPASSWORD` has a password.

## What was checked

- **Lost connections:** on patched 3.4.9, the first trip list and the first itinerary after a terminated backend were 500s. After a reset, a request that came before the socket's close was given to the failing connection and hung, both with the connection idle and with a statement without values running; the running itinerary read, which carries values, recovered. All of these pass on 4.3.0. An idle connection ended by the server, and both write cases, passed on both versions.
- **Drizzle:** 0.45.4 accepts `postgres >=3`. It replaces the driver's date and time parsers and serializers and its JSON serializers through `client.options`, which version 4 keeps as a live view of its own tables. The existing suites pass, with one test adjusted: `booking-logs.test.ts` changes a database error's message and expects the stack not to hold the new one. V8 writes a stack's first line, the message, when the stack is first read; 3.4.9 read it when the error was made and version 4 does not. So the test now reads the stack before changing the message, and still checks a message that differs from the stack's.
- **Parameter types:** the server now decides the type of every parameter (`infer: false`). This changes a `Date` written to a `timestamp` or `date` column outside UTC, and needs a cast for some bare values. We send neither: the schema has no `timestamp` without a time zone, and dates go in as strings.
- **Values and errors:** both versions ran the same 240 reads, writes and failures (dates, times, bigint, numeric, JSON, arrays, enums, booleans, bytea, error fields, transactions, `end()` with a timeout), with the process in Asia/Manila. One result differed: an uncast boolean selected straight back is now text. We have no such query.
- **Errors:** our code reads only `code`, and SQLSTATE codes are unchanged. Drizzle wraps the driver's error, so the trip service follows `cause` to find `23505`; that still works. A transaction the server ends now rejects with the server's error (57P01) instead of `CONNECTION_CLOSED`.
- **Types:** a reserved connection is no longer typed as a whole pool, so the scraper's functions that take one accept `ISql`. The code they run is the same.
- **Not used here:** `LISTEN`, `COPY`, cursors, `sql.array()` and the CommonJS build, which version 4 removed. pg-boss is not installed.

## Rejected

- **Extend the 3.4.9 patch:** it would fix the same cases, but we would maintain three fixes to the driver's private state in two builds. Version 4 passed every check, so it was not needed.
- **3.4.10 or 3.4.11:** both still have the two faults.
- **A retry layer in our code:** it would hide the fault, and could run a write twice.
