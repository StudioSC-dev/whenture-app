"""Typed row models for the prices tables the analytics jobs read or write.

Each model mirrors one table in packages/db (Drizzle). tests/test_schema_drift.py compares the
fields to information_schema so the two sides cannot drift apart silently.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any, ClassVar, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict

Cabin = Literal["economy", "premium_economy", "business", "first"]
FareFilter = Literal["cheapest", "preferred"]
Score = Literal["good", "ok", "avoid"]


class Row(BaseModel):
    """Base for table rows. `table` is the prices.<name> the model mirrors."""

    model_config = ConfigDict(frozen=True)
    table: ClassVar[str]


class FlightPriceObs(Row):
    table: ClassVar[str] = "flight_price_obs"
    id: UUID
    observed_at: datetime
    source: str
    route_id: UUID
    origin: str
    dest: str
    depart_date: date
    return_date: date | None
    nights: int | None
    cabin: Cabin
    filter: FareFilter
    carriers: list[str] | None
    stops: int | None
    price_minor: int
    currency: str
    run_id: UUID | None


class FlightPriceLatest(Row):
    table: ClassVar[str] = "flight_price_latest"
    route_id: UUID
    cabin: Cabin
    filter: FareFilter
    depart_date: date
    nights: int | None
    price_minor: int
    currency: str
    observed_at: datetime
    obs_count: int
    min_seen_minor: int
    p25_minor: int | None


class RouteMonthStats(Row):
    table: ClassVar[str] = "route_month_stats"
    route_id: UUID
    cabin: Cabin
    filter: FareFilter
    month: date
    median_minor: int
    p25_minor: int
    p75_minor: int
    min_minor: int
    samples: int
    currency: str
    updated_at: datetime


class WindowScore(Row):
    table: ClassVar[str] = "window_score"
    destination_id: UUID
    month: date
    flight_index: float | None
    hotel_index: float | None
    trip_index: float | None
    adjustment: float
    score: Score
    reasons: Any
    reasons_version: int
    history_days: int
    updated_at: datetime


class ScoresVersion(Row):
    table: ClassVar[str] = "scores_version"
    name: str
    version: int
    built_at: datetime
    run_seconds: float | None


ALL_MODELS: tuple[type[Row], ...] = (
    FlightPriceObs,
    FlightPriceLatest,
    RouteMonthStats,
    WindowScore,
    ScoresVersion,
)
