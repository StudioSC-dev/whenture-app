"""The nightly run: lock, jobs, finish."""

from __future__ import annotations

import logging
import time

from whenture_analytics import db, finish
from whenture_analytics.jobs import month_stats, refresh_p25, window_scores

log = logging.getLogger(__name__)


def run(url: str, lock_timeout_seconds: float = db.DEFAULT_LOCK_TIMEOUT_SECONDS) -> None:
    """Runs every job while holding the exclusive scraper lock. Raises on any failure."""
    started = time.monotonic()
    with db.connect(url) as conn, db.exclusive_lock(conn, lock_timeout_seconds):
        refresh_p25.run(conn)
        month_stats.run(conn)
        window_scores.run(conn)
        finish.run(conn, run_seconds=time.monotonic() - started)
    log.info("nightly finished seconds=%.2f", time.monotonic() - started)
