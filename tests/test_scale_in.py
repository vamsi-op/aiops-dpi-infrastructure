"""Automatic scale-in: when a replica is given back, and everything that must prevent it."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from aiops_common.config import HealingSettings
from aiops_common.constants import HEALING_COOLDOWN_KEY, ActionStatus, PlaybookName
from healing_engine import scale_in
from healing_engine.executor import ScaleResult
from healing_engine.playbooks import PlaybookExecutor
from healing_engine.safety import SafetyRails
from healing_engine.scale_in import IdleScaleIn, SustainedLoad, can_remove_one, got_worse
from healing_engine.snapshot import MetricSnapshot

SERVICE = "central-ledger"
COOLDOWN = f"{HEALING_COOLDOWN_KEY}:{SERVICE}"
HEALTHY = {"error_ratio": 0.002, "latency_p99_seconds": 0.24}


class FakeRedis:
    """The flag and counter half of EventBus, in memory."""

    def __init__(self) -> None:
        self.flags: dict[str, str] = {}
        self.counts: dict[str, int] = {}
        self.client = self

    async def get_flag(self, key: str) -> str | None:
        return self.flags.get(key)

    async def set_flag(self, key: str, value: str = "1", *, ttl_seconds: int) -> None:
        self.flags[key] = value

    async def claim_flag(self, key: str, value: str = "1", *, ttl_seconds: int) -> bool:
        if key in self.flags:
            return False
        self.flags[key] = value
        return True

    async def delete_flag(self, key: str) -> None:
        self.flags.pop(key, None)

    async def incr_with_ttl(self, key: str, *, ttl_seconds: int) -> int:
        self.counts[key] = self.counts.get(key, 0) + 1
        return self.counts[key]

    async def decr(self, key: str) -> None:
        self.counts[key] -= 1


class FakeExecutor:
    def __init__(self, replicas: int) -> None:
        self.replicas = replicas
        self.calls: list[int] = []

    async def get_replica_count(self, _service: str) -> int:
        return self.replicas

    async def scale_service(self, _service: str, replicas: int) -> ScaleResult:
        before, self.replicas = self.replicas, replicas
        self.calls.append(replicas)
        return ScaleResult(
            True,
            f"Scaled from {before} to {replicas}",
            {
                "status": ActionStatus.SUCCEEDED,
                "execution_mode": "real",
                "actual_replicas_before": before,
                "actual_replicas_after": replicas,
            },
        )

    async def service_healthy(self, _service: str) -> bool:
        return True


class FakeSnapshot:
    def __init__(self) -> None:
        self.load: SustainedLoad | None = SustainedLoad(peak_tps=15.0, capacity_tps=120.0)
        self.after = dict(HEALTHY)

    async def sustained_load(self, _service: str, _seconds: int) -> SustainedLoad | None:
        return self.load

    async def capture(self, _service: str, since: Any = None) -> dict[str, float]:
        return dict(HEALTHY) if since is None else self.after


class FakeDB:
    def __init__(self) -> None:
        self.incident_open = False
        self.forecast: float | None = None

    async def fetch_one(self, query: str, _params: Any = None) -> dict[str, Any] | None:
        if "incidents" in query:
            return {"found": 1} if self.incident_open else None
        return None if self.forecast is None else {"peak_predicted_tps": self.forecast}


@pytest.fixture(autouse=True)
def no_settling(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(scale_in, "SETTLE_SECONDS", 0)


def build(*, replicas: int = 2, enabled: bool = True) -> tuple[IdleScaleIn, Any]:
    settings = HealingSettings(HEALING_ENABLED=enabled)
    bus = FakeRedis()
    executor = FakeExecutor(replicas)
    recorded: list[Any] = []

    async def persist(action: Any) -> None:
        recorded.append(action)

    async def publish(_action: Any) -> None:
        return None

    engine: Any = SimpleNamespace(
        settings=settings,
        platform="mojaloop",
        bus=bus,
        db=FakeDB(),
        executor=executor,
        snapshot=FakeSnapshot(),
        safety=SafetyRails(bus, settings),  # type: ignore[arg-type]
        playbook_executor=PlaybookExecutor(executor),  # type: ignore[arg-type]
        _persist_action=persist,
        _publish_action=publish,
        recorded=recorded,
    )
    return IdleScaleIn(engine), engine


# ---------------------------------------------------------------------------
# The decision
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("peak", "replicas", "forecast", "expected"),
    [
        (15.0, 2, None, True),  # 25 % of the one replica left
        (36.0, 2, None, True),  # exactly at the limit
        (37.0, 2, None, False),  # just over it
        (15.0, 2, 50.0, False),  # quiet now, but a rise is forecast
        (15.0, 2, 20.0, True),
        (60.0, 3, None, True),  # 50 % of the two left
    ],
)
def test_decision(peak: float, replicas: int, forecast: float | None, expected: bool) -> None:
    load = SustainedLoad(peak_tps=peak, capacity_tps=60.0 * replicas)
    idle, reason = can_remove_one(load, replicas, max_load=0.6, forecast_peak_tps=forecast)
    assert idle is expected, reason


def test_removal_never_lands_near_the_scale_out_trigger() -> None:
    """Scale-out acts at 80 % of capacity; the setting cannot be raised to meet it."""
    with pytest.raises(ValueError):
        HealingSettings(HEALING_SCALE_IN_MAX_LOAD=0.8)


def test_got_worse_tolerates_a_healthy_service_near_its_slo() -> None:
    assert got_worse(HEALTHY, {"error_ratio": 0.002, "latency_p99_seconds": 0.26}) is None
    assert got_worse(HEALTHY, {"error_ratio": 0.002, "latency_p99_seconds": 0.60})
    assert got_worse(HEALTHY, {"error_ratio": 0.05, "latency_p99_seconds": 0.24})
    assert got_worse(HEALTHY, {})


# ---------------------------------------------------------------------------
# Acting on it
# ---------------------------------------------------------------------------
async def test_idle_service_loses_one_replica_and_is_audited() -> None:
    """Regression: after a surge the extra replica stayed until someone removed it by hand."""
    loop, engine = build(replicas=3)
    action = await loop.check(SERVICE)

    assert engine.executor.calls == [2]  # one at a time, not straight to the minimum
    assert action is not None
    assert engine.recorded == [action]
    assert action.playbook == PlaybookName.SCALE_IN_IDLE
    assert action.status == ActionStatus.SUCCEEDED
    assert (action.actual_replicas_before, action.actual_replicas_after) == (3, 2)
    assert action.execution_mode == "real"


async def test_scale_in_waits_for_itself_but_never_delays_a_scale_out() -> None:
    loop, engine = build(replicas=3)
    await loop.check(SERVICE)
    assert await loop.check(SERVICE) is None
    assert engine.executor.calls == [2]

    allowed, _status, _reason = await engine.safety.check_all(SERVICE, 0.9)
    assert allowed


async def test_waits_while_another_remediation_is_cooling_down() -> None:
    loop, engine = build()
    engine.bus.flags[COOLDOWN] = "1"
    assert await loop.check(SERVICE) is None
    assert engine.executor.calls == []
    assert engine.bus.flags[COOLDOWN] == "1"  # someone else's claim is left alone


@pytest.mark.parametrize("blocker", ["minimum", "busy", "no_telemetry", "incident", "forecast"])
async def test_reasons_to_keep_every_replica(blocker: str) -> None:
    loop, engine = build(replicas=1 if blocker == "minimum" else 2)
    if blocker == "busy":
        engine.snapshot.load = SustainedLoad(peak_tps=50.0, capacity_tps=120.0)
    if blocker == "no_telemetry":
        engine.snapshot.load = None
    engine.db.incident_open = blocker == "incident"
    engine.db.forecast = 55.0 if blocker == "forecast" else None

    assert await loop.check(SERVICE) is None
    assert engine.executor.calls == []
    assert engine.recorded == []


async def test_replica_is_put_back_when_the_service_gets_worse() -> None:
    loop, engine = build()
    engine.snapshot.after = {"error_ratio": 0.08, "latency_p99_seconds": 0.24}
    action = await loop.check(SERVICE)

    assert engine.executor.calls == [1, 2]
    assert action is not None
    assert action.status == ActionStatus.FAILED
    assert action.actual_replicas_after == 2
    assert COOLDOWN not in engine.bus.flags  # healing may act on it at once

    # And it is not tried again as soon as the short failure cooldown ends.
    engine.bus.flags.pop(f"{COOLDOWN}:scale-in")
    assert await loop.check(SERVICE) is None


async def test_dry_run_is_recorded_once_and_changes_nothing() -> None:
    loop, engine = build(enabled=False)
    first = await loop.check(SERVICE)
    second = await loop.check(SERVICE)

    assert engine.executor.calls == []
    assert first is not None
    assert first.status == ActionStatus.SKIPPED_DRY_RUN
    assert (first.actual_replicas_after, first.simulated_replicas_after) == (2, 1)
    assert second is None
    assert len(engine.recorded) == 1


# ---------------------------------------------------------------------------
# Reading the load
# ---------------------------------------------------------------------------
class FakePrometheus:
    def __init__(self, *, samples: float) -> None:
        self.samples = samples

    async def scalar(self, query: str, default: float = 0.0) -> float:
        if query.startswith("count_over_time"):
            return self.samples
        if query.startswith("max_over_time"):
            return 14.7
        return 120.0


@pytest.mark.parametrize(
    ("samples", "known"), [(20, True), (18, True), (17, False), (0, False)]
)
async def test_a_window_with_gaps_is_not_evidence_of_low_load(
    samples: float, known: bool
) -> None:
    snapshot = MetricSnapshot(None, FakePrometheus(samples=samples))  # type: ignore[arg-type]
    load = await snapshot.sustained_load(SERVICE, 300)
    assert load == (SustainedLoad(14.7, 120.0) if known else None)
