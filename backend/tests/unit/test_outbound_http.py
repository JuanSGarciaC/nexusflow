"""Peticiones salientes contra un servidor HTTP real: errores que no deben filtrar secretos ni
dejar el paso sin clasificar."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import httpx
import pytest

from nexusflow.engine.http_client import (
    EgressPolicy,
    FailureKind,
    HttpResult,
    OutboundHttpError,
    send_request,
)
from tests.support.partner import serve_partner

LOCAL = EgressPolicy(allow_http=True, allowed_private_hosts=frozenset({"127.0.0.1"}))


@pytest.fixture(scope="module")
def partner_url() -> Iterator[str]:
    with serve_partner() as url:
        yield url


async def _send(url: str, **overrides: Any) -> HttpResult:
    options: dict[str, Any] = {
        "method": "GET",
        "headers": {},
        "params": {},
        "json_body": None,
        "timeout_seconds": 5,
        "policy": LOCAL,
        **overrides,
    }
    async with httpx.AsyncClient(trust_env=False) as client:
        return await send_request(client, url=url, **options)


@pytest.mark.parametrize("value", ["Bearer s3cr3t\n", "Bearer s3cr3tñ"])
async def test_invalid_header_is_permanent_and_never_shows_the_secret(
    partner_url: str, value: str
) -> None:
    with pytest.raises(OutboundHttpError) as exc_info:
        await _send(f"{partner_url}/echo", headers={"Authorization": value})
    assert exc_info.value.kind == FailureKind.PERMANENT
    assert exc_info.value.error_class == "invalid_request"
    assert "s3cr3t" not in str(exc_info.value)


async def test_query_is_added_to_the_one_in_the_url(partner_url: str) -> None:
    result = await _send(f"{partner_url}/echo?page=1", params={"size": "20"})
    assert result.body["query"] == {"page": "1", "size": "20"}


async def test_corrupt_compressed_response_is_an_unknown_outcome(partner_url: str) -> None:
    with pytest.raises(OutboundHttpError) as exc_info:
        await _send(f"{partner_url}/bad-gzip")
    assert exc_info.value.kind == FailureKind.UNKNOWN


async def test_response_values_that_postgres_rejects_are_made_storable(partner_url: str) -> None:
    result = await _send(
        f"{partner_url}/raw-json", method="POST", content=rb'{"a\u0000":["\ud800"]}'
    )
    assert result.body == {"a\ufffd": ["\ufffd"]}
    # NaN e infinito no existen en JSON: se conserva el texto recibido.
    for raw in ('{"n":NaN}', '{"n":1e999}', "[" * 100_000):
        result = await _send(f"{partner_url}/raw-json", method="POST", content=raw.encode())
        assert result.body == raw
