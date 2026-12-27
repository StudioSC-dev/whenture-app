"""Shared fixtures: a Postgres 18 container set up with the repo's real SQL.

The schema is built the same way `pnpm db:migrate` then `pnpm db:roles` do: every migration in
journal order (split on drizzle's statement-breakpoint marker), then sql/partitions.sql, then
sql/roles.sql. Jobs then run as `analytics_test`, a login user in whenture_analytics, so the
tests prove the role has the privileges the jobs need.
"""

from __future__ import annotations

import json
import secrets
from collections.abc import Generator
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import LiteralString, cast
from urllib.parse import quote, urlsplit, urlunsplit

import psycopg
import pytest
from psycopg import sql
from testcontainers.community.postgres import PostgresContainer

DB_PACKAGE = Path(__file__).resolve().parents[3] / "packages" / "db"
BREAKPOINT = "--> statement-breakpoint"

type Conn = psycopg.Connection[tuple[object, ...]]


@dataclass(frozen=True)
class Urls:
    owner: str
    analytics: str
    notebook: str


def migration_statements() -> list[str]:
    """Every migration statement, in journal order."""
    journal = json.loads((DB_PACKAGE / "migrations" / "meta" / "_journal.json").read_text())
    statements: list[str] = []
    for entry in sorted(journal["entries"], key=lambda e: e["idx"]):
        text = (DB_PACKAGE / "migrations" / f"{entry['tag']}.sql").read_text()
        statements.extend(s.strip() for s in text.split(BREAKPOINT) if s.strip())
    return statements


def raw_sql(text: str) -> sql.SQL:
    """Wraps repo SQL read from disk (trusted, committed files) for psycopg's typed API."""
    return sql.SQL(cast(LiteralString, text))


def with_login(url: str, user: str, password: str) -> str:
    parts = urlsplit(url)
    netloc = f"{quote(user)}:{quote(password)}@{parts.hostname}:{parts.port}"
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


@pytest.fixture(scope="session")
def urls() -> Generator[Urls]:
    container = (
        PostgresContainer("postgres:18", driver=None)
        .with_tmpfs_mount("/var/lib/postgresql")
        .with_command("postgres -c fsync=off")
    )
    with container:
        owner_url = container.get_connection_url()
        analytics_password = secrets.token_hex(12)
        notebook_password = secrets.token_hex(12)
        with psycopg.connect(owner_url, autocommit=True) as conn:
            for statement in migration_statements():
                conn.execute(raw_sql(statement))
            for name in ("partitions.sql", "roles.sql"):
                conn.execute(raw_sql((DB_PACKAGE / "sql" / name).read_text()))
            for user, password, group in (
                ("analytics_test", analytics_password, "whenture_analytics"),
                ("notebook_test", notebook_password, "whenture_notebook"),
            ):
                conn.execute(
                    sql.SQL("CREATE ROLE {} LOGIN PASSWORD {} IN ROLE {}").format(
                        sql.Identifier(user), sql.Literal(password), sql.Identifier(group)
                    )
                )
        yield Urls(
            owner=owner_url,
            analytics=with_login(owner_url, "analytics_test", analytics_password),
            notebook=with_login(owner_url, "notebook_test", notebook_password),
        )


@pytest.fixture
def owner(urls: Urls) -> Generator[Conn]:
    with psycopg.connect(urls.owner, autocommit=True) as conn:
        yield conn


@pytest.fixture
def analytics(urls: Urls) -> Generator[Conn]:
    """A connection as the analytics login user, the way the jobs get theirs."""
    with psycopg.connect(urls.analytics, autocommit=True) as conn:
        yield conn


def scores_versions(conn: Conn) -> dict[str, int]:
    rows = conn.execute("SELECT name, version FROM prices.scores_version").fetchall()
    return {str(name): int(version) for name, version in rows}  # pyright: ignore[reportArgumentType]


@dataclass(frozen=True)
class Fixture:
    route_id: str
    month1: date
    month2: date


def first_of_next_month(today: date) -> date:
    return (today.replace(day=1) + timedelta(days=32)).replace(day=1)


@pytest.fixture
def seeded(owner: Conn) -> Fixture:
    """A clean prices schema with one destination, one route and a few observations.

    Route MNL to Tokyo, economy, cheapest, in centavos. Departures: three dates in the next
    month (month1) and one in the month after (month2). Each date has four recent observations
    (prices 30000.00 to 36000.00 PHP, shifted per date) plus one old observation that the 30 day
    window must ignore. flight_price_latest holds the newest observation per date, p25 unset.
    """
    owner.execute(
        "TRUNCATE prices.flight_price_obs, prices.flight_price_latest, prices.route_month_stats, "
        "prices.window_score, prices.scores_version, prices.watch_route, prices.destination "
        "CASCADE"
    )
    # The old observation sits two months back, which has no partition by default.
    owner.execute("""
        DO $$
        DECLARE m timestamptz := date_trunc('month', now() - interval '60 days');
        BEGIN
          EXECUTE format(
            'CREATE TABLE IF NOT EXISTS prices.flight_price_obs_old PARTITION OF '
            'prices.flight_price_obs FOR VALUES FROM (%L) TO (%L)', m, m + interval '1 month');
        END $$
    """)
    destination_id = owner.execute(
        "INSERT INTO prices.destination (name, country, airports, default_nights, "
        "hotel_budget_share) VALUES ('Tokyo', 'JP', '{HND,NRT}', 10, 0.7) RETURNING id"
    ).fetchone()
    assert destination_id is not None
    route = owner.execute(
        "INSERT INTO prices.watch_route (origin, destination_id, airports, cabins, filters, "
        "nights, every_days, priority) VALUES ('MNL', %s, '{HND,NRT}', '{economy}', '{cheapest}', "
        "10, 1, 3) RETURNING id",
        (destination_id[0],),
    ).fetchone()
    assert route is not None
    route_id = str(route[0])

    month1 = first_of_next_month(date.today())
    month2 = first_of_next_month(month1)
    departures = [
        (month1.replace(day=5), 0),
        (month1.replace(day=12), 100_000),
        (month1.replace(day=20), 200_000),
        (month2.replace(day=8), 500_000),
    ]
    base = [3_000_000, 3_200_000, 3_400_000, 3_600_000]
    for depart, shift in departures:
        for hours, price in enumerate(base):
            owner.execute(
                "INSERT INTO prices.flight_price_obs (observed_at, source, route_id, origin, "
                "dest, depart_date, nights, cabin, filter, price_minor, currency) VALUES "
                "(date_trunc('month', now()) + make_interval(hours => %s), 'google_flights', "
                "%s, 'MNL', 'TYO', %s, 10, 'economy', 'cheapest', %s, 'PHP')",
                (hours, route_id, depart, price + shift),
            )
        owner.execute(
            "INSERT INTO prices.flight_price_obs (observed_at, source, route_id, origin, dest, "
            "depart_date, nights, cabin, filter, price_minor, currency) VALUES "
            "(now() - interval '60 days', 'google_flights', %s, 'MNL', 'TYO', %s, 10, "
            "'economy', 'cheapest', 1000000, 'PHP')",
            (route_id, depart),
        )
        owner.execute(
            "INSERT INTO prices.flight_price_latest (route_id, cabin, filter, depart_date, "
            "nights, price_minor, currency, observed_at, obs_count, min_seen_minor) VALUES "
            "(%s, 'economy', 'cheapest', %s, 10, %s, 'PHP', now(), 5, %s)",
            (route_id, depart, base[-1] + shift, base[0] + shift),
        )
    return Fixture(route_id=route_id, month1=month1, month2=month2)
