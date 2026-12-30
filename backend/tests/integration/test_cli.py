"""Comandos de administración contra la base de datos real."""

from __future__ import annotations

import asyncio
import subprocess
import sys
import uuid

import pytest
from cryptography.fernet import Fernet
from sqlalchemy.ext.asyncio import AsyncSession

from nexusflow.cli import create_admin
from nexusflow.core.config import get_settings
from nexusflow.integrations.crypto import CredentialCipher
from nexusflow.webhooks.models import WebhookSubscription
from tests.conftest import TEST_FERNET_KEY
from tests.integration.conftest import STRONG_PASSWORD, db_url, fetch_all, redis_url, run_db

pytestmark = pytest.mark.integration


@pytest.fixture(autouse=True)
def _cli_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NEXUSFLOW_DATABASE_URL", db_url())
    monkeypatch.setenv("NEXUSFLOW_REDIS_URL", redis_url())
    monkeypatch.setenv("NEXUSFLOW_SECRET_KEY", "cli" * 12)
    monkeypatch.setenv("NEXUSFLOW_CREDENTIALS_ENCRYPTION_KEYS", TEST_FERNET_KEY)
    get_settings.cache_clear()


def test_create_admin_creates_audited_admin() -> None:
    assert asyncio.run(create_admin("Root@Example.com", STRONG_PASSWORD)) == 0
    users = fetch_all("SELECT email, role FROM users")
    assert users == [{"email": "root@example.com", "role": "admin"}]
    actions = [r["action"] for r in fetch_all("SELECT action FROM audit_log")]
    assert actions == ["user.created_by_cli"]


def test_create_admin_rejects_duplicates_and_weak_passwords(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert asyncio.run(create_admin("root@example.com", STRONG_PASSWORD)) == 0
    assert asyncio.run(create_admin("ROOT@example.com", STRONG_PASSWORD)) == 1
    assert asyncio.run(create_admin("otro@example.com", "corta")) == 2
    errors = capsys.readouterr().err
    assert "ya existe" in errors
    assert "entre 12 y 128" in errors
    assert len(fetch_all("SELECT id FROM users")) == 1


def test_rotate_credentials_command_covers_webhooks(monkeypatch: pytest.MonkeyPatch) -> None:
    sid = uuid.uuid4()
    old = CredentialCipher(TEST_FERNET_KEY)

    async def seed(session: AsyncSession) -> None:
        session.add(
            WebhookSubscription(
                id=sid,
                name="ops",
                url="https://hooks.example.com",
                events=["run.failed"],
                secret_encrypted=old.encrypt(sid, "webhook-subscription", {"secret": "s"}),
            )
        )
        await session.commit()

    run_db(seed)
    new_key = Fernet.generate_key().decode()
    monkeypatch.setenv("NEXUSFLOW_CREDENTIALS_ENCRYPTION_KEYS", f"{new_key},{TEST_FERNET_KEY}")
    # En otro proceso, como en el servidor: aquí las pruebas ya han importado todos los modelos.
    result = subprocess.run(
        [sys.executable, "-m", "nexusflow.cli", "rotate-credentials"],
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr.decode(errors="replace")[-600:]
    [row] = fetch_all("SELECT secret_encrypted FROM webhook_subscriptions")
    assert CredentialCipher(new_key).decrypt(
        sid, "webhook-subscription", row["secret_encrypted"]
    ) == {"secret": "s"}
