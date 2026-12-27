"""Tests for the API gateway's own logic (no database or Redis required).

The gateway is mostly SQL plumbing, but two parts carry real decisions worth pinning
down: how a service's display status is derived, and how untyped database values are
normalised before they reach the UI.
"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

# `services/api_gateway` is on the path via the `pythonpath` setting in pyproject.toml,
# which applies to every service rather than being re-implemented per test module.
from api_gateway import health_rules, routes
from api_gateway.live import ConnectionManager
from api_gateway.repository import DashboardRepository, _json, _num


# ---------------------------------------------------------------------------
# Display health rules
# ---------------------------------------------------------------------------
def test_all_signals_nominal_is_healthy() -> None:
    status, reasons = health_rules.evaluate(
        {
            "error_ratio": 0.002,
            "latency_p99_seconds": 0.12,
            "cpu_utilisation_ratio": 0.35,
            "memory_utilisation_ratio": 0.5,
            "queue_depth": 2,
            "settlement_lag_seconds": 1.5,
        }
    )
    assert status == "healthy"
    assert reasons == []


def test_stale_wins_over_every_other_signal() -> None:
    # A service that stopped reporting must not be shown as healthy just because its
    # last known numbers were fine.
    status, reasons = health_rules.evaluate({"error_ratio": 0.0}, stale=True)
    assert status == "stale"
    assert reasons == ["no samples received recently"]


@pytest.mark.parametrize(
    ("snapshot", "expected"),
    [
        ({"error_ratio": 0.02}, "degraded"),
        ({"error_ratio": 0.08}, "critical"),
        ({"latency_p99_seconds": 0.4}, "degraded"),
        ({"latency_p99_seconds": 1.5}, "critical"),
        ({"memory_utilisation_ratio": 0.85}, "degraded"),
        ({"memory_utilisation_ratio": 0.95}, "critical"),
        ({"cpu_utilisation_ratio": 0.8}, "degraded"),
        ({"queue_depth": 250}, "critical"),
        ({"settlement_lag_seconds": 45}, "degraded"),
        ({"settlement_lag_seconds": 200}, "critical"),
    ],
)
def test_each_signal_can_trip_the_status(snapshot: dict[str, float], expected: str) -> None:
    status, reasons = health_rules.evaluate(snapshot)
    assert status == expected
    assert reasons, "a non-healthy status must explain itself"


def test_worst_signal_determines_the_status() -> None:
    # Memory is only at warning level, but the error ratio is critical; the tile must
    # show critical, not an average of the two.
    status, reasons = health_rules.evaluate(
        {"error_ratio": 0.09, "memory_utilisation_ratio": 0.85}
    )
    assert status == "critical"
    assert len(reasons) == 2


def test_reasons_name_the_metric_and_the_threshold() -> None:
    _, reasons = health_rules.evaluate({"memory_utilisation_ratio": 0.95})
    assert "memory" in reasons[0]
    assert "critical" in reasons[0]


def test_platform_status_is_the_worst_service() -> None:
    assert health_rules.worst_of(["healthy", "healthy", "degraded"]) == "degraded"
    assert health_rules.worst_of(["healthy", "critical", "degraded"]) == "critical"
    assert health_rules.worst_of(["healthy", "healthy"]) == "healthy"
    # A service with no data is less alarming than one actively degraded.
    assert health_rules.worst_of(["stale", "degraded"]) == "degraded"


def test_platform_status_with_no_services_is_unknown() -> None:
    assert health_rules.worst_of([]) == "unknown"


# ---------------------------------------------------------------------------
# Value normalisation
# ---------------------------------------------------------------------------
def test_json_decodes_a_string_column() -> None:
    # asyncpg returns jsonb as a string for raw text() queries, because it has no type
    # information to work from.
    assert _json('{"memory": 0.93}', {}) == {"memory": 0.93}


def test_json_passes_through_already_decoded_values() -> None:
    assert _json({"a": 1}, {}) == {"a": 1}
    assert _json([1, 2], []) == [1, 2]


def test_json_falls_back_on_malformed_input() -> None:
    assert _json("{not json", {}) == {}
    assert _json(None, []) == []


def test_num_handles_decimal_from_sum_aggregates() -> None:
    # sum() over a bigint column returns numeric, which arrives as Decimal and is not
    # JSON serialisable.
    value = _num(Decimal("137.52"))
    assert isinstance(value, float)
    assert value == pytest.approx(137.52)


def test_num_handles_none_and_junk() -> None:
    assert _num(None) == 0.0
    assert _num(None, 5.0) == 5.0
    assert _num("not a number") == 0.0
    assert _num("42.5") == pytest.approx(42.5)


# ---------------------------------------------------------------------------
# Row cleaning
# ---------------------------------------------------------------------------
def test_clean_anomaly_normalises_every_field() -> None:
    cleaned = DashboardRepository._clean_anomaly(
        {
            "anomaly_id": "anom_1",
            "score": Decimal("0.87"),
            "raw_score": Decimal("-0.42"),
            "threshold": None,
            "contributing_features": None,
            "feature_snapshot": '{"memory_utilisation_ratio": 0.93}',
            "feature_deviations": '{"memory_utilisation_ratio": 4.2}',
        }
    )
    assert cleaned["score"] == pytest.approx(0.87)
    assert cleaned["raw_score"] == pytest.approx(-0.42)
    assert cleaned["threshold"] == pytest.approx(0.65)  # default when null
    assert cleaned["contributing_features"] == []
    assert cleaned["feature_snapshot"] == {"memory_utilisation_ratio": 0.93}
    assert cleaned["feature_deviations"] == {"memory_utilisation_ratio": 4.2}


def test_clean_incident_normalises_arrays_and_hypotheses() -> None:
    cleaned = DashboardRepository._clean_incident(
        {
            "incident_id": "inc_1",
            "affected_services": None,
            "anomaly_ids": ["anom_1"],
            "action_ids": None,
            "hypotheses": '[{"category": "service", "target": "central-ledger", "confidence": "0.91", "summary": "s"}]',
        }
    )
    assert cleaned["affected_services"] == []
    assert cleaned["action_ids"] == []
    hypothesis = cleaned["hypotheses"][0]
    assert hypothesis["confidence"] == pytest.approx(0.91)
    # Missing optional keys are filled so the UI never has to guard for them.
    assert hypothesis["evidence"] == []
    assert hypothesis["correlated_metrics"] == {}


def test_clean_chaos_derives_timings() -> None:
    from datetime import UTC, datetime, timedelta

    start = datetime(2026, 8, 24, 12, 0, tzinfo=UTC)
    cleaned = DashboardRepository._clean_chaos(
        {
            "run_id": "chaos_1",
            "started_at": start,
            "detected_at": start + timedelta(seconds=38),
            "remediated_at": start + timedelta(seconds=161),
            "parameters": '{"cores": 2}',
        }
    )
    assert cleaned["time_to_detect_seconds"] == pytest.approx(38.0)
    assert cleaned["time_to_remediate_seconds"] == pytest.approx(161.0)
    assert cleaned["parameters"] == {"cores": 2}


def test_clean_chaos_timings_none_when_undetected() -> None:
    from datetime import UTC, datetime

    cleaned = DashboardRepository._clean_chaos(
        {
            "run_id": "chaos_2",
            "started_at": datetime(2026, 8, 24, 12, 0, tzinfo=UTC),
            "detected_at": None,
            "remediated_at": None,
            "parameters": None,
        }
    )
    # A missed detection must read as missing, not as zero seconds.
    assert cleaned["time_to_detect_seconds"] is None
    assert cleaned["time_to_remediate_seconds"] is None
    assert cleaned["parameters"] == {}


def test_chaos_start_request_model() -> None:
    from api_gateway.routes import DEFAULT_CHAOS_TARGETS, StartChaosRequest

    req = StartChaosRequest(experiment="cpu_hog")
    assert req.experiment == "cpu_hog"
    assert req.duration_seconds == 60
    assert DEFAULT_CHAOS_TARGETS["cpu_hog"] == "account-lookup-service"
    assert DEFAULT_CHAOS_TARGETS["kill_service"] == "central-ledger"
    assert DEFAULT_CHAOS_TARGETS["network_latency"] == "ml-api-adapter"
    assert DEFAULT_CHAOS_TARGETS["error_injection"] == "central-ledger"
    assert DEFAULT_CHAOS_TARGETS["bad_deploy"] == "quoting-service"


@pytest.mark.asyncio
async def test_inject_simulator_fault_mock() -> None:
    from unittest.mock import AsyncMock, patch

    from api_gateway.routes import _inject_simulator_fault

    mock_resp = AsyncMock()
    mock_resp.status_code = 200

    with patch("httpx.AsyncClient.post", new_callable=AsyncMock) as mock_post:
        mock_post.return_value = mock_resp
        success = await _inject_simulator_fault(
            target_service="account-lookup-service",
            experiment="cpu_hog",
            duration_seconds=30,
        )
        assert success is True
        mock_post.assert_awaited()


# ---------------------------------------------------------------------------
# Healing action rows
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("playbook", ["scale_out_preemptive", "scale_in_idle"])
def test_unrecorded_replica_counts_are_not_invented(playbook: str) -> None:
    """Regression: a blocked scale-out with no counts was displayed as "1 -> 2"."""
    cleaned = DashboardRepository._clean_action(
        {"playbook": playbook, "status": "skipped_cooldown", "parameters": "{}"}
    )
    assert cleaned["actual_replicas_before"] is None
    assert cleaned["actual_replicas_after"] is None


def test_recorded_replica_counts_are_kept() -> None:
    cleaned = DashboardRepository._clean_action(
        {
            "playbook": "scale_out_preemptive",
            "status": "succeeded",
            "actual_replicas_before": 2,
            "parameters": '{"actual_replicas_after": 3}',
        }
    )
    assert (cleaned["actual_replicas_before"], cleaned["actual_replicas_after"]) == (2, 3)


# ---------------------------------------------------------------------------
# Starting a chaos experiment
# ---------------------------------------------------------------------------
class FakeChaosRepo:
    def __init__(self) -> None:
        self.runs: list[dict[str, Any]] = []
        self.deployments: list[dict[str, Any]] = []

    async def record_chaos_run(self, **run: Any) -> dict[str, Any]:
        self.runs.append(run)
        return {**run, "started_at": datetime(2026, 11, 14, 12, 0, tzinfo=UTC)}

    async def record_deployment(self, **deployment: Any) -> None:
        self.deployments.append(deployment)


def _chaos_client(
    monkeypatch: pytest.MonkeyPatch, *, injected: bool
) -> tuple[TestClient, FakeChaosRepo, list[dict[str, Any]]]:
    async def inject(**_kwargs: Any) -> bool:
        return injected

    monkeypatch.setattr(routes, "_inject_simulator_fault", inject)
    monkeypatch.setattr(routes, "running_in_kubernetes", lambda: False)

    connections = ConnectionManager()
    frames: list[dict[str, Any]] = []

    async def capture(message: dict[str, Any]) -> None:
        frames.append(message)

    monkeypatch.setattr(connections, "broadcast", capture)

    app = FastAPI()
    app.include_router(routes.router)
    repo = FakeChaosRepo()
    app.state.repository = repo
    app.state.connections = connections
    return TestClient(app), repo, frames


def test_failed_injection_is_reported_and_records_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression: the run was recorded anyway and later counted as a missed detection."""
    client, repo, frames = _chaos_client(monkeypatch, injected=False)
    response = client.post("/api/chaos", json={"experiment": "bad_deploy"})

    assert response.status_code == 502
    assert "quoting-service" in response.json()["detail"]
    assert (repo.runs, repo.deployments, frames) == ([], [], [])


def test_started_experiment_is_pushed_to_live_clients(monkeypatch: pytest.MonkeyPatch) -> None:
    """Regression: the route looked up an app.state name that was never set."""
    client, repo, frames = _chaos_client(monkeypatch, injected=True)
    response = client.post("/api/chaos", json={"experiment": "cpu_hog"})

    assert response.status_code == 200
    assert len(repo.runs) == 1
    assert [frame["type"] for frame in frames] == ["chaos"]
    # The dashboard's activity feed reads these three from a ChaosRun.
    data = frames[0]["data"]
    assert (data["experiment"], data["target_service"], data["status"]) == (
        "cpu_hog",
        "account-lookup-service",
        "running",
    )
