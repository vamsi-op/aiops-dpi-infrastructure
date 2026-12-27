"""Automatic scale-in: give back replicas a service no longer needs.

Nothing else removes them. Scale-out is triggered by an anomaly, but traffic returning to
normal is by definition not an anomaly, so a service scaled out for a surge kept its extra
replica until someone removed it by hand. This loop looks at sustained load instead.

A replica is removed only when all of these hold:

* the *peak* TPS over the idle window (not the average) would use at most
  `scale_in_max_load` of what the remaining replicas can serve. Scale-out acts at 80 % of
  capacity, and the gap between the two is what stops the count flapping;
* the window is fully covered by samples. Missing telemetry is not evidence of low load;
* no incident is open anywhere. A failing caller sends less traffic, which looks like idleness;
* a recent 1-hour forecast, if there is one, also fits in the remaining capacity;
* the service is not cooling down from another remediation.

One replica goes at a time, through the same safety rails and audit trail as every playbook.
Afterwards the service is checked, and the replica is put back if it got worse.
"""

from __future__ import annotations

import asyncio
import inspect
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from aiops_common.constants import (
    HEALING_COOLDOWN_KEY,
    ActionStatus,
    AiopsService,
    PlaybookName,
)
from aiops_common.log import get_logger
from aiops_common.schemas import HealingAction
from aiops_common.topology import get_topology

if TYPE_CHECKING:
    from .engine import HealingEngine

log = get_logger(str(AiopsService.HEALING_ENGINE))

CHECK_INTERVAL_SECONDS = 30.0
# Two metrics-agent samples must land after the change before it can be judged.
SETTLE_SECONDS = 35.0
# After a removal that made things worse, leave the service alone for this long. The normal
# failure cooldown is two minutes, which would repeat the same mistake 30 times an hour.
HOLD_AFTER_FAILURE_SECONDS = 1800
# A decision the rails block (dry-run, budget) is recorded once per this period, not on every
# check: the audit trail needs the decision, not 120 copies of it an hour.
BLOCKED_RECORD_SECONDS = 3600
# The predictor writes every 10 minutes. An older forecast says nothing about the next hour.
FORECAST_MAX_AGE_MINUTES = 30
MAX_ERROR_RATIO = 0.01
MAX_P99_SECONDS = 0.25


@dataclass(frozen=True)
class SustainedLoad:
    """Highest TPS seen over the idle window, and what all current replicas can serve."""

    peak_tps: float
    capacity_tps: float


def can_remove_one(
    load: SustainedLoad, replicas: int, *, max_load: float, forecast_peak_tps: float | None
) -> tuple[bool, str]:
    """Whether the remaining replicas would still be comfortable. Pure, so it is testable."""
    remaining = load.capacity_tps * (replicas - 1) / replicas
    if remaining <= 0:
        return False, "no capacity would remain"
    needed = max(load.peak_tps, forecast_peak_tps or 0.0)
    source = "forecast" if needed > load.peak_tps else "recent peak"
    share = needed / remaining
    detail = (
        f"{source} {needed:.1f} TPS is {share:.0%} of the {remaining:.1f} TPS "
        f"{replicas - 1} replica(s) can serve (limit {max_load:.0%})"
    )
    return share <= max_load, detail


def got_worse(before: dict[str, float], after: dict[str, float]) -> str | None:
    """Why the service is worse off after losing a replica, or None if it is fine."""
    if not after:
        return "no telemetry after the change"
    errors = after.get("error_ratio", 0.0)
    if errors > max(MAX_ERROR_RATIO, 2 * before.get("error_ratio", 0.0)):
        return f"error ratio rose to {errors:.2%}"
    p99 = after.get("latency_p99_seconds", 0.0)
    # Relative as well as absolute: central-ledger's healthy p99 sits just under the SLO.
    if p99 > max(MAX_P99_SECONDS, 1.3 * before.get("latency_p99_seconds", 0.0)):
        return f"p99 latency rose to {p99:.2f}s"
    return None


class IdleScaleIn:
    """Periodically removes one surplus replica from each idle service."""

    def __init__(self, engine: HealingEngine) -> None:
        self.engine = engine
        self.settings = engine.settings

    async def run(self) -> None:
        while True:
            await asyncio.sleep(CHECK_INTERVAL_SECONDS)
            for service in get_topology().services:
                try:
                    await self.check(service)
                except Exception as exc:  # noqa: BLE001 - one service must not stop the rest
                    log.warning("scale_in.check_failed", target=service, error=str(exc))

    async def check(self, service: str) -> HealingAction | None:
        """Remove one replica from `service` if it is idle. Returns the action, if any."""
        engine = self.engine
        replicas = await engine.executor.get_replica_count(service)
        if replicas <= self.settings.min_replicas:
            return None

        # Quietly wait out cooldowns: this is housekeeping, not a remediation being refused.
        # Its own key is separate, so removing a replica never delays the next scale-out.
        own_key = f"{service}:scale-in"
        for key in (service, own_key):
            if (await engine.safety._check_cooldown(key))[0]:
                return None
        if await engine.bus.get_flag(self._hold_key(service)):
            return None

        load = await engine.snapshot.sustained_load(
            service, self.settings.scale_in_idle_seconds
        )
        if load is None:
            return None
        idle, reason = can_remove_one(
            load,
            replicas,
            max_load=self.settings.scale_in_max_load,
            forecast_peak_tps=await self._forecast_peak(service),
        )
        log.debug("scale_in.evaluated", target=service, idle=idle, reason=reason)
        if not idle or await self._incident_open():
            return None

        action = HealingAction(
            playbook=PlaybookName.SCALE_IN_IDLE,
            target_service=service,
            platform=engine.platform,
            trigger_reason=(
                f"Idle for {self.settings.scale_in_idle_seconds // 60} min: {reason}"
            ),
            # Measured, not diagnosed: there is no root cause to be unsure about.
            confidence=1.0,
            dry_run=not self.settings.enabled,
            actual_replicas_before=replicas,
            actual_replicas_after=replicas,
            simulated_replicas_after=replicas - 1,
        )

        allowed, status, why = await engine.safety.check_all(
            service, action.confidence, playbook=action.playbook
        )
        if not allowed:
            if not await engine.bus.claim_flag(
                f"aiops:healing:scale-in-blocked:{service}",
                ttl_seconds=BLOCKED_RECORD_SECONDS,
            ):
                return None
            action.status = status
            action.result_message = why
            return await self._record(action)

        # `check_all` claimed the service, so no other remediation can start on it until the
        # claim is released below.
        try:
            await self._remove_replica(action, own_key)
        finally:
            await engine.bus.delete_flag(f"{HEALING_COOLDOWN_KEY}:{service}")
        return await self._record(action)

    async def _remove_replica(self, action: HealingAction, own_key: str) -> None:
        engine = self.engine
        service = action.target_service
        before = action.actual_replicas_before or 0
        action.before_snapshot = await engine.snapshot.capture(service)
        action.started_at = datetime.now(UTC)

        result: Any = await engine.playbook_executor.execute(action.playbook, service, {})
        metadata = getattr(result, "metadata", {})
        action.finished_at = datetime.now(UTC)
        action.result_message = result[1]
        action.status = metadata.get(
            "status", ActionStatus.SUCCEEDED if result[0] else ActionStatus.FAILED
        )
        action.execution_mode = str(metadata.get("execution_mode", "real"))
        action.actual_replicas_after = metadata.get("actual_replicas_after", before)

        if action.status == ActionStatus.SUCCEEDED:
            await asyncio.sleep(SETTLE_SECONDS)
            action.after_snapshot = await engine.snapshot.capture(
                service, since=action.finished_at
            )
            problem = got_worse(action.before_snapshot, action.after_snapshot)
            if problem is None and not await self._healthy(service):
                problem = "the remaining replicas are not healthy"
            if problem is None:
                action.result_message += " (Verified: errors and latency unchanged)"
            else:
                restored = await engine.executor.scale_service(service, before)
                action.status = ActionStatus.FAILED
                action.actual_replicas_after = await engine.executor.get_replica_count(service)
                action.result_message += f" (Undone: {problem}. {restored[1]})"

        succeeded = action.status == ActionStatus.SUCCEEDED
        await engine.safety.record_action_executed(
            own_key, success=succeeded, playbook=action.playbook
        )
        if not succeeded:
            await engine.bus.set_flag(
                self._hold_key(service), ttl_seconds=HOLD_AFTER_FAILURE_SECONDS
            )

    async def _record(self, action: HealingAction) -> HealingAction:
        action.parameters = {
            "root_cause": "idle_capacity",
            "execution_mode": action.execution_mode,
            "actual_replicas_before": action.actual_replicas_before,
            "actual_replicas_after": action.actual_replicas_after,
            "simulated_replicas_after": action.simulated_replicas_after,
        }
        await self.engine._persist_action(action)
        await self.engine._publish_action(action)
        log.info(
            "scale_in.recorded",
            target=action.target_service,
            action_id=action.action_id,
            status=action.status,
            reason=action.trigger_reason,
            message=action.result_message,
        )
        return action

    async def _healthy(self, service: str) -> bool:
        verdict: Any = self.engine.executor.service_healthy(service)
        return bool(await verdict if inspect.isawaitable(verdict) else verdict)

    async def _incident_open(self) -> bool:
        row = await self.engine.db.fetch_one(
            "SELECT 1 AS found FROM incidents " "WHERE status IN ('open', 'mitigating') LIMIT 1"
        )
        return row is not None

    async def _forecast_peak(self, service: str) -> float | None:
        row = await self.engine.db.fetch_one(
            """
            SELECT peak_predicted_tps FROM traffic_predictions
            WHERE service = :service AND horizon_hours = 1
              AND created_at > now() - make_interval(mins => :max_age)
            ORDER BY created_at DESC LIMIT 1
            """,
            {"service": service, "max_age": FORECAST_MAX_AGE_MINUTES},
        )
        return float(row["peak_predicted_tps"]) if row else None

    @staticmethod
    def _hold_key(service: str) -> str:
        return f"aiops:healing:scale-in-hold:{service}"
