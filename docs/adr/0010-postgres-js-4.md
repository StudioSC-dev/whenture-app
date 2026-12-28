# 0010: Move to postgres.js 4.3.0

Date: 2026-12-19. Status: accepted. Replaces 0001.

## Problem

postgres.js 3.4.9 mishandles a lost connection in two more ways than the one in 0001. The tests in `apps/api/test/trips/connection-loss.test.ts` and `itinerary-snapshot.test.ts` show both through the API routes.

1. **The next request fails.** When Postgres ends a connection while a statement runs, the driver keeps the server's 57P01 error after the close and rejects the first statement on the reopened connection with it. One later request gets a 500 although the database is healthy.
2. **Requests hang.** Between a socket's `error` and its `close` the driver still gives new statements to that connection, and they never settle. If a statement without values was running at the reset, the replacement connection then blocks too, and every later request hangs.

The cloud database will be remote and will end idle connections, so both would happen in normal use.

## Decision

Every direct user (`apps/api`, `apps/scraper`, `packages/db`, `packages/backup`) uses postgres.js 4.3.0 exactly: the manifests ask for `^4.3.0` and the lockfile holds 4.3.0. The 3.4.9 patch is gone. Version 4 takes a connection out of the pool inside its `error` handler, so a statement sent after that waits for a new connection.

`createDb` sets `eager_types: true`. By default version 4 loads the enum and array types when a query first needs one, on an extra connection that `max` does not count. The home server allows 20 connections in total, so the types are loaded on the pool's first connection, as before.

No retry was added to our code: a request the loss interrupts still gets a 500, and the client retries with the same `Idempotency-Key`.

## What was checked

- **Drizzle:** 0.45.4 accepts `postgres >=3`. It replaces the driver's date, timestamp and JSON parsers through `client.options`, which version 4 keeps as a live view of its own tables. The existing suites pass unchanged.
- **Parameter types:** the server now decides the type of every parameter (`infer: false`). This changes a `Date` written to a `timestamp` or `date` column outside UTC, and needs a cast for some bare values. We send neither: the schema has no `timestamp` without a time zone, and dates go in as strings.
- **Values and errors:** both versions ran the same 240 reads, writes and failures (dates, times, bigint, numeric, JSON, arrays, enums, booleans, bytea, error fields, transactions, `end()` with a timeout), with the process in Asia/Manila. One result differed: an uncast boolean selected straight back is now text. We have no such query.
- **Errors:** our code reads only `code`, and SQLSTATE codes are unchanged. A transaction the server ends now rejects with the server's error (57P01) instead of `CONNECTION_CLOSED`.
- **Types:** a reserved connection is no longer typed as a whole pool, so the scraper's functions that take one accept `ISql`. The code they run is the same.
- **Not used here:** `LISTEN`, `COPY`, cursors, `sql.array()` and the CommonJS build, which version 4 removed. pg-boss is not installed.

## Rejected

- **Extend the 3.4.9 patch:** it would fix the same cases, but we would maintain three fixes to the driver's private state in two builds. Version 4 passed every check, so it was not needed.
- **3.4.10 or 3.4.11:** both still have the two faults.
- **A retry layer in our code:** it would hide the fault, and could run a write twice.
