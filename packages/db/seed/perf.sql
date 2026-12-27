-- Performance seed only (not part of db:seed). Run after db:migrate, as the owner.
-- The observations below are fixed in late April to November 2026, which ensure_partitions (current
-- month onward) does not cover, so their partitions are created here first.
SET TimeZone = 'UTC';
DO $$
DECLARE m timestamptz;
BEGIN
  FOR m IN SELECT generate_series(timestamptz '2026-04-01', timestamptz '2026-12-01', interval '1 month') LOOP
    EXECUTE format('CREATE TABLE IF NOT EXISTS prices.%I PARTITION OF prices.flight_price_obs FOR VALUES FROM (%L) TO (%L)',
                   'flight_price_obs_' || to_char(m, 'YYYY_MM'), m, m + interval '1 month');
  END LOOP;
END $$;
-- 16 route/cabin/filter combos x 365 departure dates x 200 daily observations ~= 1.17M rows
CREATE TEMP TABLE combos AS
SELECT ('00000000-0000-7000-8000-' || lpad(r::text, 12, '0'))::uuid AS route_id, r,
       c::prices.cabin AS cabin, f::prices.fare_filter AS filter
FROM generate_series(1,5) r, unnest(array['economy','business']) c, unnest(array['cheapest','preferred']) f
WHERE NOT (r > 3 AND (c = 'business' OR f = 'preferred'));
INSERT INTO prices.flight_price_obs (observed_at, source, route_id, origin, dest, depart_date, nights, cabin, filter, price_minor, currency)
SELECT timestamptz '2026-05-01 06:00+08' + (o || ' days')::interval + (random()*interval '12 hours'),
       'google_flights', route_id, 'MNL', 'DST', date '2026-11-15' + d, 10, cabin, filter,
       (2000000 + r*300000 + (case when cabin='business' then 6000000 else 0 end)
         + 400000*sin(d/30.0) + random()*300000)::bigint, 'PHP'
FROM combos, generate_series(0,364) d, generate_series(0,199) o;
INSERT INTO prices.flight_price_latest (route_id, cabin, filter, depart_date, nights, price_minor, currency, observed_at, obs_count, min_seen_minor)
SELECT DISTINCT ON (route_id, cabin, filter, depart_date) route_id, cabin, filter, depart_date, nights, price_minor, currency, observed_at,
       count(*) OVER w, min(price_minor) OVER w
FROM prices.flight_price_obs
WINDOW w AS (PARTITION BY route_id, cabin, filter, depart_date)
ORDER BY route_id, cabin, filter, depart_date, observed_at DESC;
-- App side at "many users" scale: 1,000 trips x 50 stops, 30 costs and 10 bookings each, with one file a booking. Costs are in two currencies,
-- chosen by the item number (every third item is PHP, the rest JPY), so every trip has both and a
-- category holds items of each (item number mod 4 picks the category, mod 3 the currency).
INSERT INTO app.app_user(id) SELECT ('00000000-0000-7000-9000-' || lpad(u::text,12,'0'))::uuid FROM generate_series(1,500) u;
INSERT INTO app.trip (id, owner_id, title, start_date, end_date)
SELECT ('00000000-0000-7000-a000-' || lpad(t::text,12,'0'))::uuid, ('00000000-0000-7000-9000-' || lpad((1+t%500)::text,12,'0'))::uuid,
       'Trip ' || t, date '2027-02-17', date '2027-02-27' FROM generate_series(1,1000) t;
-- 10 bookings a trip, one for each of its first 10 stops: a return flight with every field filled, so the bookings
-- query is measured on full rows. Pending and with no price, so no cost item belongs to them. Booking b of trip t is
-- 00000000-0000-7000-b<b, 3 digits>-<t, 12 digits>.
INSERT INTO app.booking (id, trip_id, type, provider, confirmation_code, details, source, created_by)
SELECT ('00000000-0000-7000-b' || lpad(b::text, 3, '0') || '-' || right(t.id::text, 12))::uuid, t.id, 'flight',
       'Example Air', 'SEED' || b, jsonb_build_object('title', 'Booking ' || b, 'paid', false, 'note', 'Window seats',
         'price', NULL, 'parts', jsonb_build_array(
           jsonb_build_object('number', 'ZZ 428',
             'start', jsonb_build_object('date', '2027-02-17', 'time', '08:00', 'tz', 'Asia/Manila',
               'name', 'Manila', 'airport', 'MNL', 'terminal', '1', 'address', 'Pasay'),
             'end', jsonb_build_object('date', '2027-02-17', 'time', '13:20', 'tz', 'Asia/Tokyo',
               'name', 'Tokyo Haneda', 'airport', 'HND', 'terminal', '3', 'address', 'Ota')),
           jsonb_build_object('number', 'ZZ 427',
             'start', jsonb_build_object('date', '2027-02-27', 'time', '14:30', 'tz', 'Asia/Tokyo',
               'name', 'Tokyo Haneda', 'airport', 'HND', 'terminal', '3', 'address', 'Ota'),
             'end', jsonb_build_object('date', '2027-02-27', 'time', '18:40', 'tz', 'Asia/Manila',
               'name', 'Manila', 'airport', 'MNL', 'terminal', '1', 'address', 'Pasay')))),
       'manual', t.owner_id
FROM app.trip t, generate_series(1,10) b;
-- One file on each booking. The file and its object have the booking's id.
INSERT INTO app.document (id, trip_id, booking_id, kind, title, r2_key, mime, size_bytes, sha256, source)
SELECT b.id, b.trip_id, b.id, 'ticket', 'ticket.pdf', 'booking-files/' || b.trip_id || '/' || b.id, 'application/pdf',
       200000, repeat('0', 64), 'upload'
FROM app.booking b;
INSERT INTO app.stop (trip_id, date, sort_key, title, kind, duration_min, tz, created_by, booking_id)
SELECT t.id, t.start_date + (s % 11), lpad(s::text, 4, '0'), 'Stop ' || s, 'food', 60, 'Asia/Tokyo', t.owner_id,
       CASE WHEN s <= 10 THEN ('00000000-0000-7000-b' || lpad(s::text, 3, '0') || '-' || right(t.id::text, 12))::uuid END
FROM app.trip t, generate_series(1,50) s;
INSERT INTO app.cost_item (trip_id, estimate_key, category, phase, status, amount_minor, currency, source, source_id)
SELECT t.id, 'stop:' || s, (array['food','transport','activities','hotels'])[1 + s % 4]::app.cost_category, 'in_trip', 'paid',
       (random()*500000)::bigint, CASE WHEN s % 3 = 0 THEN 'PHP' ELSE 'JPY' END, 'manual', t.id::text || '-' || s
FROM app.trip t, generate_series(1,30) s;
ANALYZE;
