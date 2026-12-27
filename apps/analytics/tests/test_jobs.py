"""Each job against the seeded Postgres 18 container, run as the analytics login user."""

from __future__ import annotations

import logging
from datetime import date
from typing import cast

import pytest

from tests.conftest import Conn, Fixture
from whenture_analytics import finish
from whenture_analytics.jobs import month_stats, refresh_p25, window_scores


def p25_by_date(conn: Conn) -> dict[date, int | None]:
    rows = conn.execute(
        "SELECT depart_date, p25_minor FROM prices.flight_price_latest ORDER BY depart_date"
    ).fetchall()
    return {cast(date, d): cast(int | None, p) for d, p in rows}


def test_refresh_p25_uses_recent_observations_only(
    owner: Conn, analytics: Conn, seeded: Fixture
) -> None:
    assert refresh_p25.run(analytics) == 4
    values = p25_by_date(owner)
    # percentile_cont(0.25) of 3.0M, 3.2M, 3.4M, 3.6M is 3.15M; the 60 day old 1.0M is ignored.
    assert values[seeded.month1.replace(day=5)] == 3_150_000
    assert values[seeded.month1.replace(day=12)] == 3_250_000
    assert values[seeded.month1.replace(day=20)] == 3_350_000
    assert values[seeded.month2.replace(day=8)] == 3_650_000


def test_refresh_p25_is_idempotent(analytics: Conn, seeded: Fixture) -> None:
    assert refresh_p25.run(analytics) == 4
    assert refresh_p25.run(analytics) == 0


def test_refresh_p25_leaves_past_departures_alone(
    owner: Conn, analytics: Conn, seeded: Fixture
) -> None:
    owner.execute(
        "UPDATE prices.flight_price_latest SET depart_date = current_date - 1 "
        "WHERE depart_date = %s",
        (seeded.month2.replace(day=8),),
    )
    owner.execute(
        "UPDATE prices.flight_price_obs SET depart_date = current_date - 1 WHERE depart_date = %s",
        (seeded.month2.replace(day=8),),
    )
    assert refresh_p25.run(analytics) == 3


def test_month_stats_computes_and_upserts(owner: Conn, analytics: Conn, seeded: Fixture) -> None:
    assert month_stats.run(analytics) == 2
    rows = owner.execute(
        "SELECT month, median_minor, p25_minor, p75_minor, min_minor, samples, currency "
        "FROM prices.route_month_stats WHERE route_id = %s ORDER BY month",
        (seeded.route_id,),
    ).fetchall()
    # month1 latest prices: 3.6M, 3.7M, 3.8M (min seen is not used; price_minor is).
    assert rows[0] == (seeded.month1, 3_700_000, 3_650_000, 3_750_000, 3_600_000, 3, "PHP")
    assert rows[1] == (seeded.month2, 4_100_000, 4_100_000, 4_100_000, 4_100_000, 1, "PHP")

    owner.execute(
        "UPDATE prices.flight_price_latest SET price_minor = 5000000 WHERE depart_date = %s",
        (seeded.month2.replace(day=8),),
    )
    assert month_stats.run(analytics) == 2
    count = owner.execute("SELECT count(*) FROM prices.route_month_stats").fetchone()
    assert count == (2,)
    updated = owner.execute(
        "SELECT median_minor FROM prices.route_month_stats WHERE month = %s", (seeded.month2,)
    ).fetchone()
    assert updated == (5_000_000,)


def test_month_stats_with_no_data_writes_nothing(owner: Conn, analytics: Conn) -> None:
    owner.execute("TRUNCATE prices.flight_price_latest, prices.route_month_stats")
    assert month_stats.run(analytics) == 0


def test_window_scores_writes_nothing(
    owner: Conn, analytics: Conn, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.INFO):
        assert window_scores.run(analytics) == 0
    assert "not enough history" in caplog.text
    assert owner.execute("SELECT count(*) FROM prices.window_score").fetchone() == (0,)


def test_finish_bumps_scores_version(owner: Conn, analytics: Conn, seeded: Fixture) -> None:
    finish.run(analytics, run_seconds=1.5)
    finish.run(analytics, run_seconds=2.5)
    rows = owner.execute(
        "SELECT name, version, run_seconds FROM prices.scores_version ORDER BY name"
    ).fetchall()
    assert rows == [("flight_price_latest", 2, 2.5), ("route_month_stats", 2, 2.5)]
