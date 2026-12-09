"""Tests for P1.8: 30-day sliding refresh lifetime and retried-refresh grace window."""
import asyncio
import logging
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.auth import _find_grace_head, ensure_utc
from app.core.config import Settings, get_settings
from app.core.db import get_session_factory
from app.core.tokens import create_refresh_token, decode_token
from app.models.refresh_token import RefreshToken


@pytest.fixture
def grace_30() -> Iterator[None]:
    """Enable the 30-second refresh reuse grace window for the duration of a test."""
    settings = get_settings()
    previous = settings.refresh_reuse_grace_seconds
    settings.refresh_reuse_grace_seconds = 30
    try:
        yield
    finally:
        settings.refresh_reuse_grace_seconds = previous


async def _register_user(client: AsyncClient, username: str) -> str:
    res = await client.post(
        "/auth/register",
        json={"username": username, "password": "ValidPassword123!", "display_name": username},
    )
    assert res.status_code == 201, res.text
    return res.json()["user_id"]


async def _login_user(client: AsyncClient, username: str) -> dict:
    res = await client.post(
        "/auth/login",
        json={"username": username, "password": "ValidPassword123!"},
    )
    assert res.status_code == 200, res.text
    return res.json()


async def test_grace_on_retried_refresh_succeeds_and_preserves_other_sessions(
    client: AsyncClient,
    grace_30: None,
) -> None:
    """a. Retrying a recently rotated refresh token returns 200 and leaves other sessions intact."""
    username = "grace_user_a"
    await _register_user(client, username)
    session1 = await _login_user(client, username)
    session2 = await _login_user(client, username)

    token_a = session1["refresh_token"]
    other_refresh = session2["refresh_token"]

    # Normal rotation A -> B
    ref1 = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert ref1.status_code == 200
    assert ref1.json()["refresh_token"] != token_a

    # Retry with A within the grace window -> 200 with a brand new pair
    retry = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert retry.status_code == 200
    retry_body = retry.json()
    assert retry_body["token_type"] == "bearer"
    assert retry_body["expires_in"] == 900
    new_access = retry_body["access_token"]
    new_refresh = retry_body["refresh_token"]
    assert new_refresh != token_a
    assert new_refresh != ref1.json()["refresh_token"]

    # New access token works on /auth/me
    me_res = await client.get("/auth/me", headers={"Authorization": f"Bearer {new_access}"})
    assert me_res.status_code == 200
    assert me_res.json()["username"] == username

    # New refresh token works
    ref2 = await client.post("/auth/refresh", json={"refresh_token": new_refresh})
    assert ref2.status_code == 200

    # Other session's refresh token was NOT revoked
    other_ref = await client.post("/auth/refresh", json={"refresh_token": other_refresh})
    assert other_ref.status_code == 200


async def test_after_grace_window_triggers_reuse_revocation(
    client: AsyncClient,
    grace_30: None,
) -> None:
    """b. Presenting a rotated token 31 seconds after revocation triggers full revocation."""
    username = "grace_expired_user"
    user_id = uuid.UUID(await _register_user(client, username))
    session1 = await _login_user(client, username)
    await _login_user(client, username)  # second active session
    token_a = session1["refresh_token"]
    jti_a = uuid.UUID(decode_token(token_a, expected_type="refresh")["jti"])

    ref1 = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert ref1.status_code == 200

    # Backdate A's revoked_at to 31 seconds ago
    async with get_session_factory()() as db:
        await db.execute(
            update(RefreshToken)
            .where(RefreshToken.jti == jti_a)
            .values(revoked_at=datetime.now(UTC) - timedelta(seconds=31))
        )
        await db.commit()

    reuse_res = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert reuse_res.status_code == 401
    assert reuse_res.json() == {"detail": "refresh_reuse_detected"}

    # Every token belonging to the user must now be revoked
    async with get_session_factory()() as db:
        rows = (
            await db.execute(select(RefreshToken).where(RefreshToken.user_id == user_id))
        ).scalars().all()
        assert len(rows) >= 3
        assert all(row.revoked_at is not None for row in rows)


async def test_grace_zero_default_disables_grace(client: AsyncClient) -> None:
    """c. When grace is 0 (default test fixture), presenting A immediately triggers reuse."""
    assert get_settings().refresh_reuse_grace_seconds == 0
    await _register_user(client, "grace_zero_user")
    login_body = await _login_user(client, "grace_zero_user")
    token_a = login_body["refresh_token"]

    ref1 = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert ref1.status_code == 200

    reuse_res = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert reuse_res.status_code == 401
    assert reuse_res.json() == {"detail": "refresh_reuse_detected"}


async def test_logged_out_token_never_eligible_for_grace(
    client: AsyncClient,
    grace_30: None,
) -> None:
    """d. A token revoked by logout has no replaced_by_jti and is never eligible for grace."""
    user_id = uuid.UUID(await _register_user(client, "logout_grace_user"))
    login_body = await _login_user(client, "logout_grace_user")
    token_a = login_body["refresh_token"]

    logout_res = await client.post("/auth/logout", json={"refresh_token": token_a})
    assert logout_res.status_code == 204

    ref_res = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert ref_res.status_code == 401
    assert ref_res.json() == {"detail": "refresh_reuse_detected"}
    assert "access_token" not in ref_res.json()
    assert "refresh_token" not in ref_res.json()

    async with get_session_factory()() as db:
        rows = (
            await db.execute(select(RefreshToken).where(RefreshToken.user_id == user_id))
        ).scalars().all()
        assert len(rows) == 1
        assert rows[0].revoked_at is not None
        assert rows[0].replaced_by_jti is None


async def test_chain_of_three_and_chain_over_five_hops(
    client: AsyncClient,
    grace_30: None,
) -> None:
    """e. A -> B -> C resolves to C (leaving 1 live token); chains > 5 hops are refused."""
    user_id = uuid.UUID(await _register_user(client, "chain_user"))
    login_body = await _login_user(client, "chain_user")
    token_a = login_body["refresh_token"]

    ref_b = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert ref_b.status_code == 200
    token_b = ref_b.json()["refresh_token"]

    ref_c = await client.post("/auth/refresh", json={"refresh_token": token_b})
    assert ref_c.status_code == 200

    # Present A -> resolves through B to live head C -> issues D
    retry_a = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert retry_a.status_code == 200
    token_d = retry_a.json()["refresh_token"]
    jti_d = uuid.UUID(decode_token(token_d, expected_type="refresh")["jti"])

    async with get_session_factory()() as db:
        live_rows = (
            await db.execute(
                select(RefreshToken).where(
                    RefreshToken.user_id == user_id,
                    RefreshToken.revoked_at.is_(None),
                )
            )
        ).scalars().all()
        assert len(live_rows) == 1
        assert live_rows[0].jti == jti_d

    # Build a 5-hop chain (T0 -> T1 -> T2 -> T3 -> T4 -> T5) directly in DB: allowed
    user_5_id = uuid.UUID(await _register_user(client, "chain_5_user"))
    now = datetime.now(UTC)
    tokens_5 = [create_refresh_token(user_5_id) for _ in range(6)]
    async with get_session_factory()() as db:
        for idx, (_, jti, exp) in enumerate(tokens_5):
            is_last = idx == len(tokens_5) - 1
            db.add(
                RefreshToken(
                    jti=jti,
                    user_id=user_5_id,
                    expires_at=exp,
                    revoked_at=None if is_last else now,
                    replaced_by_jti=None if is_last else tokens_5[idx + 1][1],
                )
            )
        await db.commit()

    ok_5 = await client.post("/auth/refresh", json={"refresh_token": tokens_5[0][0]})
    assert ok_5.status_code == 200

    # Build a 6-hop chain (> 5 hops: U0 -> U1 -> U2 -> U3 -> U4 -> U5 -> U6): refused
    user_6_id = uuid.UUID(await _register_user(client, "chain_6_user"))
    tokens_6 = [create_refresh_token(user_6_id) for _ in range(7)]
    async with get_session_factory()() as db:
        for idx, (_, jti, exp) in enumerate(tokens_6):
            is_last = idx == len(tokens_6) - 1
            db.add(
                RefreshToken(
                    jti=jti,
                    user_id=user_6_id,
                    expires_at=exp,
                    revoked_at=None if is_last else now,
                    replaced_by_jti=None if is_last else tokens_6[idx + 1][1],
                )
            )
        await db.commit()

    refused_6 = await client.post("/auth/refresh", json={"refresh_token": tokens_6[0][0]})
    assert refused_6.status_code == 401
    assert refused_6.json() == {"detail": "refresh_reuse_detected"}

    async with get_session_factory()() as db:
        live_6 = (
            await db.execute(
                select(RefreshToken).where(
                    RefreshToken.user_id == user_6_id,
                    RefreshToken.revoked_at.is_(None),
                )
            )
        ).scalars().all()
        assert live_6 == []


async def test_grace_refuses_expired_chain_or_cross_user_head(
    client: AsyncClient,
    grace_30: None,
) -> None:
    """f. Expired token in chain, expired live head, or cross-user head is refused."""
    now = datetime.now(UTC)

    # 1. Expired intermediate token in A -> B -> C
    u1 = uuid.UUID(await _register_user(client, "exp_mid_user"))
    t_a, j_a, exp_a = create_refresh_token(u1)
    _, j_b, _ = create_refresh_token(u1)
    _, j_c, exp_c = create_refresh_token(u1)
    async with get_session_factory()() as db:
        db.add_all(
            [
                RefreshToken(
                    jti=j_a, user_id=u1, expires_at=exp_a, revoked_at=now, replaced_by_jti=j_b
                ),
                RefreshToken(
                    jti=j_b,
                    user_id=u1,
                    expires_at=now - timedelta(minutes=5),
                    revoked_at=now,
                    replaced_by_jti=j_c,
                ),
                RefreshToken(
                    jti=j_c, user_id=u1, expires_at=exp_c, revoked_at=None, replaced_by_jti=None
                ),
            ]
        )
        await db.commit()

    res_mid = await client.post("/auth/refresh", json={"refresh_token": t_a})
    assert res_mid.status_code == 401
    assert res_mid.json() == {"detail": "refresh_reuse_detected"}

    # 2. Expired live head in A -> B
    u2 = uuid.UUID(await _register_user(client, "exp_head_user"))
    t2_a, j2_a, exp2_a = create_refresh_token(u2)
    _, j2_b, _ = create_refresh_token(u2)
    async with get_session_factory()() as db:
        db.add_all(
            [
                RefreshToken(
                    jti=j2_a, user_id=u2, expires_at=exp2_a, revoked_at=now, replaced_by_jti=j2_b
                ),
                RefreshToken(
                    jti=j2_b,
                    user_id=u2,
                    expires_at=now - timedelta(seconds=10),
                    revoked_at=None,
                    replaced_by_jti=None,
                ),
            ]
        )
        await db.commit()

    res_head = await client.post("/auth/refresh", json={"refresh_token": t2_a})
    assert res_head.status_code == 401
    assert res_head.json() == {"detail": "refresh_reuse_detected"}

    # 3. Live head belongs to another user (victim's token must stay unrevoked)
    owner = uuid.UUID(await _register_user(client, "chain_owner"))
    other = uuid.UUID(await _register_user(client, "chain_other"))
    t3_a, j3_a, exp3_a = create_refresh_token(owner)
    _, j3_other, exp3_other = create_refresh_token(other)
    async with get_session_factory()() as db:
        db.add_all(
            [
                RefreshToken(
                    jti=j3_a,
                    user_id=owner,
                    expires_at=exp3_a,
                    revoked_at=now,
                    replaced_by_jti=j3_other,
                ),
                RefreshToken(
                    jti=j3_other,
                    user_id=other,
                    expires_at=exp3_other,
                    revoked_at=None,
                    replaced_by_jti=None,
                ),
            ]
        )
        await db.commit()

    res_cross = await client.post("/auth/refresh", json={"refresh_token": t3_a})
    assert res_cross.status_code == 401
    assert res_cross.json() == {"detail": "refresh_reuse_detected"}

    async with get_session_factory()() as db:
        other_row = (
            await db.execute(select(RefreshToken).where(RefreshToken.jti == j3_other))
        ).scalar_one()
        assert other_row.revoked_at is None


async def test_timezone_normalisation_and_naive_aware_grace(
    client: AsyncClient,
    grace_30: None,
) -> None:
    """g. ensure_utc handles naive and aware datetimes; grace path works for both."""
    naive = datetime(2026, 12, 9, 12, 0, 0)
    norm_naive = ensure_utc(naive)
    assert norm_naive.tzinfo is UTC
    assert norm_naive == datetime(2026, 12, 9, 12, 0, 0, tzinfo=UTC)

    aware_utc = datetime(2026, 12, 9, 12, 0, 0, tzinfo=UTC)
    assert ensure_utc(aware_utc) == aware_utc

    ist = timezone(timedelta(hours=5, minutes=30))
    aware_ist = datetime(2026, 12, 9, 17, 30, 0, tzinfo=ist)
    assert ensure_utc(aware_ist) == datetime(2026, 12, 9, 12, 0, 0, tzinfo=UTC)

    # Test _find_grace_head directly with both naive (SQLite) and aware (PostgreSQL) rows
    uid = uuid.uuid4()
    now_utc = datetime.now(UTC)
    jti_a, jti_b = uuid.uuid4(), uuid.uuid4()

    class _FakeScalarResult:
        def __init__(self, obj: RefreshToken) -> None:
            self._obj = obj

        def scalar_one_or_none(self) -> RefreshToken:
            return self._obj

    class _FakeSession:
        def __init__(self, target: RefreshToken) -> None:
            self._target = target

        async def execute(self, _stmt: object) -> _FakeScalarResult:
            return _FakeScalarResult(self._target)

    # Naive datetimes (as returned by SQLite)
    naive_a = RefreshToken(
        jti=jti_a,
        user_id=uid,
        expires_at=(now_utc + timedelta(days=30)).replace(tzinfo=None),
        revoked_at=(now_utc - timedelta(seconds=5)).replace(tzinfo=None),
        replaced_by_jti=jti_b,
    )
    naive_b = RefreshToken(
        jti=jti_b,
        user_id=uid,
        expires_at=(now_utc + timedelta(days=30)).replace(tzinfo=None),
        revoked_at=None,
        replaced_by_jti=None,
    )
    found_naive = await _find_grace_head(_FakeSession(naive_b), naive_a, now_utc, 30)  # type: ignore[arg-type]
    assert found_naive is naive_b

    # Aware datetimes (as returned by PostgreSQL)
    aware_a = RefreshToken(
        jti=jti_a,
        user_id=uid,
        expires_at=now_utc + timedelta(days=30),
        revoked_at=now_utc - timedelta(seconds=5),
        replaced_by_jti=jti_b,
    )
    aware_b = RefreshToken(
        jti=jti_b,
        user_id=uid,
        expires_at=now_utc + timedelta(days=30),
        revoked_at=None,
        replaced_by_jti=None,
    )
    found_aware = await _find_grace_head(_FakeSession(aware_b), aware_a, now_utc, 30)  # type: ignore[arg-type]
    assert found_aware is aware_b


async def test_concurrent_refreshes_with_grace(
    client: AsyncClient,
    grace_30: None,
) -> None:
    """h. Concurrent refreshes with the same token under grace never return 401 or revoke all."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")

    user_id = uuid.UUID(await _register_user(client, "concurrent_grace_user"))
    login_body = await _login_user(client, "concurrent_grace_user")
    token_a = login_body["refresh_token"]

    res1, res2 = await asyncio.gather(
        client.post("/auth/refresh", json={"refresh_token": token_a}),
        client.post("/auth/refresh", json={"refresh_token": token_a}),
    )

    statuses = [res1.status_code, res2.status_code]
    assert 401 not in statuses
    assert all(code in (200, 503) for code in statuses)
    assert 200 in statuses
    for r in (res1, res2):
        if r.status_code == 503:
            assert r.json() == {"detail": "refresh_busy"}
            assert r.headers.get("Retry-After") == "1"

    # User must still have a live session in DB
    async with get_session_factory()() as db:
        live_rows = (
            await db.execute(
                select(RefreshToken).where(
                    RefreshToken.user_id == user_id,
                    RefreshToken.revoked_at.is_(None),
                )
            )
        ).scalars().all()
        assert len(live_rows) >= 1

    # A follow-up refresh with a token from any 200 response works
    for r in (res1, res2):
        if r.status_code == 200:
            followup = await client.post(
                "/auth/refresh", json={"refresh_token": r.json()["refresh_token"]}
            )
            assert followup.status_code == 200


async def test_grace_busy_when_all_attempts_lose_race(
    client: AsyncClient,
    grace_30: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """i. Losing all 3 head-revoke attempts returns 503 refresh_busy and revokes nothing."""
    await _register_user(client, "busy_user")
    login_body = await _login_user(client, "busy_user")
    token_a = login_body["refresh_token"]

    ref1 = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert ref1.status_code == 200
    token_b = ref1.json()["refresh_token"]
    jti_b = uuid.UUID(decode_token(token_b, expected_type="refresh")["jti"])

    orig_execute = AsyncSession.execute
    head_update_attempts = 0

    async def mock_execute(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal head_update_attempts
        compiled = str(stmt)
        if compiled.startswith("UPDATE refresh_tokens") and "replaced_by_jti" not in compiled:
            # Check if this update targets head jti_b
            params = stmt.compile().params
            if jti_b in params.values():
                head_update_attempts += 1
                return SimpleNamespace(rowcount=0)
        return await orig_execute(self, stmt, *args, **kwargs)

    monkeypatch.setattr(AsyncSession, "execute", mock_execute)

    busy_res = await client.post("/auth/refresh", json={"refresh_token": token_a})
    assert head_update_attempts == 3
    assert busy_res.status_code == 503
    assert busy_res.json() == {"detail": "refresh_busy"}
    assert busy_res.headers.get("Retry-After") == "1"

    # Restore and confirm B was never revoked
    monkeypatch.undo()
    async with get_session_factory()() as db:
        row_b = (
            await db.execute(select(RefreshToken).where(RefreshToken.jti == jti_b))
        ).scalar_one()
        assert row_b.revoked_at is None


async def test_default_refresh_lifetime_30_days_and_access_15_minutes(client: AsyncClient) -> None:
    """j. Fresh refresh tokens default to ~30 days; access tokens remain 15 minutes."""
    defaults = Settings()
    assert defaults.jwt_refresh_days == 30
    assert defaults.jwt_access_minutes == 15
    assert defaults.refresh_reuse_grace_seconds == 30

    await _register_user(client, "lifetime_user")
    before = datetime.now(UTC)
    login_body = await _login_user(client, "lifetime_user")
    after = datetime.now(UTC)

    assert login_body["expires_in"] == 900
    acc_claims = decode_token(login_body["access_token"], expected_type="access")
    assert acc_claims["exp"] - acc_claims["iat"] == 15 * 60

    jti = uuid.UUID(decode_token(login_body["refresh_token"], expected_type="refresh")["jti"])
    async with get_session_factory()() as db:
        row = (
            await db.execute(select(RefreshToken).where(RefreshToken.jti == jti))
        ).scalar_one()
        stored_exp = ensure_utc(row.expires_at)
        assert before + timedelta(days=30) - timedelta(seconds=5) <= stored_exp
        assert stored_exp <= after + timedelta(days=30) + timedelta(seconds=5)


async def test_grace_logs_no_token_strings(
    client: AsyncClient,
    grace_30: None,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """k. Neither access nor refresh tokens appear in any log line, including refresh_grace_used."""
    caplog.set_level(logging.DEBUG)
    user_id = await _register_user(client, "grace_log_user")
    login_body = await _login_user(client, "grace_log_user")
    acc1 = login_body["access_token"]
    ref1 = login_body["refresh_token"]

    ref_normal = await client.post("/auth/refresh", json={"refresh_token": ref1})
    assert ref_normal.status_code == 200
    acc2 = ref_normal.json()["access_token"]
    ref2 = ref_normal.json()["refresh_token"]

    ref_grace = await client.post("/auth/refresh", json={"refresh_token": ref1})
    assert ref_grace.status_code == 200
    acc3 = ref_grace.json()["access_token"]
    ref3 = ref_grace.json()["refresh_token"]

    await client.post("/auth/logout", json={"refresh_token": ref3})

    for secret in (acc1, ref1, acc2, ref2, acc3, ref3):
        for rec in caplog.records:
            assert secret not in rec.message
        assert secret not in caplog.text

    auth_records = [rec for rec in caplog.records if rec.name == "nullspace.auth"]
    assert any(
        rec.levelno == logging.INFO and f"refresh_grace_used user_id={user_id}" in rec.message
        for rec in auth_records
    )
