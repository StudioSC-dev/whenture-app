\timing off
\echo '--- Q1 month view: one month of latest prices for a route'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON)
SELECT depart_date, price_minor, observed_at FROM prices.flight_price_latest
WHERE route_id = '00000000-0000-7000-8000-000000000001' AND cabin = 'economy' AND filter = 'preferred'
  AND depart_date BETWEEN '2027-02-01' AND '2027-02-28' ORDER BY depart_date;
\echo '--- Q2 how one date''s price moved (booking curve)'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON)
SELECT observed_at, price_minor FROM prices.flight_price_obs
WHERE route_id = '00000000-0000-7000-8000-000000000001' AND cabin = 'economy' AND filter = 'preferred'
  AND depart_date = '2027-02-17' ORDER BY observed_at DESC LIMIT 200;
\echo '--- Q3 nightly month stats for every route (from latest prices)'
EXPLAIN (ANALYZE, COSTS OFF, SUMMARY ON)
SELECT route_id, cabin, filter, date_trunc('month', depart_date) m,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY price_minor), percentile_cont(0.25) WITHIN GROUP (ORDER BY price_minor), count(*)
FROM prices.flight_price_latest GROUP BY 1,2,3,4;
\echo '--- Q4 nightly 25th percentile per date over the last 30 days of history'
EXPLAIN (ANALYZE, COSTS OFF, SUMMARY ON)
SELECT route_id, cabin, filter, depart_date, percentile_cont(0.25) WITHIN GROUP (ORDER BY price_minor)
FROM prices.flight_price_obs WHERE observed_at >= timestamptz '2026-10-17' GROUP BY 1,2,3,4;
\echo '--- Q5 itinerary for one trip (50k stops in the table), with each saved place''s stored details'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON)
SELECT s.*, p.details, p.details_version FROM app.stop s LEFT JOIN app.place p ON p.id = s.place_id
WHERE s.trip_id = '00000000-0000-7000-a000-000000000500' AND s.deleted_at IS NULL ORDER BY s.date, s.sort_key;
\echo '--- Q6 cost by category and currency for one trip (never adds two currencies together)'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON)
SELECT category, currency, sum(amount_minor) FROM app.cost_item
WHERE trip_id = '00000000-0000-7000-a000-000000000500' AND deleted_at IS NULL GROUP BY category, currency ORDER BY category, currency;
\echo '--- Trip list: one user''s live trips, newest first by id, one page plus one row'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON)
SELECT t.id, t.title, t.status, t.start_date, t.end_date, t.home_currency, t.version, m.role
FROM app.trip_member m
JOIN LATERAL (SELECT id, title, status, start_date, end_date, home_currency, version FROM app.trip
              WHERE id = m.trip_id AND deleted_at IS NULL LIMIT 1) t ON true
WHERE m.user_id = '00000000-0000-7000-9000-000000000501'
ORDER BY m.trip_id DESC LIMIT 51;
\echo '--- Bookings: one trip''s bookings with the stops linked to each, and the caller''s membership'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON)
SELECT m.role, (SELECT json_agg(json_build_object('id', b.id, 'details', b.details, 'stopIds', coalesce(l.stop_ids, '[]'::json)))
                FROM app.booking b
                LEFT JOIN (SELECT booking_id, json_agg(id) AS stop_ids FROM app.stop
                           WHERE trip_id = '00000000-0000-7000-a000-000000000500' AND booking_id IS NOT NULL AND deleted_at IS NULL
                           GROUP BY booking_id) l ON l.booking_id = b.id
                WHERE b.trip_id = '00000000-0000-7000-a000-000000000500' AND b.deleted_at IS NULL) AS bookings
FROM app.trip t JOIN app.trip_member m ON m.trip_id = t.id AND m.user_id = '00000000-0000-7000-9000-000000000501'
WHERE t.id = '00000000-0000-7000-a000-000000000500' AND t.deleted_at IS NULL;
