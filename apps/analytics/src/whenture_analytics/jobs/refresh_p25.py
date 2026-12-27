"""Refreshes flight_price_latest.p25_minor from the last 30 days of observations."""

from __future__ import annotations

import logging

import psycopg

log = logging.getLogger(__name__)

LOOKBACK_DAYS = 30

# The p25 of every upcoming departure date, from the recent observations only. Bounded twice by
# date: observed_at prunes partitions, depart_date skips departures that already happened.
REFRESH_P25_SQL = """
UPDATE prices.flight_price_latest l SET p25_minor = s.p25
  FROM (SELECT route_id, cabin, filter, depart_date,
               percentile_cont(0.25) WITHIN GROUP (ORDER BY price_minor)::bigint AS p25
          FROM prices.flight_price_obs
         WHERE observed_at >= now() - make_interval(days => %(days)s)
           AND depart_date >= current_date
         GROUP BY 1, 2, 3, 4) s
 WHERE (l.route_id, l.cabin, l.filter, l.depart_date)
     = (s.route_id, s.cabin, s.filter, s.depart_date)
   AND l.p25_minor IS DISTINCT FROM s.p25
"""


def run(conn: psycopg.Connection[tuple[object, ...]], lookback_days: int = LOOKBACK_DAYS) -> int:
    """Returns the number of flight_price_latest rows whose p25 changed."""
    with conn.transaction():
        cur = conn.execute(REFRESH_P25_SQL, {"days": lookback_days})
        updated = cur.rowcount
    log.info("refresh_p25 done rows_updated=%d lookback_days=%d", updated, lookback_days)
    return updated
