"""The nightly entry point end to end, and its behaviour around the scraper's shared lock."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import psycopg
import pytest

from tests.conftest import Conn, Fixture, Urls, scores_versions
from whenture_analytics import db
from whenture_analytics.__main__ import EXIT_CONFIG, EXIT_LOCK_TIMEOUT, main

APP_ROOT = Path(__file__).resolve().parents[1]


def run_cli(url: str | None, *args: str) -> subprocess.CompletedProcess[str]:
    env = {k: v for k, v in os.environ.items() if k != db.ANALYTICS_URL_ENV}
    if url is not None:
        env[db.ANALYTICS_URL_ENV] = url
    return subprocess.run(
        [sys.executable, "-m", "whenture_analytics", "nightly", *args],
        cwd=APP_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


def test_nightly_end_to_end(urls: Urls, owner: Conn, seeded: Fixture) -> None:
    result = run_cli(urls.analytics)
    assert result.returncode == 0, result.stderr

    versions = scores_versions(owner)
    assert versions == {"flight_price_latest": 1, "route_month_stats": 1}
    p25 = owner.execute(
        "SELECT count(*) FROM prices.flight_price_latest WHERE p25_minor IS NOT NULL"
    ).fetchone()
    assert p25 == (4,)
    assert owner.execute("SELECT count(*) FROM prices.route_month_stats").fetchone() == (2,)
    assert "not enough history" in result.stderr

    assert run_cli(urls.analytics).returncode == 0
    versions = scores_versions(owner)
    assert versions == {"flight_price_latest": 2, "route_month_stats": 2}


def test_nightly_releases_the_lock(urls: Urls, owner: Conn, seeded: Fixture) -> None:
    assert run_cli(urls.analytics).returncode == 0
    held = owner.execute(
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = %s", (db.LOCK_KEY,)
    ).fetchone()
    assert held == (0,)


def test_missing_url_exits_with_a_clear_message() -> None:
    result = run_cli(None)
    assert result.returncode == EXIT_CONFIG
    assert "ANALYTICS_DATABASE_URL is not set" in result.stderr


def test_bad_url_exits_with_a_clear_message() -> None:
    result = run_cli("mysql://nope")
    assert result.returncode == EXIT_CONFIG
    assert "must be a postgres" in result.stderr


def test_unreachable_database_exits_non_zero() -> None:
    result = run_cli("postgresql://u:p@127.0.0.1:1/none?connect_timeout=2")
    assert result.returncode == EXIT_CONFIG
    assert "cannot connect" in result.stderr


def test_fails_cleanly_when_a_shared_lock_is_held(
    urls: Urls,
    owner: Conn,
    seeded: Fixture,
) -> None:
    with psycopg.connect(urls.owner, autocommit=True) as scraper:
        scraper.execute("SELECT pg_advisory_lock_shared(%s)", (db.LOCK_KEY,))
        started = time.monotonic()
        result = run_cli(urls.analytics, "--lock-timeout", "1")
        elapsed = time.monotonic() - started
        assert result.returncode == EXIT_LOCK_TIMEOUT
        assert "could not take advisory lock 4242" in result.stderr
        assert elapsed < 30
    # Nothing ran and nothing was bumped.
    assert owner.execute("SELECT count(*) FROM prices.scores_version").fetchone() == (0,)


def test_waits_for_a_shared_lock_then_runs(urls: Urls, owner: Conn, seeded: Fixture) -> None:
    scraper = psycopg.connect(urls.owner, autocommit=True)
    scraper.execute("SELECT pg_advisory_lock_shared(%s)", (db.LOCK_KEY,))

    def release() -> None:
        time.sleep(3)
        scraper.execute("SELECT pg_advisory_unlock_shared(%s)", (db.LOCK_KEY,))

    thread = threading.Thread(target=release)
    thread.start()
    try:
        result = run_cli(urls.analytics, "--lock-timeout", "60")
    finally:
        thread.join()
        scraper.close()
    assert result.returncode == 0, result.stderr
    assert owner.execute("SELECT count(*) FROM prices.scores_version").fetchone() == (2,)


def test_main_returns_exit_codes(
    urls: Urls, seeded: Fixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(db.ANALYTICS_URL_ENV, raising=False)
    assert main(["nightly"]) == EXIT_CONFIG
    monkeypatch.setenv(db.ANALYTICS_URL_ENV, urls.analytics)
    assert main(["nightly"]) == 0
