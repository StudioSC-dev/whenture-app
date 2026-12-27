# Whenture: Technical Design (v1)

Companion to `travel-app-concept.md` (the product spec). This doc covers how the platform works: apps, sign-in, offline, email, analytics, scraping, and the decisions to settle before writing code. **The in-code stack (languages, frameworks, libraries, repo layout, ports and adapters, performance rules) lives in `whenture-code-stack.md`**, which wins if the two ever disagree.

**Providers are decided later.** The codebase is provider-agnostic: every hosted service sits behind an interface, and names like Neon, Supabase, R2, Cloudflare Email Routing or Clerk below are **candidates**, not decisions. Recommendations are marked **Pick**; candidates are marked as such.

## Constraints that shape everything

- **Users:** 2 at first (the owner and a partner), maybe friends later. Design for small, but don't paint into a corner on multi-user trips
- **Team:** one developer, so fewer moving parts beats theoretical best
- **Platforms:** **native iOS in Swift** (decided), plus a web app. Both first users are on iPhone. Android users get the web app (installable as a PWA) until there's a reason to build more. The phone is the travel device. Still open: a native iPad layout, how big the web app needs to be, and what the first real trip runs on
- **Offline is a requirement**, not a nice-to-have: subways, roaming, flaky eSIMs
- **Fast and lightweight backend** (decided): heavy number crunching runs off the request path; each screen is one small read of precomputed data (code stack, section 5)
- **Budget:** near zero at two users; pay-per-use where possible
- **Existing assets:** T&T's API (exchange rates, expenses) and its Python setup; TypeScript on the server and web; a home server. Swift is new, and learning it is part of the point

---

## 1. Platform overview

### Apps and services

| Part             | What it is                                                                     | Runs where (first)                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/ios`       | SwiftUI app + widgets, Live Activity, share extension                          | iPhone                                                                                                                                                   |
| `apps/web`       | Vite + React PWA (also the Android route)                                      | Any static host                                                                                                                                          |
| `apps/api`       | Hono API (Node 24); publishes the OpenAPI contract                             | A small always-on container near Manila (host later)                                                                                                     |
| `apps/worker`    | Background jobs on pg-boss (email in, parsing, notifications, price watch, FX) | Next to the API                                                                                                                                          |
| `apps/scraper`   | Playwright price collection                                                    | Home server (Docker)                                                                                                                                     |
| `apps/analytics` | Python nightly stats and scores                                                | Home server (Docker)                                                                                                                                     |
| Postgres 18      | All data                                                                       | **Phase 0: Docker on the home server.** Host chosen later (candidates: Neon, Supabase, RDS, staying on the home server); moving is `pg_dump` and restore |
| File storage     | Raw scrape responses, documents, uploads, map tiles                            | **Phase 0: the home server's disk** behind the `BlobStore` interface. Later any S3-compatible store (candidates: R2, S3, MinIO)                          |

**Two languages, one behavior.** The server and web use `packages/core` in TypeScript. The iPhone needs some of the same logic offline (recalculating a day after switching a train to a taxi in a subway station), so it gets a small Swift port: the timeline, day-fit, cost totals and FX conversion only. Everything else (estimates from provider data, suggestions, price watch) stays on the server. `packages/fixtures` holds the same test cases for both, so the two versions can't quietly disagree. Python only analyzes price data and never needs these rules.

**One API contract.** The API publishes an OpenAPI spec generated from zod schemas (`packages/contracts`). The Swift client is generated from it with Apple's swift-openapi-generator, and the web client with openapi-typescript. A change to the API that would break the app fails in CI, not on a trip.

**Theming (light and dark):** `packages/tokens` defines semantic color tokens (`surface`, `page`, `ink`, `inkMuted`, `border`, `good`, `goodTint`, `warn`, `bad`, and so on), each with a light and a dark value, plus the few fixed ones (white on colored fills). A build step turns them into CSS variables for the web (switched by `prefers-color-scheme` or a `dark`/`light` class) and into color sets in the iOS asset catalog, which SwiftUI switches automatically, with the user's Appearance setting as an override. Contrast is checked for both sets in CI. Maps switch to a dark map style. The design canvases (`docs/design/`) already use these token names.

### Web

**Pick: Vite + React + TanStack Router/Query, as a PWA**, deployable to any static host. It's a logged-in app; SEO only matters for read-only share links, which the API can render on its own.
Alternative: Next.js, if a marketing site or server rendering becomes important.

### iOS (decided: native Swift)

**SwiftUI app**, with UIKit only where SwiftUI falls short. Swift concurrency (async/await) throughout; the Observation framework for view state. Architecture in `whenture-code-stack.md` section 11.

- **Local data:** PowerSync's Swift SDK (SQLite on the device, synced in the background; see section 3). Not SwiftData, because the sync engine owns the database
- **API client:** generated from the OpenAPI contract
- **Session and secrets:** Keychain
- **Files:** the app's private container with iOS Data Protection; background downloads with `URLSession` so documents keep downloading when the app is closed
- **Push:** APNs directly (no extra push service needed with only iOS); notification actions for "Confirm booking" and "Accept suggestion"
- **Maps:** MapLibre's iOS SDK, for offline city maps (Apple's MapKit doesn't let apps download maps for offline use). Directions open in Apple Maps or Google Maps
- **Flight Live Activity and Dynamic Island:** ActivityKit + WidgetKit extension, updated by push from the server
- **Home-screen and lock-screen widgets:** next trip countdown, today's next stop
- **Document scanning:** VisionKit's document camera; no custom camera screen
- **Share extension:** "Share to Whenture" from Mail, Photos and Files, feeding the same parser as forwarded emails
- **Wallet:** PassKit to add airline and booking passes when they're provided
- **Shortcuts and Siri:** App Intents for "What's next?" and "Open today's plan"
- **Directions:** deep links, not embedded navigation. Google Maps URLs (`/maps/dir/?api=1&origin=…&destination=…&travelmode=transit`) and Apple Maps (`maps.apple.com/?saddr=…&daddr=…&dirflg=r`), using coordinates once places are real
- **iPad:** parked. SwiftUI makes a proper iPad layout possible later from the same app (side-by-side panes, drag and drop, multiple windows); keep views adaptive from the start so it's not a rewrite

### Android

The web app, installable as a PWA, covers Android travelers for now (view the itinerary, comment, suggest, forward bookings). Revisit native Android only when someone actually needs it.

### API and background work

- **API: Hono** on Node 24, written to Web standards so it isn't tied to a runtime or host. Chosen on measured speed and memory; NestJS and Express were measured and rejected. Bun measured faster still but was rejected because its ecosystem support is still limited (code stack, section 2 and appendix)
- **Database: Postgres 18** with Drizzle. Postgres because the data is relational, the sync engine needs logical replication, geo queries may need PostGIS, and every host supports it
- **Jobs:** pg-boss queues and cron schedules on the same Postgres, run by `apps/worker`. Anything slow goes there: parsing bookings, re-estimating travel times, notifications
- **Files:** `BlobStore` interface with the S3 API as the standard
- **Live updates** (optional, later): server-sent events per trip so open screens refresh when someone comments or the admin accepts a change. The phone already gets changes through sync

### LLM

An LLM API behind one `Llm` interface with per-feature models, budgets and logging:

- Small, cheap model: parsing bookings, classifying places (cash only? reservable?), short tips
- Larger model: prompts that fill screens ("somewhere new without spending too much", "let's go local"), itinerary suggestions
- Structured output only (JSON schemas validated with zod); the model never takes actions directly
- Prompt caching for the preference profile; a daily cost cap with an alert

### Third-party data (each behind its own interface)

- **Flight and hotel prices:** our own scrapers (section 6), plus forwarded price-alert emails and the prices you actually paid
- **Flight status:** candidates AeroDataBox (small free tier) and FlightAware AeroAPI's personal tier
- **Travel times for a given day and hour:** a routing API that accepts a departure time (Google Routes API does, for both traffic-aware driving and transit)
- **Exchange rates:** T&T's API; Frankfurter as fallback
- **Holidays and climate:** Nager.Date (public holidays) and Open-Meteo (historical weather), both free
- **Places:** still open (section 7)

---

## 2. Sign-in

**Decided: provider-agnostic.** Our own `app_user` row (UUID v7) is the identity everything references; `user_identity` maps each sign-in method's `(issuer, subject)` to it. The API speaks only standard OpenID Connect: it runs the browser sign-in itself, and checks every token's signature against the issuer's published keys (`docs/adr/0004-server-side-sign-in.md`). So the sign-in provider is a later decision and can change without touching app data.

- **Candidates:** Better Auth inside the API; a hosted service (Clerk, Auth0, WorkOS, Supabase Auth, Cognito); a self-hosted server (Zitadel, Authentik); or our own minimal Apple + passkeys + email link
- **Development** uses a tiny local issuer, so the whole stack runs with no provider at all
- **iOS:** an `AuthClient` in Swift. Sign in with Apple and passkeys through Apple's AuthenticationServices framework; other providers through `ASWebAuthenticationSession` (standard OpenID Connect with PKCE)

**Sign-in methods**

- Sign in with Apple and Google (Apple matters on iOS: if the app offers Google sign-in, App Store rules expect an equally private option, and Apple's covers it)
- Email magic link as the fallback (uses the email sender in section 4)
- Passkeys for quick return sign-ins

**Sessions**

- Web: our own session in one httpOnly, secure cookie set by the API. It lasts 30 days from its last renewal, at most 180 days from sign-in, and ends on the server at sign-out
- iOS: short-lived access token (about 15 minutes) plus a rotating refresh token, in the Keychain; sent as a header on API requests
- Sync engine gets a short-lived token minted by the API from the session

**Trips, roles and invites**

- `trip_member(trip_id, user_id, role)`: `trip_member.role` accepts `admin`, `co_admin`, `traveler` and `viewer`. A read-only share link (no account needed) is a separate access grant: it creates neither a membership row nor access to a PowerSync membership bucket
- Invite = signed, expiring link (send by email or paste into Messenger or Viber). Opening it signs the person up or in and adds them to the trip
- Rules are enforced in one place (`packages/core/permissions`) and used by both the API and the sync rules, so a traveler's phone never even receives what they can't see

**Sensitive documents**

- Passports and visas: visible to the owner and the trip admins only
- On the phone, opening one asks for Face ID or the device passcode first
- In-app account deletion and data export (App Store requires deletion)

---

## 3. Offline and online access

**Principle:** the phone is local-first (it reads from its own database and syncs in the background); the web is online-first with a light offline cache for the current trip.

### Data sync

**Pick: PowerSync** (Postgres → SQLite on the device), to be confirmed in a one-week spike (pass criteria in the code stack, section 10). Its Swift SDK reached v1.0, and its web SDK covers the PWA. Open source and self-hostable, so it fits the agnostic rule.

- Writes go through our own API, so business rules (roles, admin approval, validation) stay on the server. Offline writes queue on the device and upload when back online, each with an idempotency key so retries are safe
- Needs only logical replication and read access on Postgres; no schema changes. Confirm the chosen database host allows logical replication
- Alternatives: a hand-rolled sync (pull changes by `updated_at`, push a mutation queue) is realistic here because the admin-approval model removes most conflicts; Zero or ElectricSQL are worth a look if PowerSync disappoints, but check for a Swift client first

**What syncs to each phone:** every trip you're a member of: days, stops, legs and their cached estimates, bookings (details, not price history), checklist, comments, suggestions, document metadata, your visit history and preference profile. Price history and other users' private documents stay on the server.

**Conflicts**

- Admin edits: last write wins per field, using server time
- Travelers never edit the plan directly; they create suggestions (append-only), so there's nothing to merge
- Comments: append-only
- Checklist ticks: last write wins

### Files (documents wallet)

- Stored privately behind `BlobStore`. The files of a booking go up and down through the API, never by a signed URL (`docs/adr/0005-booking-files.md`). Other documents, such as passports, come later with their own decision
- **Phone:** files for trips starting within 14 days, plus anything marked "keep offline", download automatically on Wi-Fi. Each file has a per-device downloaded flag (a local table, not synced), which drives the download icon; the trip switch sets the default for all its files. Stored in the app's private container with iOS Data Protection (complete protection for passports and visas); passports and visas also get their own encryption with a key held in the Keychain, unlocked with Face ID
- **Web:** online by default, with an opt-in to keep the current trip's boarding passes and tickets in the browser cache
- Boarding passes and booking QR codes are also saved to Apple Wallet or Google Wallet when the airline provides a pass

### Maps offline

- **MapLibre with Protomaps PMTiles**: map tiles as single files in file storage, one regional extract per city (Tokyo, Kyoto, Osaka), downloaded with the trip
- The day's stops, route lines and cached travel times are stored locally, so the map and timeline both work underground
- This choice interacts with the places provider (section 7): some providers don't allow their data on a third-party map

### Works offline vs. needs a connection

| Works offline                                       | Needs a connection                   |
| --------------------------------------------------- | ------------------------------------ |
| Itinerary, times, costs, maps for downloaded cities | Prompts and suggestions from the LLM |
| Documents, boarding passes, booking details         | Live flight status and alerts        |
| Checklist, comments and suggestions (queued)        | Price watch, new place search        |
| Switching transport (uses cached estimates)         | Fresh travel-time estimates          |

The app always shows its state: "Offline · last synced 2 hrs ago", and marks any estimate that's older than usual.

---

## 4. Email: sending and receiving

### Receiving (bookings)

- An inbound subdomain on our domain (e.g. `in.<domain>`), received by whichever inbound provider is chosen (candidates: Cloudflare Email Routing, SES inbound, Postmark inbound). Each adapter hands the raw message (standard MIME) to the `InboundMail` interface, so the pipeline is the same everywhere
- **Per-user forwarding address** (e.g. `u-7f3k2@in.<domain>`) so a forward is matched to the right person even when sent from a different email account. A list of each user's verified sender addresses is the backup check
- Pipeline (worker jobs):
  1. Check SPF/DKIM results, reject oversized or suspicious mail, save the raw email to file storage, queue a parse job
  2. Parser pulls text, HTML and PDF attachments; a small model extracts a fixed schema: type, provider, confirmation number, dates and times with time zones, route or property, travelers, price and currency, cancellation terms
  3. Match to a trip by dates and place; create a **pending** booking and the document; push "Confirm this booking?"
  4. Nothing replaces an estimate until the user taps Confirm (later, maybe auto-confirm high-confidence parses)
- **Uploads** (PDFs, screenshots and `.eml` files) go through the same parser. In development, uploading a `.eml` file stands in for the inbound provider
- **Treat every email as untrusted:** the model only extracts fields, has no tools, and its output is schema-validated. Emails can contain text written to manipulate an AI

### Sending

- What we send: magic links and verification, trip invites, a daily digest of comments, suggestions and decisions, and alerts by email only when push is off (price watch, checklist deadlines, tight connections)
- **Push is the main channel** (APNs; web push for the PWA); email is for sign-in, invites and digests
- **`Mailer` interface with SMTP as the standard**, so any provider works on day one; an API adapter can come later. Candidates: Resend, Postmark, SES, Cloudflare Email Sending (in beta). Sign-in emails can't fail, so pick an established provider for production. Development uses Mailpit, a local inbox
- Templates in React Email (`packages/emails`)
- Deliverability: send from its own subdomain (e.g. `mail.<domain>`) with SPF, DKIM and DMARC set up; keep it separate from the inbound subdomain

---

## 5. Analytics and telemetry

### Product analytics

**Pick: PostHog** behind an `Analytics` interface (events, funnels, feature flags and session replay; free tier is plenty at this size; self-hostable; iOS and web SDKs).

- Key funnel: year view → month view → dates picked → plan created → booking imported → trip taken
- Events (names are a starting point):
  - `screen_viewed`, `prompt_submitted` (screen, kind), `window_opened` (destination, month)
  - `dates_selected` (nights, lead time), `plan_created`, `stop_added` (source: manual, suggested, prompt), `transport_changed`
  - `suggestion_made` / `_accepted` / `_declined`, `comment_added`
  - `booking_imported` (source: email, upload, manual; parse_ok; fields_corrected), `budget_set`
  - `price_watch_alert_sent` / `_opened`, `offline_session` (length), `document_opened_offline`
- **Accuracy metrics**, which are this app's real quality bar:
  - Estimate vs. actual, per category, per trip
  - Planned vs. actual travel times (from confirmed stops or, with permission, location)
  - Booking parse accuracy (share of fields users had to fix)
  - Price watch: how often an alert was followed by a booking at or below the alerted price
- Session replay with everything masked by default on document screens (no passports or booking numbers in recordings)

### Errors and performance

- **Sentry** behind `ErrorReporter` for iOS (crash reports with dSYM uploads), web and the Node services, with release tracking. MetricKit on iOS for battery, launch time and hang reports
- **OpenTelemetry** for traces and metrics (export anywhere later); pino JSON logs with hashed user and trip IDs. Every request records handler time and database time separately
- Sync health: upload queue length, last sync age, failed uploads
- Scheduled health checks on the API, email-in and parser, alerting by push or ntfy

### LLM telemetry

- Per feature: tokens, cost, latency, failures, schema-validation failures, user corrections
- PostHog's LLM analytics or Langfuse; a daily spend alert

### Privacy

- No personal data in analytics events: no names, emails, passport or booking numbers, exact locations
- A clear privacy policy before anyone outside the family uses it (also needed for the app stores). If it opens up to others, look at the Philippine Data Privacy Act obligations

---

## 6. Data collection: our own scrapers

**Decision:** flight and hotel prices come from our own scrapers, not paid APIs. Built in **TypeScript with Playwright** (existing experience from Booking.com scraping). Personal use, low volume. The numbers they collect are analyzed by the Python job (`apps/analytics`).

### Targets

| Data           | Primary                                                                                                                                              | Secondary                                                                        | Notes                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Flight prices  | **Google Flights**: covers PAL, Cathay, Starlux, budget carriers; shows its own "typical price" range and a price graph                              | Airline sites, only for seat sales                                               | Airline sites (and KAYAK, Skyscanner) sit behind heavy bot protection; avoid unless needed |
| Hotel prices   | **Booking.com**                                                                                                                                      | **Agoda** (strong in Asia), **Google Hotels** (prices across many sites at once) | Filter to your usual class (4★ boutique) and neighborhoods                                 |
| Free alongside | Forwarded Google Flights price alerts and airline seat-sale newsletters (parsed by the email pipeline), your actual booking prices, T&T transactions |                                                                                  | Legal, free, personal                                                                      |

### Where it runs: the home server

- A `scraper` service in Docker Compose on the home server, next to its other services
- **Pull, not push.** Nothing has to reach in: the scraper claims `scrape_job` rows over an outbound database connection (`FOR UPDATE SKIP LOCKED`)
- **Light on memory:** one page at a time, browser restarted every 20 jobs, images and fonts blocked, and a free-memory check before each job

### How it scrapes

- **Read the data the page itself loads, not the screen.** Playwright listens to the page's network responses (the JSON behind the results) and parses those. It's far more stable than CSS selectors; the page layout is the fallback
- **Save every raw response** through `BlobStore` (the home server's disk in Phase 0). When a site changes, fix the parser and re-run it on saved responses; nothing is lost
- **Parser tests on saved responses** (fixtures), so a broken parser shows up in CI
- **Act like one patient person:** one job at a time, random pauses of several seconds, spread across the day, a persistent browser profile, normal locale (en-PH, Asia/Manila), never logged in
- **No CAPTCHA-solving services.** If a site pushes back, back off for hours and raise an alert
- **Cache hard:** a price checked an hour ago isn't checked again

### What gets checked, and how often

| Job                                                                                                                          | Frequency   | Volume (two people) |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------- |
| Month calendars for the MVP routes (Manila ↔ Tokyo, Hong Kong, Melbourne daily; Coron, Siargao every 2 days; next 12 months) | Daily       | 5 routes            |
| Exact dates for planned trips (price watch)                                                                                  | Twice a day | A few trips         |
| Hotels for planned trips (your class, your areas)                                                                            | Daily       | A few searches      |
| Hotels for the MVP cities by month (Tokyo, Hong Kong, Melbourne weekly; Coron, Siargao every 2 weeks)                        | Weekly      | 5 cities            |

The full list above would be about 40 to 80 page loads a day. Google blocked one search every 10 to 20 minutes on 17 Nov 2026, so Google Flights now runs at about six page loads a day, at least 2 hours apart, with the month calendars refreshed in rotation (STU-713). The full watchlist, schedules, pacing, scoring and milestones are kept in private notes.

### Health and fallbacks

- Success rate per source, tracked; an alert when it drops; a source pauses itself after repeated failures
- The app always shows how fresh a price is ("as of 6 hrs ago") and falls back to curated notes when data is stale
- Every source sits behind one interface (`PriceSource`: month calendar, exact dates, hotel search), so any single scraper can later be swapped for an API without touching the rest

### Boundaries

- These sites' terms don't allow scraping, so keep it to what the two of us use: no reselling, no public pages built on scraped prices
- If Whenture ever opens to other people, revisit this. That's the point where the legal and blocking risk changes, and where paid sources or affiliate programs may be worth it

---

## 7. Decide before writing code

1. **Places data and licensing (now the biggest open question).** Stops need hours, closed-for-good status, payment options, reservations, photos and typical visit length.
   - Google Places (New) has most of these fields, but Google's Maps Platform terms generally don't allow showing its content on a non-Google map or caching most of it long term. That collides with MapLibre offline maps. Check the current terms before committing
   - Alternatives: Mapbox (maps + search, offline support), Foursquare Places, Overture Maps (open data, fewer details)
   - Possible split: one provider for search and details, our own cached summaries (visit length, wait times, cash-only) generated from reviews and our own trips
2. **Flight and hotel prices.** Decided: our own scrapers (section 6). Until the price history fills in, the year and month views run on curated seasonal notes, labeled as estimates
3. **Data model:** drafted in `whenture-data-model.md` and `whenture-schema.ts` (the next MVP step after the scrapers). Money as integers in minor units plus currency, keeping the original currency and the rate used to convert it. Time as local date-time plus IANA time zone for stops, timestamps with time zone for flights (Melbourne and Sydney switch to daylight time in October, so trips in different seasons differ)
4. **Visit history sources.** Import past trips (the Wanderlog exports already parsed), match T&T card transactions to places, and count confirmed stops. Needs place matching across providers and spellings
5. **Notifications.** What's push, what's digest, quiet hours by trip time zone, and the iOS Live Activity for flights
6. **Security.** Encrypted passports and visas, private file storage with short-lived links, per-trip permissions, an audit log of plan changes, Postgres backups with point-in-time restore (on the home server in Phase 0: nightly `pg_dump` to a separate disk plus an off-site copy), data export
7. **Environments and delivery.** Dev (Docker Compose), staging, prod. A seeded Postgres per pull request (a database branch where the chosen host supports it, otherwise a container in CI). GitHub Actions for lint, types, tests, budgets and Playwright on web; Xcode Cloud or GitHub Actions on macOS for iOS builds, tests and TestFlight. No over-the-air updates on native iOS, so every app fix goes through TestFlight and App Review; keep server-driven where it helps (copy, tips, feature flags)
8. **Testing on real trips.** A second user acts as QA on each build. The first real trip is the realistic field test; an earlier trip can be used to note what you reach for and can't find
9. **Providers and running costs** (decided later, together): database host, file storage, sign-in, email in and out, where the API runs, places data. Fixed costs known now: Apple Developer Program ($99/year) and a domain. The rest is pay-per-use LLM, routing and flight-status calls; database, analytics and error tracking should fit free tiers at this size
10. **Name and domain.** Check the Whenture and TaraKailan domains, App Store name availability, and a trademark search (IPOPHL for the Philippines) before any branding work
11. **MVP cut.** Phase 0 first: the price scrapers, price history and scoring (its plan is kept in private notes), running on the home server before any app screen exists. Then the data model and performance foundation (`whenture-data-model.md`): schema, sync rules, indexes and speed budgets in CI. Then v1: year view and month view scored from that data, itinerary with costs, times, transport and day-fit, offline on iPhone, booking import, documents, checklist, flight day, price watch on planned trips, two-person trips. Later: more price sources and forecasting, route optimization, miles, bigger groups. Parked decisions: iPad layout, web app scope, what the first real trip runs on
12. **Swift learning plan.** Build the riskiest native pieces first as small spikes, so the learning happens on real problems: sync, offline maps, background downloads, a Live Activity

### First two weeks

1. **Phase 0 scaffold:** monorepo, `packages/db`, `apps/scraper` with capture mode, `apps/analytics` skeleton, Docker Compose for the home server
2. Data model and permissions in `packages/core` and `packages/db`, plus the Swift port's test fixtures
3. Spikes, one day each: PowerSync's Swift SDK against Postgres 18 in a bare SwiftUI app; MapLibre iOS + PMTiles offline on a Tokyo extract; a `.eml` of a real airline confirmation through the parser with a small, cheap LLM; a routing API call for a weekday 8 AM transit leg in Tokyo
4. API skeleton: Hono with the dev sign-in issuer, `createApp(deps)` with fakes, the first OpenAPI routes (year view, month view), the Swift client generated from them, and the latency budget running in CI
5. Provider shortlist and decisions: database host, sign-in, email, file storage, places (after the licensing check)
