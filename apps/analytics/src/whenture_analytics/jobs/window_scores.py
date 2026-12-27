"""Window scores (placeholder until week 6, when there is enough history)."""

from __future__ import annotations

import logging

import psycopg

log = logging.getLogger(__name__)


def run(conn: psycopg.Connection[tuple[object, ...]]) -> int:
    """Writes nothing yet. Returns the number of rows written (always 0)."""
    del conn
    log.info("window_scores skipped: not enough history")
    return 0
