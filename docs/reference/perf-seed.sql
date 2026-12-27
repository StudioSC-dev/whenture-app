-- Note (2026-11-17): on a database set up by ensure_partitions alone this seed fails, because its
-- April to November 2026 rows have no partitions. packages/db/seed/perf.sql creates them first.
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
-- App side at "many users" scale: 1,000 trips x 50 stops, 30 costs each
INSERT INTO app.app_user(id) SELECT ('00000000-0000-7000-9000-' || lpad(u::text,12,'0'))::uuid FROM generate_series(1,500) u;
INSERT INTO app.trip (id, owner_id, title, start_date, end_date)
SELECT ('00000000-0000-7000-a000-' || lpad(t::text,12,'0'))::uuid, ('00000000-0000-7000-9000-' || lpad((1+t%500)::text,12,'0'))::uuid,
       'Trip ' || t, date '2027-02-17', date '2027-02-27' FROM generate_series(1,1000) t;
INSERT INTO app.stop (trip_id, date, sort_key, title, kind, duration_min, tz, created_by)
SELECT t.id, t.start_date + (s % 11), lpad(s::text, 4, '0'), 'Stop ' || s, 'food', 60, 'Asia/Tokyo', t.owner_id
FROM app.trip t, generate_series(1,50) s;
INSERT INTO app.cost_item (trip_id, estimate_key, category, phase, status, amount_minor, currency, source, source_id)
SELECT t.id, 'stop:' || s, (array['food','transport','activities','hotels'])[1 + s % 4]::app.cost_category, 'in_trip', 'paid',
       (random()*500000)::bigint, 'JPY', 'manual', t.id::text || '-' || s
FROM app.trip t, generate_series(1,30) s;
ANALYZE;
