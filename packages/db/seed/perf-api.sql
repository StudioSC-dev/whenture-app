-- Performance seed for the API's two views (all figures made up). Run after seed/perf.sql, as the
-- owner. perf.sql fills prices for five route ids (00000000-0000-7000-8000-00000000000N, N = 1..5)
-- but creates no destinations or routes; this adds them, plus scores and one sign-in identity.
-- On the trip side it adds each trip's owner as its admin member, makes the perf user an admin of
-- 20 trips (481 to 500, the budget trip 500 among them), and gives the budget trip's 50 stops
-- coordinates, so its itinerary computes 39 walking legs (50 stops over 11 days).
SET TimeZone = 'UTC';
-- 50 destinations; the last 10 are local
INSERT INTO prices.destination (id, name, country, airports, is_local, default_nights, hotel_budget_share)
SELECT ('00000000-0000-7000-b000-' || lpad(d::text, 12, '0'))::uuid,
       'Perf Destination ' || lpad(d::text, 2, '0'), 'ZZ',
       CASE WHEN d <= 5 THEN ARRAY['DST'] ELSE ARRAY['D' || lpad(d::text, 2, '0')] END,
       d > 40, 10, 0.6
FROM generate_series(1, 50) d;
-- Routes from MNL for destinations 1 to 5, with perf.sql's route ids, cabins and filters:
-- routes 1 to 3 have economy and business x cheapest and preferred; routes 4 and 5 economy cheapest only
INSERT INTO prices.watch_route (id, origin, destination_id, airports, cabins, filters, nights, every_days, priority, active)
SELECT ('00000000-0000-7000-8000-' || lpad(r::text, 12, '0'))::uuid, 'MNL',
       ('00000000-0000-7000-b000-' || lpad(r::text, 12, '0'))::uuid, ARRAY['DST'],
       CASE WHEN r <= 3 THEN ARRAY['economy', 'business']::prices.cabin[] ELSE ARRAY['economy']::prices.cabin[] END,
       CASE WHEN r <= 3 THEN ARRAY['cheapest', 'preferred']::prices.fare_filter[] ELSE ARRAY['cheapest']::prices.fare_filter[] END,
       10, 1, r, true
FROM generate_series(1, 5) r;
-- One score per destination per month, 2026-11 to 2028-10 (24 months), three reasons each
INSERT INTO prices.window_score (destination_id, month, flight_index, hotel_index, trip_index, adjustment, score, reasons, reasons_version, history_days)
SELECT ('00000000-0000-7000-b000-' || lpad(d::text, 12, '0'))::uuid,
       (date '2026-11-01' + (m || ' months')::interval)::date,
       0.8 + ((d + m) % 7) * 0.05, 0.9 + ((d * m) % 5) * 0.04, 0.85 + ((d + 2 * m) % 6) * 0.04, 0,
       (ARRAY['good', 'ok', 'avoid'])[1 + (d + m) % 3]::prices.score,
       jsonb_build_array(
         jsonb_build_object('text', 'Flights are near the usual price', 'kind', 'price'),
         jsonb_build_object('text', 'Mild weather this month', 'kind', 'weather'),
         jsonb_build_object('text', 'A public holiday falls in the month', 'kind', 'holiday')),
       1, 20 + (d * m) % 120
FROM generate_series(1, 50) d, generate_series(0, 23) m;
-- One user with one sign-in identity for the budget run (issuer and subject are made up)
INSERT INTO app.app_user (id)
VALUES ('00000000-0000-7000-9000-000000000501');
INSERT INTO app.user_identity (user_id, issuer, subject)
VALUES ('00000000-0000-7000-9000-000000000501', 'https://dev.whenture.local', 'perf-user');
-- Every seeded trip's owner is its admin member, so the trip list reads trip_member by index
INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
SELECT t.id, t.owner_id, 'admin', 'Owner ' || t.title FROM app.trip t;
INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
SELECT ('00000000-0000-7000-a000-' || lpad(t::text, 12, '0'))::uuid,
       '00000000-0000-7000-9000-000000000501', 'admin', 'Perf User'
FROM generate_series(481, 500) t;
-- Coordinates in Tokyo for the budget trip's stops, a little apart by stop number
UPDATE app.stop
   SET place_snapshot = jsonb_build_object('v', 1, 'name', title, 'kind', 'restaurant',
         'lat', 35.68 + sort_key::int * 0.001, 'lng', 139.76 + sort_key::int * 0.0005)
 WHERE trip_id = '00000000-0000-7000-a000-000000000500';
ANALYZE;
