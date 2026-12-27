"""PrometheusClient retry behaviour, against a mock transport (no Prometheus needed)."""

from __future__ import annotations

from collections.abc import Callable

import httpx
import pytest
from tenacity import wait_none

from aiops_common.errors import UpstreamQueryError
from aiops_common.promql import PrometheusClient

EMPTY = {"status": "success", "data": {"result": []}}


@pytest.fixture(autouse=True)
def no_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(PrometheusClient._get.retry, "wait", wait_none())  # type: ignore[attr-defined]


def client_for(
    handler: Callable[[httpx.Request], httpx.Response],
) -> tuple[PrometheusClient, list[httpx.Request]]:
    calls: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return handler(request)

    transport = httpx.MockTransport(record)
    http = httpx.AsyncClient(transport=transport, base_url="http://prometheus")
    return PrometheusClient(client=http), calls


async def test_recovers_from_a_dropped_connection() -> None:
    """Regression: `_get` converted the httpx error before tenacity saw it, so it never retried."""

    def flaky(request: httpx.Request) -> httpx.Response:
        if len(calls) < 3:
            raise httpx.ConnectError("down", request=request)
        return httpx.Response(200, json=EMPTY)

    client, calls = client_for(flaky)
    assert await client.instant("up") == []
    assert len(calls) == 3


async def test_server_errors_are_retried_then_reported() -> None:
    client, calls = client_for(lambda _r: httpx.Response(503))
    with pytest.raises(UpstreamQueryError):
        await client.instant("up")
    assert len(calls) == 3


async def test_a_bad_query_is_not_retried() -> None:
    client, calls = client_for(lambda _r: httpx.Response(400))
    with pytest.raises(UpstreamQueryError):
        await client.instant("up{")
    assert len(calls) == 1


async def test_a_timeout_is_not_retried() -> None:
    """Three full timeouts would overrun the agent's 15-second collection cycle."""

    def slow(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    client, calls = client_for(slow)
    with pytest.raises(UpstreamQueryError):
        await client.instant("up")
    assert len(calls) == 1
