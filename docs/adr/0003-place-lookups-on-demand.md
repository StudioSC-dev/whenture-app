# 0003: Run place lookups when a request needs them

Date: 2026-12-19. Status: accepted.

## Problem

The place lookup runner asked Postgres for queued lookups about once a second and tidied up every 30 seconds, even when nobody was using the app. The app will run on a host that can stop an idle process, with a database that sleeps when idle and has a monthly compute allowance. The polling kept both awake.

## Decision

A lookup runs because someone searched or saved a place. An idle API sends the database nothing.

- **Runs.** A run makes a pass: it tidies up, then finishes queued lookups one at a time until none are queued. Then it ends and leaves no timer. Each process has at most one run. A start that arrives during a pass asks for one more full pass. Noting a start and going idle happen in the same synchronous step, so no start is lost.
- **Starts.** The search POST, replays included; a poll that finds its search unfinished; a trip change that saves a place; and process start, for what a stopped process or a trip import left. A request starts a run only after its own write has committed.
- **Polls wait.** Some hosts give the process CPU only while a request is open. So a poll of an unfinished search waits until this process has finished an attempt at that search, or the run has ended, for at most 2 seconds. It holds no database connection while it waits. The request still never calls the provider.
- **Failures.** A database error is logged and ends the pass. Nothing retries on a timer: the next request does.
- **Tidying up** skips rows another process has locked, and keeps details that were never fetched, because an import may have queued them long before any run.

The table and the API contract did not change.

## Rejected

- **Poll less often, or back off when idle:** any timer still wakes the host and the database.
- **`LISTEN`/`NOTIFY`:** it holds a database connection open all the time, and a stopped process misses the notification.
- **Call the provider inside the search request:** a slow third party would sit on the request path, and a request that ends early would lose the work.
- **A separate worker or job queue now:** another process to run and pay for, and a queue polls too. The runner can still move to the worker app later.
- **A scheduled job that finishes leftovers:** it wakes everything on a schedule to find, almost always, nothing.

## Accepted gaps

- Each provider's limit of 1 request per second is per process. For a moment during a release two processes run, so the provider may see more than one request in a second.
- If the host gives CPU only during requests, a saved place's opening hours may arrive late or not at all, because no request waits for them. Later activity can finish them. The host and this setting are chosen in the deploy ticket; see `docs/deploy/cloud-build.md`.
