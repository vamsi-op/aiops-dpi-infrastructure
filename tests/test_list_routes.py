"""The healing and RCA list endpoints send SQL that PostgreSQL can parse."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from sqlalchemy import text
from sqlalchemy.dialects.postgresql import asyncpg

from healing_engine.routes import list_actions
from rca_engine.routes import list_incidents


class RecordingDB:
    def __init__(self) -> None:
        self.query = ""

    async def fetch_all(self, query: str, _params: dict[str, Any]) -> list[dict[str, Any]]:
        self.query = query
        return []


@pytest.mark.parametrize(
    ("route", "state_name"), [(list_actions, "engine"), (list_incidents, "incident_manager")]
)
async def test_every_parameter_is_bound(route: Any, state_name: str) -> None:
    """Regression: SQLAlchemy does not bind `:status::text`, so it reached the server as is
    and every call failed with a syntax error."""
    db = RecordingDB()
    state = SimpleNamespace(**{state_name: SimpleNamespace(db=db)})
    await route(SimpleNamespace(app=SimpleNamespace(state=state)))

    compiled = str(text(db.query).compile(dialect=asyncpg.dialect()))
    assert ":" not in compiled
