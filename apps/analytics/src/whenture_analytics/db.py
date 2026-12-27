"""Database access: the connection and the nightly advisory lock."""

from __future__ import annotations

import logging
import os
from collections.abc import Generator
from contextlib import contextmanager

import psycopg
from psycopg import errors as pg_errors

log = logging.getLogger(__name__)

ANALYTICS_URL_ENV = "ANALYTICS_DATABASE_URL"

#: Advisory lock key shared with the scraper. The scraper holds it in shared mode (try, shared)
#: during each job; analytics takes it exclusively, so a nightly run never overlaps a scrape job.
LOCK_KEY = 4242

DEFAULT_LOCK_TIMEOUT_SECONDS = 300.0


class ConfigError(Exception):
    """A required setting is missing or unusable."""


class LockTimeoutError(Exception):
    """The exclusive advisory lock could not be taken in time."""


def database_url(environ: dict[str, str] | None = None) -> str:
    """Reads ANALYTICS_DATABASE_URL, failing with a clear message when absent or not a URL."""
    env = os.environ if environ is None else environ
    url = env.get(ANALYTICS_URL_ENV, "").strip()
    if not url:
        raise ConfigError(f"{ANALYTICS_URL_ENV} is not set")
    if not url.startswith(("postgres://", "postgresql://")):
        raise ConfigError(f"{ANALYTICS_URL_ENV} must be a postgres:// or postgresql:// URL")
    return url


def connect(url: str) -> psycopg.Connection[tuple[object, ...]]:
    """Opens an autocommit connection; jobs open their own explicit transactions."""
    try:
        return psycopg.connect(url, autocommit=True, application_name="whenture-analytics")
    except psycopg.OperationalError as error:
        # The message from libpq can echo the host and user, never the password.
        raise ConfigError(f"cannot connect with {ANALYTICS_URL_ENV}: {error}") from error


@contextmanager
def exclusive_lock(
    conn: psycopg.Connection[tuple[object, ...]],
    timeout_seconds: float = DEFAULT_LOCK_TIMEOUT_SECONDS,
) -> Generator[None]:
    """Holds the exclusive advisory lock 4242 for the block, waiting at most `timeout_seconds`.

    Uses a session-level lock on an autocommit connection, so it spans the whole run and is
    released explicitly (and implicitly if the connection drops).
    """
    timeout_ms = max(1, int(timeout_seconds * 1000))
    log.info("waiting for advisory lock key=%d timeout_s=%s", LOCK_KEY, timeout_seconds)
    conn.execute("SELECT set_config('lock_timeout', %s, false)", (f"{timeout_ms}ms",))
    try:
        conn.execute("SELECT pg_advisory_lock(%s)", (LOCK_KEY,))
    except pg_errors.LockNotAvailable as error:
        raise LockTimeoutError(
            f"could not take advisory lock {LOCK_KEY} within {timeout_seconds}s "
            "(a scraper job is probably still running)"
        ) from error
    finally:
        conn.execute("SELECT set_config('lock_timeout', '0', false)")
    log.info("advisory lock taken key=%d", LOCK_KEY)
    try:
        yield
    finally:
        conn.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))
        log.info("advisory lock released key=%d", LOCK_KEY)
