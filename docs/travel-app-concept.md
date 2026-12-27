# Whenture: Concept Spec (v0, jump-off point)

**Name:** Whenture (working name). **Backup:** TaraKailan, from "Tara, kailan?" ("Let's go, when?"), which says exactly what the app does.

## One-line pitch

A standalone app, not an add-on or a feature bolted onto T&T, built to beat Wanderlog outright for us. The hook is timing: it tells you _when_ it's a good time to go somewhere before you've picked a trip, which doubles as the reason to open the app with nothing planned yet. That's the growth loop. Itinerary building, budgeting, and personalization all matter, but timing intelligence is the thing that makes this an app you check, not just a tool you fill in once a trip already exists.

## Why not just keep using Wanderlog

Wanderlog is good at the thing it does: stops, routes, day-by-day structure. It has no opinion on timing, no budget layer, and no memory of your preferences beyond what you manually type in. Every trip starts from zero, and you only ever open it once a trip is already decided. The gap this app fills is everything _around_ the itinerary, starting with the one Wanderlog never touches at all: whether now is actually a good time to go.

## Design principle: one tone, everywhere

The itinerary screen sets the bar: calm, simple, plain-spoken copy, no clutter. Every screen uses the same pieces:

- Top bar: back link on the left, the Whenture mark, actions (Settings, Share) on the right
- White cards on a warm off-white page, 16px corners, thin warm-grey borders
- One dark primary button per area; secondary actions as outlined buttons
- Pills for status ("Estimate", "Booked · actual", "Local", "Suggested", "Likely cash only")
- Green / amber / red only for meaning (good, mixed, avoid; cheaper, typical, pricier; room, full, packed), always with a word next to the color
- Short sentences that say what to do, not what the system did
- **Light and dark mode** from day one. Auto follows the phone or computer; Settings can force Light or Dark. Every color is a named token with a light and a dark value, so no screen hard-codes a color. A few things stay the same in both: white text on colored fills (pins, avatars, booked pills), the trip-soon banner and the lock-screen card, which are dark in both

## Prompts as starting points (any screen)

Every main screen has an "Ask Whenture" box. A prompt doesn't replace the screens; it fills them in, and each screen picks up where the last one left off.

**Scenario 1, from the year view:** "I just want to go somewhere new without spending too much."

1. Year view: "new" means destinations not in your trip history; "without spending too much" means ranked by trip total (flights + hotels at your preferred level), not flight price alone. The answer appears as a short card (e.g. "Seoul, mid-March · 5 nights, about ₱80K for 2"), with how the prompt was read, and the destination is added to the top of the year view with the winning month ringed
2. Month view: opens on that month with the ideal length pre-filled (e.g. 5 nights for one city) and the cheapest good departure pre-selected
3. Plan this trip: asks whether you want a pre-filled itinerary or to start blank

**Scenario 2, from the itinerary:** "For this 5 day trip, I don't want the usual destinations for tourists. Let's go local." The empty days fill with local picks weighted to your profile, each marked "Suggested", with **Keep all** and **Undo**. It respects standing preferences: the buffer day before flying home stays empty.

## Travelers and collaboration

**Group size drives everything.** Every trip has a traveler count, and every estimate, suggestion and alert uses it:

- Costs show the trip total and **per person**; rooms scale with the group (a group of 6 needs 3 rooms, not one)
- Suggestions check that a place can take the group: a 10-seat izakaya counter is fine for 2, flagged for 8 ("seats about 10, book the whole counter or split up"), and dropped for 20. Same for taxis (people per car), reservations (group bookings often need a deposit or a set menu) and tours
- Day-fit gets slower as the group grows (more time to order, pay and move)

**Roles, calendar-event style.** No chat: trip-goers already have a group chat elsewhere.

- **Admin:** the trip creator. Edits the plan, accepts or declines suggestions
- **Co-admin:** optional, for a partner who plans with you; same rights as the admin
- **Travelers:** see everything, comment on any stop or day, and **suggest a change** (add, remove, swap a stop, change the time or the transport). A suggestion shows as a before and after, like a proposed new time on a calendar invite
- The admin **accepts or declines**, with or without a note. Accepted changes apply and everyone sees what changed and who suggested it
- Travelers can mark **"I'll skip this one"** on a stop, like declining one event in a series. That stop's headcount and cost drop for them only
- One notification digest per day of comments, suggestions and decisions, not a ping per comment

**Per-traveler details**, set once and reused across trips:

- Their own flights when they arrive or leave separately
- Dietary needs or allergies, used to filter food suggestions (visible only to the admins)
- Their share of costs, for splitting (see expense splitting below)
- Their own documents and loyalty numbers

## The four pillars (in build order)

### 1. Timing intelligence: the hero feature, built first

This is the differentiator and the reason to open the app unprompted. Given a destination (or a shortlist, or no destination at all, just "show me what's good right now"), surface _when_ to go, scored across:

- **Historical airfare trends** for the relevant route (MNL to wherever), ideally by month/week, flagging known sale cadences per airline (PAL's Year-End Seat Sale in November, 12.12 Seat Sale, anniversary sale in March, etc.)
- **Historical hotel price trends** for the destination/neighborhood pattern you actually book (boutique/lifestyle, not flagship chains)
- **Crowd seasonality** for the destination, both to avoid peak-crowd windows and to deliberately catch something seasonal (truffle season, cherry blossom, etc. when that is the point of the trip)
- **Destination-local holidays** (so you are not walking into a national holiday crowd crush, or conversely catching a local festival on purpose)
- **Your own long-weekend calendar** (PH holidays + your own PTO/schedule), to surface short-trip windows you would not have thought to check
- **Activity vouchers/deals** (Klook, KKday, similar) relevant to the destination and dates under consideration

Output is not just "go in February," it is a tradeoff: "February is cheaper on flights but hotel X runs higher due to a local event; March loses the truffle window but hotels drop 15%."

**Screen 1: the year view (home).** A scrollable year-view calendar (rolling 12 months), each stretch shaded by how good a window it is to travel. One heatmap strip per destination, stacked vertically; scroll down for more destinations, with the month header pinned. "Ask Whenture" sits above the grid (Scenario 1). No itinerary has to exist yet for this screen to be useful; that's the point.

- **Trip-soon banner:** once a trip is a month away, a banner sits at the top of the year view: "In 24 days · Seoul, Mar 4 to 9", prep progress, the next thing to do, and buttons to Trip prep and the itinerary. During the trip it becomes "Today in Seoul · Day 2" and opens straight to today. Several trips close together stack, nearest first. A push notification goes out at the one-month mark too
- **Show local:** a switch next to the legend that adds Philippine destinations (e.g. Coron, Siargao, Baguio) to the grid, scored on local seasons: dry season, typhoon months, Holy Week and holiday crowds, festivals, plus your long weekends
- **Your trips**, below the calendar: Upcoming (booked, planning, idea) and Past, as cards. Past trips show visit markers ("3rd trip here") and open their recap. Planning sits below discovery on purpose: the top of the page is about where to go next

**Screen 2: the month view (tap any month).** That destination's month as a price calendar, patterned on Google Flights' date grid:

- Dates stay colored (cheaper / typical / pricier), relative to that month
- A short "why this month" banner carries over the year view's reasoning (e.g. Lunar New Year bump, local holidays)
- Three tabs: **Trip total** (flights for 2 + hotels), **Flights** (round trip for 2), **Hotels** (average nightly rate)
- **Dates are picked as a normal start/end range, Google Flights style.** Step 1: tap a departure date; each date is priced for the length of your last pick (10 nights by default, or the length a prompt suggested). Step 2: the calendar re-prices every later date as "the whole trip if you fly home that day"; tap a return date. Trip length comes from the range, never set separately
- Default prices are the **Preferred** average: your preferred full-service airlines and your hotel class (e.g. 4★)
- **Price display (Option D):** every date shows the Preferred price in bold with the cheapest-possible price (any airline incl. budget, any hotel rating) in grey under it. The gap is always visible, because the real question is "how much more am I paying for PAL and 4★?"
- A separate **Pinned only** toggle swaps the bold price to just the flights/properties you've pinned; grey stays cheapest-possible
- The side panel shows flights, hotels, total, the premium over cheapest-possible, and the gap to the month's cheapest trip, plus **Plan this trip**

### 2. Pathing and itinerary building

Table stakes, roughly what Wanderlog already does, but with costs, time and local knowledge on every stop. Entered from the month view's "Plan this trip".

**Screen 3: Plan this trip.** Wanderlog-style layout: collapsible days on the left, a map of the selected day on the right.

_Days_

- Each day: number, date, theme label and city, the day's cost, and a **day-fit meter**: hours planned (stops + travel) against your pace (shorter on arrival and departure days). States: Room to spare, Full, Packed
- **Pace is configurable:** Easy (8 hrs out, a rest break every 3 hrs, about 5 km of walking; for kids, seniors or slow trips), Usual (11 hrs), Packed (14 hrs, late nights welcome). Plus an optional walking limit per day; longer walks turn into a train or taxi suggestion. Each traveler has a default; a trip uses the gentlest traveler's settings unless the admin overrides it
- **Directions** on every leg between stops: Google Maps or Apple Maps, opened with the origin, destination and the chosen mode filled in. During the trip, the itinerary opens on today with a **Next up** card: the next stop, when to leave, and one Directions button
- Day tips when something is off or worth knowing: "Full day. After a 4.5 hr hike, a 60 min ride to Ebisu for dinner is a lot", "Emperor's Birthday: expect crowds at the major temples". A Packed example: Tokyo Disneyland and DisneySea on the same day (6+ hrs each, about 15 hrs with meals, lines and travel) gets a "split across two days" suggestion with a one-tap fix
- Empty days offer "Suggest stops" and "Add a place"

_Stops_

- A photo for every stop. Flights show the destination airport and terminal (e.g. Haneda Terminal 3, Kansai Terminal 1)
- **How long to allow** at each place ("Allow ~1.5 hrs")
- **Cost estimate for 2**: entry tickets, average meal price at that restaurant, cost per cup at a coffee spot, onsen entry, train fares. Local currency with a ₱ conversion. Flights and pinned hotels say "counted in flights and hotels" so nothing is double-counted; shopping asks for a budget instead of guessing
- **Restaurants**: typical wait at peak times for places with long queues, and reservation options (walk-in only, book ahead and how far ahead, which platform)
- **Local picks**: non-touristy, personalized stops (runs, hikes, neighborhood bathhouses, kissaten, Koreatowns) tagged "For runners", "For hikers", "Local". A "More like you" card on the side suggests more, each with how long to allow and a rough cost
- **Payment hints**: "Likely cash only, bring some yen" on small eateries, bathhouses and shrines
- **Planned times** on every stop ("9:40 to 11:10 AM", "Lands 3:00 PM", "Departs 12:30 PM"), with fixed times for meals and reservations and the gaps shown as "Free time · 2 hrs 40 min" or "Check-in and security"
- **Closed-that-day warnings** right on the stop ("closed on Fridays per its listed hours")
- **Visit markers**: a small, warm note on places you've been before ("3rd visit", "6th visit · practically regulars"). Visits are tracked per place from past trips, confirmed stops and matching card transactions, and kept as history
- **Open elsewhere**: Google Maps, Apple Maps and Search on Google for every stop
- **Suggestions from travelers** appear on the stop they change, as a before and after with Accept, Decline and Reply

_Getting between stops_

- Each leg shows mode, minutes and cost for 2. Tap **Change** to switch between train, bus, walk and taxi (like Wanderlog); the day's cost and day-fit update right away

_Insights for the destination_

- A "Paying in Japan" style card per trip, based on the kind of places on the plan:
  - City spots that take cards: use your lowest-forex card, with a sample conversion (e.g. ¥50,000 on a card with a 3.5% forex fee vs one with 1%, and how much you keep)
  - Cash-only spots: how many are on the plan and roughly how much cash to carry, plus where to withdraw (7-Eleven ATMs in Japan)
  - Transit: which card to tap in with (Suica in Apple Wallet, ICOCA)

_Comparisons with your usual_ (each toggleable in Settings)

- **Flights:** if you've flown the same route before, "12% cheaper / costlier than your usual on this route". First time on a route (as with Manila to Gimpo): say there's nothing to compare yet
- **Hotels:** only against past stays in the same area and a similar class. A 5★ splurge isn't compared against your usual 4★; it says "Not compared: a class above your usual stays"
- This answers "do I actually want this trip, or am I just thinking about it?"

_Budget card: estimate → working budget → actuals_

1. Totals flights + hotels (from the dates picked on the month view) + planned in-trip spend
2. **Use as budget** locks the total in as a working budget
3. As bookings come in (see Bookings below), each line is marked **Booked · actual** and the estimate is replaced by the actual price, with the old estimate kept as "est. ₱X"
4. The card shows the projected total (actuals + remaining estimates), a booked vs still-estimated bar, and how far under or over budget the trip is running
5. Tapping any estimate opens **Where the money goes**: a bar chart of the total by category (hotels, flights, food, getting around, wellness, activities and entry, shopping) with ₱ and % of total, plus a **How you eat** setting (Keep it lean / Usual / Don't cheap out) that rescales food across the trip. Useful for anyone deciding where to spend and where to save; for us, food is rarely where we save

### 3. LLM personalization layer

This is the part that makes both the timing suggestions and the itinerary suggestions feel tailored instead of generic. It needs a standing profile of travel preferences and tendencies, built and refined from real trip history, covering things like:

- Hotel style (boutique/lifestyle over flagship chains, specific neighborhood character over proximity to landmarks); this also defines the "Preferred" hotel class and the hotel comparisons
- Preferred airlines; this defines the "Preferred" airfare average and the flight comparisons
- Food patterns (named-dish specialists over general restaurants, standing cravings like Korean food abroad, what to avoid: viral/hyped spots, certain cuisines, ultra-fine-dining formats), plus the default "How you eat" level
- Activity style (DIY over structured tours, small/shared tours acceptable when they clearly earn their keep, large group tours a hard no)
- Running/hiking as a planned anchor, not an afterthought, down to gear-shopping patterns while traveling
- Usual day length, buffer-day habit, transit habits, shopping patterns, tipping norms, budget mode (lean multi-city vs. activity-heavy splurge)

The LLM's job is to turn prompts into filled screens (year view answer, pre-filled month, pre-filled days) and to produce suggestions and tradeoffs in that voice, not a generic "top 10 things to do" list. In practice this looks a lot like the running preference profile built up over many trip-planning conversations already; this spec is a decent proxy for what that profile needs on day one.

### 4. Budgeting and expense tracking, tied to T&T: last, deliberately

Lowest build priority: everything above has to work as a standalone app first. **T&T already has an API, so reuse it** rather than building a new budgeting backend: in-trip expenses get logged and tagged to the trip through it, actual vs. estimate per category flows back into the budget card, and post-trip actuals train the next estimate. The plan screen's working budget is the natural seed for the trip's budget in T&T.

## Bookings: getting actual prices in

Start the way Wanderlog does, plus uploads:

- **Forwarded emails:** each user forwards confirmations to an inbox address (e.g. trips@[your-domain]). An inbound email service on your own domain (provider chosen later; Cloudflare Email Routing is free and a likely candidate) hands each message to the parser
- **Uploads:** a PDF or screenshot of the confirmation, kept in private file storage
- **Parsing:** a small, cheap LLM pulls out the type, dates, route or property, passengers and price, then matches it to the trip by dates. The user sees what was read and taps Confirm, Edit or Wrong trip before the estimate is replaced
- **Manual entry** as the fallback
- Cost at two users is negligible; revisit if it grows

## Currency: conservative by default

- Never use hard-coded or remembered rates (e.g. PHP to USD at under ₱60 when it's actually ₱63 to ₱64)
- **Source: T&T's existing exchange-rate API** (same API as above). Fallback if a currency is missing there: Frankfurter, which is free and needs no key, and covers PHP. Move to a paid feed only if scale needs it
- **Conservative rate:** price estimates at the 30-day high plus a 2% cushion, rounded up, so they don't come in low. Example: JPY to PHP mid-market about ₱0.398 with a 30-day high of ₱0.401, so the app uses ₱0.41 per ¥1
- Show the rate used on screen with a one-tap explanation (mid-market today, 30-day high, cushion, source, last refresh)
- The cushion is a setting

## Alerts and notifications

- **Tight connections:** when a connecting itinerary leaves too little time between flights (e.g. 50 min in Incheon), warn before booking and again if a schedule change shortens it, offering the next flight out
- **Packed days**, **likely cash only**, **local holidays** and **seat sales** on the routes you're watching

## Settings (first pass)

Compare flights with your usual (on/off) · Compare hotels with your usual (on/off) · How you eat on trips · Usual day length · Currency cushion · Booking inbox address

## Worked example (use this to sanity-check the design)

Take a made-up trip, Seoul and Busan, 4 to 9 March 2030, as a test case:

- Flights: open-jaw (home airport to Seoul, Busan back home), no backtracking, business class redemption with miles for one leg, cash for the other
- Hotel pattern: boutique/lifestyle, not flagship, Seoul/Busan circuit
- Itinerary pattern: running/hiking anchors, specialty coffee rotation, named-dish specialists, theme-labeled days, buffer day before flying home

A good version of this app should already have flagged, months before it became a manual research problem: the seat sale window, the holiday price bump, the missing direct flight home from Busan (so it nudges toward another carrier), the miles math, the crowds on a public holiday, and which stops need cash, all without being walked through it turn by turn.

## Rough technical shape

The full version is in `whenture-tech-design.md` and `whenture-code-stack.md`. In short:

- Native iOS app in Swift (SwiftUI); a Vite + React web app that also covers Android as an installable PWA; a Hono API in TypeScript; Postgres 18 with Drizzle
- Price data collected by our own Playwright scrapers on the home server and analyzed nightly in Python, so the API only reads small precomputed scores (fast and lightweight by design)
- The iPhone app is local-first (SQLite on the phone, synced in the background) so the trip works offline
- Provider-agnostic: hosting, sign-in, email and file storage sit behind interfaces and are chosen later
- T&T's API for exchange rates and expenses
- LLM calls sit on top of structured data: scraping and APIs do the fact-finding; the LLM reads prompts, parses bookings, and writes suggestions in your voice

## Features adopted from Wanderlog, TripIt and other trip apps

All of these are in scope. The first group fixes things that cost us time on real trips; the second rounds out parity.

**Core**

1. **Offline access.** The itinerary, maps for the day, booking details and QR codes have to work underground and on a flaky eSIM. Wanderlog and TripIt both treat this as basic
2. **Opening hours and closures.** Warn when a stop is closed on the day it's planned (closed Wednesdays, holiday hours) or has closed for good. Both happen when planning by hand
3. **Pre-trip checklist with deadlines.** Built from the trip: visa (where the traveler's passport needs one, fitted around other trips that need the passport), arrival and departure registrations, travel tax, travel insurance, eSIM, transit cards, currency. Plus passport-expiry warnings
4. **Day-of flight help, built in.** Replaces Google flight tracking and Flighty's free tier:
   - Live flight status, delays, gate and terminal changes, baggage belt on arrival
   - Inbound aircraft tracking ("your plane is still in Seoul, likely 30 min late") as early warning
   - Check-in reminders when online check-in opens
   - **Leave for the airport by** times from the real departure, traffic predicted for that hour, check-in and bag-drop cut-offs, and your earliest acceptable wake-up. If a flight forces an earlier start, say so when you're picking flights, not the night before
   - Tight-connection warnings (already in the alerts)
5. **Places to visit list.** An unscheduled list of saved places, imported from Google Maps saved lists, that you drag into days
6. **Open elsewhere.** Every stop has: Open in Google Maps, Open in Apple Maps, Search on Google (reviews, menus, photos)
7. **Documents wallet.** Tickets, booking PDFs, boarding passes, visa, insurance, attached to the right trip and traveler, available offline. Forwarded and uploaded bookings land here automatically. Everyone on the trip finds files in one place instead of digging through email
   - **Offline:** a "Keep this trip offline" switch with the download size (on automatically two weeks before the trip), and a download icon on each file: cloud with an arrow when it's online only, a green check when it's on the device. Tap to download or remove one file
   - **Adding files:** Scan a document (the phone's built-in document scanner: auto-crop, flattening, multi-page PDF), Upload a file or photo, Forward an email, or Share to Whenture from Mail, Photos or Files. **No custom in-app camera:** the built-in scanners do paper documents better than a camera screen we'd build and maintain, and trip photos stay in the phone's own camera. Later, the post-trip recap can pull photos from the camera roll by date and place
8. **Miles and points.** Balances across Mabuhay, Asia Miles and KrisFlyer (and the Metrobank points that convert into them), plus "pay with miles or cash?" on each flight using the redemption chart, and how many months of points you'd need to get there
9. **Price watch on planned trips, before booking.** Once a trip has an estimate, watch it. Alert when flights or hotels for those dates drop below the estimate or the usual average, or when a seat sale opens on the route: "Flights for your Seoul dates are 14% under your estimate today." No alerts after something is booked. (Optional exception, off by default: hotels on free cancellation, where rebooking at the lower rate actually saves money)
10. **Expense splitting.** Needed once the trip has more than one household: who paid, who owes whom, settle up at the end. Goes through T&T's API

**Also in scope**

- Route optimization within a day: reorder stops to cut travel time, respecting fixed times (reservations, timed entry)
- Weather forecast on each day, feeding packing and indoor/outdoor swaps
- Packing list built from the trip (hike day means trail vests; cold month means layers; formal dinner means one nice outfit)
- Calendar export of flights and the day plan
- Read-only share link for people not on the trip
- Post-trip recap: actual vs. estimate, places visited, and an automatic update to "places you've been" for the year view
- Emergency info per destination: embassy, insurance hotline, nearest hospital to the hotel

## Travel times for the day of the trip, not today

Wanderlog estimates travel time as of the moment you open the app, so a leg planned for a Tuesday morning shows tonight's traffic. Whenture estimates each leg for **when it will actually happen**:

- Each leg has a planned departure time (from the previous stop's end time), and routing is asked for that date and time: transit uses the timetable for that day (weekday vs. weekend and holiday service), driving uses predicted traffic for that hour and day of week
- Legs show what they're based on: "Train · 22 min · for Thu, Feb 18, 9:40 AM"
- When a stop moves or a day is reordered, the legs around it are re-estimated for their new times
- Ranges where it matters ("taxi 25 to 40 min at 6 PM"), a single number where it doesn't
- Estimates are stored with the trip and refreshed on a schedule as the date gets closer (a timetable change, a holiday), not every time the screen opens, so the plan doesn't shift while you're reading it

**Deliberately skipping**

- Group chat (comments and suggestions are enough)
- Booking inside the app or affiliate deals pushed into suggestions
- Public travel guides and social feeds
- A free-form AI chat; prompts fill the screens instead

## Open questions

- ~~Flight/hotel price data source~~ Decided: our own Playwright scrapers on the home server (Google Flights, Booking.com, Agoda, Google Hotels), plus forwarded price alerts and actual booking prices. Curated notes cover the gap while history builds up
- Place data for stops (photos, hours, how long people stay, payment options, reservations): Google Places has fields for some of these but is paid and has attribution rules; durations and wait times probably start as curated + LLM-summarized from reviews. Photos need a source you're allowed to show
- Crowd/seasonality data has no clean API; starts as curated notes per destination
- Month view before live data exists: show price bands instead of exact figures, or hold it back?
- How much of the preference profile is inferred from trip history vs. set by hand
- How much a prompt may change on its own (fill empty days only, as in Scenario 2) vs. always asking first
- MVP scope for the year view: how many destinations by default, and whether scoring starts rule-based before the LLM touches it

## Suggested phasing

0. **Price data collection (MVP, starts first).** Our own scrapers on the home server collecting flight and hotel prices daily for the watchlist, building price history while everything else is built. The backbone of the app; the plan is kept in private notes.
   0b. **Data model and performance foundation (MVP, right after the scrapers).** The full schema, phone sync rules, indexes and speed budgets checked in CI, so every feature after it sits on a fast, scalable base. Full plan in `whenture-data-model.md`.
1. **Timing intelligence: year view + month view**, scored from the collected prices from day one, with curated notes (seasons, holidays, crowds) on top and "early estimate" labels until there's enough history. The growth-loop feature, so it leads.
2. **Itinerary builder** with per-stop costs, durations, transport modes, day-fit, traveler count, travel times for the planned day and hour, closure warnings, places-to-visit list, open in Maps/Google, and offline access.
3. **Bookings in:** forwarded emails, uploads, LLM parsing, estimate to actuals. Documents wallet, pre-trip checklist, day-of flight help and price watch alongside (price watch runs on the Phase 0 data).
4. **Travelers and collaboration:** invites, admin and co-admin, comments, suggest-a-change with accept/decline, "I'll skip this one".
5. **Miles and points:** balances, miles-or-cash per flight, months of points to go.
6. **Preference profile + prompts:** "Ask Whenture" on every screen, local picks, comparisons with your usual.
7. **Price data, round two:** more sources and destinations, forecasting fare dips (a Python analytics service if it earns its place), best-time-to-book advice.
8. **Also in scope:** route optimization, weather, packing list, calendar export, share link, post-trip recap, emergency info.
9. **T&T integration** through its existing API for in-trip expenses and splitting between travelers.
10. **Voucher/deal surfacing:** lowest priority; existing apps already do this reasonably well.
