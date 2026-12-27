"""Rebuilds route_month_stats from flight_price_latest."""

from __future__ import annotations

import logging

import psycopg

from whenture_analytics.models import RouteMonthStats

log = logging.getLogger(__name__)

# Currencies are never mixed: a group with more than one currency is skipped, not averaged.
STATS_SQL = """
SELECT route_id, cabin::text AS cabin, filter::text AS filter,
       date_trunc('month', depart_date)::date AS month,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY price_minor)::bigint AS median_minor,
       percentile_cont(0.25) WITHIN GROUP (ORDER BY price_minor)::bigint AS p25_minor,
       percentile_cont(0.75) WITHIN GROUP (ORDER BY price_minor)::bigint AS p75_minor,
       min(price_minor) AS min_minor,
       count(*)::int AS samples,
       min(currency) AS currency,
       now() AS updated_at
  FROM prices.flight_price_latest
 GROUP BY route_id, cabin, filter, date_trunc('month', depart_date)
HAVING count(DISTINCT currency) = 1
"""

CREATE_STAGE_SQL = """
CREATE TEMP TABLE route_month_stats_stage (LIKE prices.route_month_stats INCLUDING DEFAULTS)
  ON COMMIT DROP
"""

COPY_SQL = (
    "COPY route_month_stats_stage "
    "(route_id, cabin, filter, month, median_minor, p25_minor, p75_minor, min_minor, "
    "samples, currency, updated_at) FROM STDIN"
)

UPSERT_SQL = """
INSERT INTO prices.route_month_stats
  (route_id, cabin, filter, month, median_minor, p25_minor, p75_minor, min_minor,
   samples, currency, updated_at)
SELECT route_id, cabin, filter, month, median_minor, p25_minor, p75_minor, min_minor,
       samples, currency, updated_at
  FROM route_month_stats_stage
ON CONFLICT (route_id, cabin, filter, month) DO UPDATE SET
  median_minor = EXCLUDED.median_minor,
  p25_minor = EXCLUDED.p25_minor,
  p75_minor = EXCLUDED.p75_minor,
  min_minor = EXCLUDED.min_minor,
  samples = EXCLUDED.samples,
  currency = EXCLUDED.currency,
  updated_at = EXCLUDED.updated_at
"""

_COLUMNS = (
    "route_id",
    "cabin",
    "filter",
    "month",
    "median_minor",
    "p25_minor",
    "p75_minor",
    "min_minor",
    "samples",
    "currency",
    "updated_at",
)


def compute(conn: psycopg.Connection[tuple[object, ...]]) -> list[RouteMonthStats]:
    """Aggregates flight_price_latest into typed rows."""
    cur = conn.execute(STATS_SQL)
    return [RouteMonthStats.model_validate(dict(zip(_COLUMNS, row, strict=True))) for row in cur]


def run(conn: psycopg.Connection[tuple[object, ...]]) -> int:
    """Writes the stats with COPY into a temp table, then one upsert. Returns rows written."""
    rows = compute(conn)
    if not rows:
        log.info("month_stats nothing to write rows=0")
        return 0
    with conn.transaction():
        conn.execute(CREATE_STAGE_SQL)
        with conn.cursor() as cur, cur.copy(COPY_SQL) as copy:
            for row in rows:
                copy.write_row([getattr(row, column) for column in _COLUMNS])
        cur = conn.execute(UPSERT_SQL)
        written = cur.rowcount
    log.info("month_stats done rows_written=%d", written)
    return written
