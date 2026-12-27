"""Marks the end of a nightly run by bumping scores_version."""

from __future__ import annotations

import logging

import psycopg

log = logging.getLogger(__name__)

# One row per output table a nightly run writes (see the scores_version comment in schema.ts).
# window_score is added here when the scoring job writes it.
OUTPUTS = ("flight_price_latest", "route_month_stats")

BUMP_SQL = """
INSERT INTO prices.scores_version (name, version, built_at, run_seconds)
VALUES (%(name)s, 1, now(), %(run_seconds)s)
ON CONFLICT (name) DO UPDATE SET
  version = prices.scores_version.version + 1,
  built_at = now(),
  run_seconds = EXCLUDED.run_seconds
"""


def run(conn: psycopg.Connection[tuple[object, ...]], run_seconds: float) -> None:
    """Bumps the version of every output, in one transaction."""
    with conn.transaction():
        for name in OUTPUTS:
            conn.execute(BUMP_SQL, {"name": name, "run_seconds": run_seconds})
    log.info("scores_version bumped outputs=%s run_seconds=%.2f", ",".join(OUTPUTS), run_seconds)
