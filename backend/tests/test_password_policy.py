"""Tests for backend password policy enforcement, 422 redaction, and legacy logins."""

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.password_policy import SPECIAL_CHARACTERS, check_password_policy
from app.core.security import hash_password
from app.models.user import User


def test_special_characters_constant_has_exact_32_characters() -> None:
    """SPECIAL_CHARACTERS contains the exact 32 ASCII punctuation characters."""
    assert SPECIAL_CHARACTERS == r"""!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~"""
    assert len(SPECIAL_CHARACTERS) == 32
    assert len(set(SPECIAL_CHARACTERS)) == 32


@pytest.mark.parametrize(
    ("username", "password", "expected_message"),
    [
        ("alice_01", "valid-pass#2026", "Password must contain an uppercase letter"),
        ("alice_01", "VALID-PASS#2026", "Password must contain a lowercase letter"),
        ("alice_01", "ValidPass2026", "Password must contain a special character"),
        ("alice_01", "Valid Pass2026", "Password must contain a special character"),
        ("alice_01", "ValidPass1234", "Password must contain a special character"),
        ("alice_01", "ValidPass😀2026", "Password must contain a special character"),
        ("alice_01", "Val-Pass1", "String should have at least 10 characters"),
        ("alice_01", "Aa!" + ("é" * 35), "Password must not exceed 72 UTF-8 bytes"),
        ("alice_user1", "Alice_User1", "Password cannot be equal to username"),
    ],
)
async def test_register_rejects_each_unmet_password_rule_with_422(
    client: AsyncClient,
    username: str,
    password: str,
    expected_message: str,
) -> None:
    """Each rule is rejected independently with 422 and never echoes the password."""
    response = await client.post(
        "/auth/register",
        json={"username": username, "password": password},
    )
    assert response.status_code == 422
    body_text = response.text
    assert password not in body_text
    detail = response.json()["detail"]
    assert isinstance(detail, list)
    assert any(expected_message in item["msg"] for item in detail)


@pytest.mark.parametrize("special", list(SPECIAL_CHARACTERS))
async def test_register_accepts_every_allowed_special_character(
    client: AsyncClient,
    special: str,
) -> None:
    """Every character in the 32-character SPECIAL_CHARACTERS set satisfies the special rule."""
    username = f"special_{ord(special)}"
    password = f"ValidPass{special}26"
    assert check_password_policy(password, username) == []

    response = await client.post(
        "/auth/register",
        json={"username": username, "password": password},
    )
    assert response.status_code == 201


async def test_register_accepts_reference_valid_password(client: AsyncClient) -> None:
    """Valid-Pass#2026 satisfies all rules and registers cleanly."""
    response = await client.post(
        "/auth/register",
        json={"username": "valid_user_1", "password": "Valid-Pass#2026"},
    )
    assert response.status_code == 201


async def test_register_422_never_contains_submitted_password_for_any_failure_mode(
    client: AsyncClient,
) -> None:
    """Neither field-level nor model-level 422 responses leak the submitted password."""
    samples = [
        ("alice_01", "Short1!"),
        ("alice_01", "Ab!" + ("€" * 24)),
        ("alice_01", "weaklowercaseonly1!"),
        ("alice_user1", "Alice_User1"),
    ]
    for username, secret in samples:
        response = await client.post(
            "/auth/register",
            json={"username": username, "password": secret},
        )
        assert response.status_code == 422
        assert secret not in response.text


async def test_login_still_succeeds_for_legacy_weak_password(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Existing accounts created directly in DB with weak/short passwords can still log in."""
    legacy_password = "weak"
    user = User(
        username="legacy_user",
        password_hash=hash_password(legacy_password, rounds=4),
        display_name="Legacy User",
    )
    db_session.add(user)
    await db_session.commit()

    response = await client.post(
        "/auth/login",
        json={"username": "legacy_user", "password": legacy_password},
    )
    assert response.status_code == 200
    data = response.json()
    assert "access_token" in data
    assert "refresh_token" in data
