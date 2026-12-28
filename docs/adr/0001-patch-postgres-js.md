# 0001: Patch postgres.js 3.4.9 for a lost connection

Date: 2026-12-18. Status: replaced by [0010](0010-postgres-js-4.md) on 2026-12-19, which removed the patch.

## Problem

postgres.js 3.4.9 queues its writes with `setImmediate` and schedules a flush only when none is pending. When a connection closes with a flush still pending, its `closed()` handler cancels the flush but keeps the timer and the unsent bytes. The replacement connection then doesn't send its startup message, and the pool slot fails with `CONNECT_TIMEOUT`, again and again. Each attempt adds another startup message to the unsent bytes. Once they reach 1,024 bytes the driver sends them all at once, stale bytes first, so the server can receive malformed startup data. Only that flush clears the state. A server that ends an idle connection just as a request arrives is enough to cause it.

## Decision

Patch the driver with pnpm (`patches/postgres@3.4.9.patch`, listed under `patchedDependencies` in `pnpm-workspace.yaml`). `closed()` now clears both the timer and the unsent bytes. The patch covers the two builds Node can load: `src/` (`import`) and `cjs/` (`require`). It leaves out `cf/`, which only the Cloudflare Workers runtime loads.

The regression test is in `apps/api/test/trips/itinerary-snapshot.test.ts`. The API and scraper Dockerfiles copy `patches/`, because the install needs it.

## Rejected

- **Upgrade to 3.4.10 or 3.4.11:** checked the published source of both; neither has the fix.
- **Upgrade to 4.x:** 4.3.0 replaced this write code and kept serving after the same lost connections, but it is a major version. It needs its own change, with Drizzle and every process tested against it.
- **Work around it in our code:** the state is private to the driver, so a caller can't reset it.

## Not covered

A statement sent between a socket error and its close can still wait forever in 3.4.x, patched or not, and can block its connection. That is a separate driver bug: STU-928.

## Remove the patch when

We move to a postgres.js version with the fix (4.x, or a 3.4.x release that clears both values in `closed()`). Then:

1. Delete the patch file, its `patchedDependencies` entry and the two `COPY patches` lines.
2. Regenerate `pnpm-lock.yaml` with `pnpm install`; frozen installs fail otherwise.
3. Keep the regression test. Its fault injector and its wire-message assertions may be adapted to the new driver, as long as they prove the equivalent reset point: the driver has read the statement's description and its Bind never reaches Postgres. Its other assertions stay unchanged: the interrupted request gets its 500 within the deadline, the next request succeeds on the same one-connection pool, the backend behind it is a new one, and nothing is uncaught.

Done on 2026-12-19 with 4.3.0. The relay now keeps the description back, and the test fails the driver's socket and hands it the description in one immediate. It runs in two orders:

- **Loss first:** the driver handles the loss while its Bind is still queued, and the Bind must be dropped with the connection. A network can't produce this order with 4.x, which writes the Bind in the tick after the read, before Node can report the next error.
- **Read first:** the order a network gives. The Bind goes to the socket that is already lost.

Both orders pass on 4.3.0. Their request, deadline and recovery checks also reproduce the fault above on 3.4.9 without the patch (the next request hangs), and pass on patched 3.4.9. Their wire-message checks are written for 4.3.0, which makes the Bind where the pool's `onQuery` sees it, so those checks fail on 3.4.9.
