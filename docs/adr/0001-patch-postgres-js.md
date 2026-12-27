# 0001: Patch postgres.js 3.4.9 for a lost connection

Date: 2026-12-18. Status: accepted.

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
3. Keep the regression test. Its fault injector may need adapting to the new driver's reads and writes (4.x can read through an `onread` callback instead of a `data` listener). Its assertions stay: the interrupted request settles, and the next request succeeds on the same one-connection pool.
