"""The scorecard's verdict: `scripts/chaos_demo.py` must fail when the platform did."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/chaos_demo.py"


@pytest.fixture(scope="module")
def demo() -> Any:
    spec = importlib.util.spec_from_file_location("chaos_demo", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules["chaos_demo"] = module  # dataclasses resolve annotations through it
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("playbook", "remediate_s", "side_effects", "expected"),
    [
        ("scale_out_preemptive", 48.0, [], True),
        # Regression: a surge answered with a restart was scored as a pass.
        ("restart_on_oom", 48.0, [], False),
        ("scale_out_preemptive", None, [], False),
        ("scale_out_preemptive", 48.0, ["restart_on_oom on quoting-service"], False),
    ],
)
def test_a_scenario_passes_only_with_the_right_action(
    demo: Any,
    playbook: str,
    remediate_s: float | None,
    side_effects: list[str],
    expected: bool,
) -> None:
    score = demo.Score("surge", "traffic_spike", "central-ledger", "add a replica")
    score.playbook, score.remediate_s, score.side_effects = playbook, remediate_s, side_effects
    assert demo.passed(score) is expected


def test_every_scenario_declares_its_right_playbooks(demo: Any) -> None:
    assert set(demo.RIGHT_PLAYBOOKS) == set(demo.SCENARIOS)
