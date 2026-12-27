# 0007: Flight lookups by number and date

Date: 2026-12-20. Status: accepted.

## Problem

The flight form asks the traveler to type both airports, both times, both zones and both terminals. A flight number and a departure date are enough to find all of them. The owner picked AeroDataBox's free plan for this after a spike on booking sources and created the account. The free plan has a monthly allowance, a rate limit and terms about what may be kept, so the server needs a lookup that spends calls carefully, keeps only what the terms allow, and never puts a slow third party inside a request.

## Decision

A lookup is queued by a request and done by a runner inside the API process, the same shape as the place lookups (`docs/adr/0003-place-lookups-on-demand.md`).

- **Port and adapter.** `FlightSchedules` in `packages/ports` takes a flight number and a local date and gives the legs the source has, each with a departure and an arrival side (airport code, airport name, date, time, zone, terminal; any of them null), plus the line to show with the data and the https address it links to (or null). `FakeFlightSchedules` answers made-up `ZZ` flights. `packages/adapters/src/aerodatabox` calls `GET /flights/number/{number}/{localDate}` with the headers `X-RapidAPI-Key` and `X-RapidAPI-Host`, through the Web Fetch API, with no dependency added. It follows no redirect: the key never goes to another host, and one call is one `GET` (except after a `421`, see the known gaps). The request runs under the adapter's own abort, linked to the caller's signal; on every path that does not read the answer to its end (a failed request, a refused redirect, an error status, an unreadable body) the adapter aborts it and cancels the body, so the connection is let go. A 204, a 404 or an empty list is `not_found`, a 400 is `bad_request`, a 429 is `rate_limited`, and every other failure (a redirect, a 401, a 403, a 451, a 5xx, a refused connection, an unreadable body, a call cut off) is `unavailable`. The key is in no error and no log line.
- **Endpoints.** `POST /v1/flight-lookups` (an `Idempotency-Key` is required) writes a queued row and answers 202 at once; the runner starts only after the row is committed. `GET /v1/flight-lookups/{lookupId}` answers the caller's own lookup, waits at most 2 seconds for an unfinished one and then answers with `Retry-After: 1`; a done lookup carries its legs, the attribution line, its address (`attributionUrl`, an https address or null) and `busyToday`. A poll skips the ETag handling and every poll answer to a signed-in caller, a 404 included, carries `Cache-Control: private, no-store`, so it is never a 304. The poll reads the stored legs only in the version they were written in (`legs_version`) and checks the whole answer against the contract before it is served; a stored result that fails is answered `failed` with `unavailable` and logged by lookup id only. Both routes are mounted in both profiles.
- **Configuration.** `FLIGHTS_PROVIDER` is `none` (the default), `fake` or `aerodatabox`. With `none` every lookup fails `unavailable` with no call. `aerodatabox` needs `AERODATABOX_RAPIDAPI_KEY`, or the API does not start; the key comes from the secret store. `AERODATABOX_BASE_URL` defaults to the RapidAPI host. `FLIGHT_LOOKUPS_SOFT_DAILY` (10) and `FLIGHT_LOOKUPS_HARD_WEEKLY` (35) are the caps.
- **Calls.** A lookup makes at most two calls: a second when the first was `unavailable` or cut off at 15 seconds, or when a run was left unfinished for over 2 minutes and is taken up again. `not_found` and `bad_request` fail at once; `rate_limited` reads `limit_reached`. A run left unfinished for over 2 minutes is taken up again. Each call is recorded in `app.flight_source_call` before it is made, and a call once recorded is never given back, also when the process stops before its answer. Only a lookup's latest call may write its result: the write is guarded by the row's creation time and the call count, so the answer of an earlier call changes nothing, also when its row was deleted as too old and a new lookup reuses the id.
- **Caps, across processes.** Counting the calls, waiting for the spacing and recording the call happen in one transaction under a Postgres advisory lock, so two API processes on one database share one count. The hard cap refuses a call when 35 are recorded in the last 7 days; the lookup fails `limit_reached` and no call is made. The soft cap blocks nothing: a lookup that finishes with more than 10 calls in the last 24 hours says `busyToday`, so the form can warn. Two recorded calls are never less than one second apart: the wait runs in the database (`pg_sleep`) under the same lock, until one second and a 50 ms margin after the last recorded call. The record is committed before the call is sent. (See the known gaps for what this does not cover.)
- **Legs.** Each field of a leg is checked as the booking form checks it (`BookingPartInput`); a field that fails becomes null and the rest of the leg stays. A leg departing on another date than the one asked is dropped; a leg with no departure date is kept. A leg with neither an airport nor a time on either side is dropped. The legs are sorted by departure time, unknown times last, and at most four are kept. A lookup left with no leg is `not_found`.

## The source and its terms

AeroDataBox's documentation and terms were read again on 20 December 2026; the terms were last updated on 11 October 2026.

- The call by number and date is `/flights/{searchBy}/{searchParam}/{dateLocal}` with `searchBy` set to `number`. The documented answers are 200, 204, 400, 401, 451, 500 and 503; a 429 comes from the marketplace's gateway. The query options (`withAircraftImage`, `withLocation`, `withFlightPlan`, `dateLocalRole`) are left at their defaults.
- The free plan is 400 units a month and one request a second, and a lookup takes 2 units. The plan is for non-commercial use (section 5.3: commercial use only through a paid channel).
- Section 5.5(4): content may be kept for seven consecutive calendar days. Section 5.8: a "user record" that documents a specific flight, trip or booking may be kept "for as long as the record is kept by or for its owner", but retained content "shall not be pooled, indexed, queried, or otherwise used as a source of Contents". Section 5.2(g): no "permanent copies".
- Section 5.4: free and trial plans must show an attribution, clearly visible, and "where technically feasible, include an operational hyperlink" to AeroDataBox's website. So the port gives the address with the line (`attributionUrl`: `https://aerodatabox.com/` for AeroDataBox, `https://flights.example/` for the fake), a done lookup keeps and serves both, and the form (STU-957) renders the line as a link to that address. The web code never names the source.

## Caps and why

A lookup is 2 of 400 units a month, so a month holds 200 lookups. A hard cap of 35 lookups in any 7 days is 70 units, and a month touches at most five such weeks, so use stays at or under 350 of 400 units whatever happens. The two calls a lookup may make both count. The soft cap of 10 a day only warns: two travelers planning a trip may look up a dozen flights in an evening, and that should work. Both numbers are settings, so they can change without a release. The one-second spacing is the plan's rate limit.

## What is kept, and for how long

- `app.flight_lookup` holds one row per lookup: the traveler, the flight number and date, the status, the chosen legs (JSONB with a version), the attribution line, its address (`attribution_url`) and `busyToday` as they were when it finished, the reason of a failure, and the number of calls. `app.flight_source_call` holds only the time of each call. Both are server only and not synced to phones.
- A lookup is served for 7 days from its creation and then answers 404, whether or not it has been deleted yet. Rows of both tables older than 7 days are deleted at the start of every run, so at startup too. A row another process holds locked at that moment is skipped and goes at the next run.
- A lookup is never answered from another lookup: every lookup id makes its own call, also for the same traveler and the same flight, as section 5.8 requires.
- What the traveler saves into a booking from a lookup is the traveler's own record and stays with the booking (section 5.8). That is the form's work, not this one's.
- No log line holds a flight number, a date, an airport or the key: only the lookup id, the call number and the reason.

## What the test calls showed

Two test calls on the free plan on 20 December 2026, during the spike (STU-950), each 2 units:

- A flight two months ahead came back with both sides complete, and the owner found the times match a booking they already held.
- A Cathay Pacific flight six months ahead came back with the arrival side only: the departure held only the city's name, with no code, time or terminal. The same flight three days ahead was complete.
- The source names Hong Kong's zone `Asia/Shanghai`. A zone from the source is a fallback; the form takes zones from the airport table (`docs/adr/0006-airport-table.md`).

So a lookup fills what comes back and leaves the rest null, a side with no code or time is not a reason to fail, and a later lookup of the same flight may return more than an early one.

## Rejected

- **A shared store of flights**, answering a second lookup of the same flight from the first. It would save calls, but section 5.8 forbids using kept content as a source for another item or person, and the 7-day limit applies to it.
- **One call a day per flight**, the same idea with a shorter life. Same reason.
- **The other sources of the spike.** FlightAware's personal plan reaches a year ahead within a free allowance but gives no terminal and no time zone in schedule data; the rest either cost money for future flights, have no flight-number lookup, cover too few airlines or do not reach months ahead. The comparison is kept in private notes.
- **Calling the source inside the request.** The repository rule: a slow third party is queued, never awaited by a request.
- **Counting calls in memory.** Two API processes, or one restarted, would each start from zero and could pass the cap.

## Decisions made while building

- The runner reaches the routes through `AppOptions.flights` (start and wait only), not through `AppDeps`, so no request handler can be handed the port. A test checks it.
- The adapter has its own subpath, `@whenture/adapters/aerodatabox`, like the other adapters, and `main.ts` imports it from there: an existing test forbids importing the package root outside the adapters. It is also exported from the root index, as every other adapter is.
- A 451 from the source is `unavailable`, like any other failure the port has no reason for.

## Known gaps

- On a host that gives CPU only while a request is open, a lookup moves on only while a poll is waiting. The form polls every second, so in practice it finishes while the traveler waits; a lookup nobody polls may stay queued.
- An API that never starts, or never runs a lookup again, keeps its old rows on disk, unserved, until it does.
- The nightly backup still copies the lookup rows, and backups are kept longer than 7 days. The provider stays `none` until the hosting work leaves `app.flight_lookup` out of the backup (`docs/deploy/cloud-build.md`).
- Real starts can cluster across processes. The one-second spacing is between recorded calls, under the shared lock, and the lock is released when the call is recorded. A process that pauses between recording its call and sending it can send within a second of the next process's call. The source would answer the faster one with a 429, which the lookup shows as `limit_reached`. Not fixed: it needs two API processes and a pause at that exact moment, and holding a database lock across an outside call of up to 15 seconds is the worse trade for two travelers on one process.
- Cleanup skips a row another process has locked; that row goes at the next run, and the poll already refuses it once it is older than 7 days.
- One recorded call can be two `GET`s in one case. The Fetch standard sends a request again on a new connection when the server answers `421 Misdirected Request`, and Node 24's `fetch` does so. Not fixed: the repo's rule is the Web Fetch API rather than a hand-written transport, the Fetch API has no option to turn that replay off, the second request goes to the same host with the same key, and the cost is one extra request of the monthly allowance.
