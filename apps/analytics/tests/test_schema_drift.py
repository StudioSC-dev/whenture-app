"""The pydantic row models must match information_schema, so Python and Drizzle cannot drift."""

from __future__ import annotations

import types
import typing
from datetime import date, datetime
from typing import Any, get_args, get_origin
from uuid import UUID

import pytest

from tests.conftest import Conn
from whenture_analytics.models import ALL_MODELS, Row

PYTHON_TYPES: dict[str, type] = {
    "uuid": UUID,
    "date": date,
    "timestamp with time zone": datetime,
    "bigint": int,
    "integer": int,
    "smallint": int,
    "real": float,
    "text": str,
    "boolean": bool,
}


def unwrap(annotation: object) -> tuple[object, bool]:
    """Splits `X | None` into (X, True); anything else is (annotation, False)."""
    if get_origin(annotation) in (types.UnionType, typing.Union):
        members = [a for a in get_args(annotation) if a is not type(None)]
        assert len(members) == 1, f"unsupported union {annotation}"
        return members[0], True
    return annotation, False


@pytest.mark.parametrize("model", ALL_MODELS, ids=lambda m: m.table)
def test_model_matches_information_schema(analytics: Conn, model: type[Row]) -> None:
    columns = {
        str(row[0]): (str(row[1]), row[2] == "YES", str(row[3]))
        for row in analytics.execute(
            "SELECT column_name, data_type, is_nullable, udt_name FROM information_schema.columns "
            "WHERE table_schema = 'prices' AND table_name = %s",
            (model.table,),
        )
    }
    assert columns, f"prices.{model.table} not visible to the analytics role"
    assert set(model.model_fields) == set(columns), f"{model.table}: column names differ"

    for name, field in model.model_fields.items():
        data_type, nullable, udt_name = columns[name]
        annotation, optional = unwrap(field.annotation)
        where = f"{model.table}.{name}"
        assert optional == nullable, f"{where}: nullability differs (db nullable={nullable})"
        if data_type == "USER-DEFINED":
            labels = {
                row[0]
                for row in analytics.execute(
                    "SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid "
                    "WHERE t.typname = %s",
                    (udt_name,),
                )
            }
            assert get_origin(annotation) is typing.Literal, f"{where}: enum needs a Literal"
            assert set(get_args(annotation)) == labels, f"{where}: enum labels differ"
        elif data_type == "ARRAY":
            assert udt_name == "_text", f"{where}: unexpected array type {udt_name}"
            assert annotation == list[str], f"{where}: expected list[str]"
        elif data_type == "jsonb":
            assert annotation is Any, f"{where}: jsonb is Any"
        else:
            assert annotation is PYTHON_TYPES[data_type], f"{where}: type differs ({data_type})"
