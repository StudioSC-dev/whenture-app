# Cloud build

The cloud build is the trip planner as one OCI image that any container host can run. It serves
the web app and the API from one origin, has no price surface, signs travelers in through standard
OpenID Connect, and carries server-side feature flags for later integrations. Nothing in it
depends on a particular host, database service or sign-in service: those are chosen in E1b, and
this guide lists what E1b must supply.

The home server's price app (scraper, price API, price screens) is the `home` profile and is
unchanged.

## The profile

`WHENTURE_PROFILE` is `home` (the default) or `cloud`. It is set in two places.

- **Web build (build time).** `vite build` reads `WHENTURE_PROFILE` from its environment. With
  `WHENTURE_PROFILE=cloud` the bundle has no price screens and no price requests: `/` is the trip
  screen ("No trips yet" until trips exist), any other path shows the not-found screen, and
  sign-in goes through the API. The image's build stage sets `WHENTURE_PROFILE=cloud` for the web
  build.
- **API (runtime).** The API reads `WHENTURE_PROFILE` at startup and validates it; any other value
  stops it before it listens. Under `cloud` it does not mount the price routes, so every price
  path answers with the standard 404 problem response, and it adds `GET /v1/me`, the session check
  the web app makes, and the three browser sign-in routes under `/v1/auth/`. The image sets
  `WHENTURE_PROFILE=cloud`.

Under both profiles every `/v1` request is authenticated before route matching, the sign-in routes
excepted: no credential gives 401; a valid one on a path that is not mounted gives the 404 problem
response. `home` takes a bearer only; `cloud` takes a bearer or the session cookie. Under the cloud
profile, or with any feature flag on, the API serves the OpenAPI document of what it has mounted at
`/openapi.json`; the home profile with no flags serves no document there (the 404 problem response).

## The image

Build it from the repository root:

```sh
docker build -f apps/api/Dockerfile -t whenture-cloud .
```

The build takes no settings, so one image runs anywhere. The sign-in settings are the API's, read
when the container starts (see the API process table below).

The image runs `node dist/main.js` on Node 24 as an unprivileged user (uid 10003), with production
dependencies only. It listens on `0.0.0.0:8080` (`API_HOST`, `API_PORT`) and serves:

| Path | Response |
| --- | --- |
| `/healthz` | 200 when the process is up (liveness; it does not touch the database) |
| `/v1/...` | The API |
| `/openapi.json` | The OpenAPI document of the mounted routes |
| `/assets/...` | The web app's hashed files, `Cache-Control: public, max-age=31536000, immutable` |
| `/` and any other path | The web app's `index.html`, `Cache-Control: no-cache` (other static files, such as the service worker, are also `no-cache`) |

TLS ends in front of the container (E1b). The web app and the API share the one origin, so the
API needs no CORS settings.

## Idle behaviour and place lookups

An idle API sends the database no queries, so a host that stops idle containers and a database
that sleeps when idle both can. `/healthz` does not touch the database, so a health check does not
wake it either. Place lookups run only at process start and when someone searches, polls a search
or saves a place (see the place lookups record in `docs/adr/`).

- **Concurrent requests.** One process must be able to serve several requests at once: a poll of
  an unfinished search stays open for up to 2 seconds. Do not set the host to one request per
  container.
- **Known limit.** If the host gives the process CPU only during requests, searches still finish,
  because the poll waits for them. A saved place's opening hours may arrive late or not at all:
  no request waits for them. Later activity can finish them. The deploy ticket chooses the host
  and this setting, and whether the API stays warm.

## Database setup is a deploy step

The API never runs migrations at startup. Each release runs one one-shot command first, as the
database owner. Export `OWNER_DATABASE_URL` (the owner's `postgres://` URL) from the deploy's
secret store first; `-e OWNER_DATABASE_URL` hands the exported value to the container, so the
password never appears on the command line:

```sh
docker run --rm -e OWNER_DATABASE_URL whenture-cloud node dist/migrate.js
```

It applies the committed migrations, then `packages/db/sql/partitions.sql` (`ensure_partitions`
for the current month and three ahead), prints `migrations and partitions applied` and exits 0.
Any failure prints one line (never the URL or password) and exits 1. Both steps are idempotent, so
running it again changes nothing. From a checkout the same command is
`pnpm --filter @whenture/api build` followed by `node apps/api/dist/migrate.js`.

Run it before starting the new API version. Only this command uses the owner login.

## Database logins

E1a adds no roles; `packages/db/sql/roles.sql` is used as written.

1. Once per database, after the first migration, the owner applies the role SQL
   (`psql -f packages/db/sql/roles.sql`, or `OWNER_DATABASE_URL=... pnpm db:roles` from a checkout).
2. The owner creates the API's login as a member of `whenture_api`, with a password from the
   deploy's secret store:

   ```sql
   CREATE ROLE api_cloud LOGIN PASSWORD '<secret>' IN ROLE whenture_api;
   ```

| Process | Database login |
| --- | --- |
| API (`node dist/main.js`) | A login that is a member of `whenture_api`, never the owner |
| Migration (`node dist/migrate.js`) | The owner |

## Environment per process

### API process (`node dist/main.js`)

| Variable | Required | Value |
| --- | --- | --- |
| `WHENTURE_PROFILE` | no | `cloud` in the image (`home` when unset) |
| `API_DATABASE_URL` | yes | `postgres://` URL of the `whenture_api` login |
| `API_DB_POOL_MAX` | no | Pool size, default 5 |
| `API_HOST` | no | `0.0.0.0` in the image (default `127.0.0.1`) |
| `API_PORT` | no | `8080` in the image (default 8787) |
| `LOG_LEVEL` | no | `info` by default |
| `OIDC_ISSUER` | yes | Comma-separated issuer URLs; browsers sign in at the first (see below) |
| `OIDC_AUDIENCE` | yes | Comma-separated audiences a bearer token may have |
| `OIDC_JWKS_URL` | see below | Comma-separated JWKS URLs, one per issuer, in the same order |
| `OIDC_JWKS_FILE` | see below | Comma-separated JWKS files, one per issuer (local and test use) |
| `APP_ORIGIN` | under `cloud` | The app's origin exactly as a browser sends it, such as `https://app.example.com`: lower case, no path, no trailing slash, no default port |
| `OIDC_CLIENT_ID` | under `cloud` | Our client id at the first `OIDC_ISSUER` |
| `OIDC_CLIENT_SECRET` | under `cloud` | That client's secret, from the deploy's secret store |
| `WEB_ROOT` | no | `/app/web` in the image: the built web app served next to `/v1` |
| `FEATURE_TT_EXPENSES` | no | Leave unset (off), or set exactly `true` or `false`; an empty value stops the API |
| `FEATURE_HERMES_MCP` | no | Leave unset (off), or set exactly `true` or `false`; an empty value stops the API |
| `FEATURE_COMMENTS` | no | Leave unset (off), or set exactly `true` or `false`; an empty value stops the API |
| `PLACES_PROVIDER` | no | `fake` when unset (dev and test); E1b sets `osm` (Nominatim for search, Overpass for details); any other value stops the API |
| `NOMINATIM_BASE_URL` | no | Under `osm`, an `http` or `https` Nominatim URL; the adapter's default when unset |
| `OVERPASS_BASE_URL` | no | Under `osm`, an `http` or `https` Overpass URL; the adapter's default when unset |
| `FILES_STORE` | no | Where the files of bookings are kept: `s3` (E1b sets it) or `fs`. Unset turns files off |
| `FILES_FS_ROOT` | with `fs` | The directory of the `fs` store, apart from `WEB_ROOT`: the same directory, one inside it or one around it stops the API at startup. A container's own disk is lost with it, so the cloud uses `s3` |
| `FILES_S3_ENDPOINT` | with `s3` | `http` or `https` URL of the S3 API |
| `FILES_S3_REGION` | with `s3` | Region name the store expects |
| `FILES_S3_BUCKET` | with `s3` | The private file bucket (see [The file bucket](#the-file-bucket)) |
| `FILES_S3_ACCESS_KEY_ID` | with `s3` | The key pair's id |
| `FILES_S3_SECRET_ACCESS_KEY` | with `s3` | The key pair's secret, from the deploy's secret store |
| `FILES_S3_FORCE_PATH_STYLE` | no | `true` or `false` (the default); `true` for stores that need path-style URLs |
| `FLIGHTS_PROVIDER` | no | `none` when unset: every flight lookup fails as `unavailable` and nothing is called. `fake` gives made-up `ZZ` flights (dev and test only). `aerodatabox` turns real lookups on (see [Flight lookups](#flight-lookups)); any other value stops the API |
| `AERODATABOX_RAPIDAPI_KEY` | with `aerodatabox` | The source's key, from the deploy's secret store; never in a file of the repo. Missing under `aerodatabox` stops the API, naming the variable and never a value |
| `AERODATABOX_BASE_URL` | no | Under `aerodatabox`, an `http` or `https` URL of the source; `https://aerodatabox.p.rapidapi.com` when unset |
| `FLIGHT_LOOKUPS_SOFT_DAILY` | no | Default 10. A lookup that finishes when more calls than this are recorded in the last 24 hours says `busyToday`; nothing is blocked. A whole number of 1 or more |
| `FLIGHT_LOOKUPS_HARD_WEEKLY` | no | Default 35. Once this many calls are recorded in the last 7 days, no call is made and lookups fail as `limit_reached`. A whole number of 1 or more |

A missing or bad value stops the API at startup with one line per variable (the `FILES_S3_*` ones
share one line). Only the chosen file store's settings are read. The `listening` log line says which
store is on: `off`, `fs` or `s3`.

### Flight lookups

A deployment gets flight lookups only when it sets `FLIGHTS_PROVIDER=aerodatabox` and
`AERODATABOX_RAPIDAPI_KEY` from its secret store. Until then the default `none` makes every lookup
fail as `unavailable`, with no call made or counted. Turning the source on is a step of the hosting
work, not of a release.

Before the provider is turned on, the backup must leave out the rows of `flight_lookup`: a backup is
kept for longer than 7 days, and the source's terms allow no store of its data past 7 days outside
the traveler's own booking. That precondition is met by STU-958: the dump keeps the table and leaves
out its rows (see [backup-restore.md](backup-restore.md)). The caps, what is kept and why: the
flight lookups record in `docs/adr/`.

### The file bucket

Any S3-compatible service works. The bucket is private, with no public access, and separate from the
backup bucket. Its key pair is limited to it and may read, write and delete objects. The API is the
only reader: travelers open a file through it and never get a link to the bucket. Each environment
has its own bucket, because removing a file deletes its object. Why, and how to find objects that
nothing points to: [ADR 0005](../adr/0005-booking-files.md).

### Migration process (`node dist/migrate.js`)

| Variable | Required | Value |
| --- | --- | --- |
| `OWNER_DATABASE_URL` | yes | `postgres://` URL of the owner login |

### Web build (`vite build`, the image's build stage)

| Variable | Required | Value |
| --- | --- | --- |
| `WHENTURE_PROFILE` | no | `cloud` for the cloud build (the image sets it) |
| `WHENTURE_ENV` | no | Only `dev` adds the dev bearer paste to the cloud sign-in screen; never set it for a deployed build |

These values are compiled into the bundle and are visible to every browser; none of them is a
secret.

## OpenID Connect settings

**Browsers** sign in through the API, which is a confidential client: it holds the client secret.
The reasons are in `docs/adr/0004-server-side-sign-in.md`.

| Route | What it does |
| --- | --- |
| `GET /v1/auth/sign-in?return_to=/some/page` | Remembers the attempt in a 10 minute cookie and sends the browser to the issuer (the whole page, no popup, which home screen apps on iPhone do not support) |
| `GET /v1/auth/callback` | Checks the answer, exchanges the code, creates the session and sends the browser back to the page it left |
| `POST /v1/auth/sign-out` | Deletes the session and its cookie |

- The sign-in service is the first entry of `OIDC_ISSUER`. The API reads its discovery document
  (`/.well-known/openid-configuration` under the issuer URL) at both steps, and its keys at the
  callback. The issuer and every address in the document must be `https` and must answer directly:
  the API follows no redirect, and gives each request 5 seconds.
- It uses the authorization code flow with PKCE (S256), `state` and `nonce`, asks for exactly the
  scopes `openid email profile`, and always shows the account chooser. The client secret goes by HTTP
  Basic, or in the form when the document lists only that.
- The redirect URI is `https://<app origin>/v1/auth/callback`, built from `APP_ORIGIN`. The `Host`
  header is never used.
- The session is the cookie `__Host-session`. The database keeps only its hash, in
  `app.auth_session`. It ends 30 days after its last renewal, and never later than 180 days after
  sign-in. A request renews it at most once a day.
- A write with the cookie must carry an `Origin` equal to `APP_ORIGIN`; browsers add it themselves.
- A failed sign-in goes back to the app with `sign_in_error` set to `cancelled`, `expired`,
  `failed`, `unavailable` or `unknown_user`, and the sign-in screen says what happened. The API logs
  it in one line, `sign-in ended without a session`, with that `outcome` and, for `failed` and
  `unavailable`, a `reason` in fixed words, such as `iss`, `token` or `id token aud`. No log line
  holds the code, the state, a cookie, a token or a subject.

**To end all of one person's sessions** (a lost phone, say), run this as the owner with their user
id. Every device of theirs then has to sign in again:

```sql
DELETE FROM app.auth_session
WHERE identity_id IN (SELECT id FROM app.user_identity WHERE user_id = '<user id>');
```

To keep them out for good, delete their `app.user_identity` rows as well: that ends the sessions
by itself.

**Bearer tokens** still work, for tests and machine clients. The API verifies each one against
the issuer's keys:

- `OIDC_ISSUER` and `OIDC_AUDIENCE` are comma-separated lists; one value each behaves as before.
  A token verifies when its `iss` is in the issuer list and its `aud` is in the audience list.
- Each issuer has its own JWKS. With one issuer, set `OIDC_JWKS_URL` (or `OIDC_JWKS_FILE`). With
  two or more, either give one JWKS URL per issuer in `OIDC_JWKS_URL` (same order as
  `OIDC_ISSUER`), or leave both JWKS variables unset and each issuer's `jwks_uri` is read from its
  discovery document.
- Accepted algorithms are ES256 and RS256; `exp` and `sub` are required.
- The identity key is `(issuer, sub)`. A verified token for an identity with no user gets 403
  `unknown_user`: each traveler needs a row in `app.app_user` and one in `app.user_identity`
  (issuer and subject).

### What E1b must supply

From the chosen sign-in service (any OpenID Connect issuer):

1. The issuer URL, first in `OIDC_ISSUER`, exactly as its discovery document names it.
2. A client with a secret (a "web application" client), using PKCE (S256), with redirect URI
   `https://<app origin>/v1/auth/callback` and allowed scopes `openid email profile`. Its id goes in
   `OIDC_CLIENT_ID` and its secret in `OIDC_CLIENT_SECRET`.
3. `OIDC_AUDIENCE`, and `OIDC_JWKS_URL` (or, with two or more issuers, discovery), for bearer tokens.
4. ID tokens signed with ES256 or RS256, carrying `sub`, `exp`, `iat` and `nonce`, with the client id
   as the only `aud`, and as `azp` if there is one.
5. The two travelers' subjects at that issuer, so their `app.user_identity` rows can be created. They
   have to be read outside the app: no token reaches the browser, and a refused sign-in is not
   logged with its subject.

From the chosen host and database service:

1. A container host that runs the image with the API environment above and a health check on
   `/healthz`, behind TLS on the app's origin (`APP_ORIGIN`). Its own request log must leave out the
   query string of `/v1/auth/callback`, which holds a one-time code.
2. A Postgres 18 database, its owner URL for the migration step, and the `whenture_api` login's URL
   for the API.
3. A place to run `node dist/migrate.js` once per release, before the new API version starts.
4. A secret store for the database passwords and the client secret; nothing secret goes in the
   image or the repository.

## Feature flags

`FEATURE_TT_EXPENSES`, `FEATURE_HERMES_MCP` and `FEATURE_COMMENTS` are read at startup. Each is
off unless set to exactly `true`; any value other than `true` or `false`, an empty value included,
stops the API. A disabled
feature's routes are not mounted (404) and are not in the served `/openapi.json`. No feature uses
them yet.
