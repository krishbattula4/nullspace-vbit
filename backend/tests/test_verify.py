"""Tests for POST /conversations/{id}/verify (P4.4)."""
import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import delete, func, select, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.db import get_session_factory
from app.core.tokens import create_access_token, create_refresh_token
from app.main import app
from app.models.conversation import Conversation
from app.models.message import Message
from app.models.user import User


async def _create_user(
    db: AsyncSession,
    username: str,
    user_id: uuid.UUID | None = None,
) -> User:
    user = User(
        user_id=user_id or uuid.uuid4(),
        username=username,
        password_hash="$2b$04$dummyhashfordemonstratingverifytests",
        display_name=username.title(),
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user


def _auth_headers(user: User, expires_delta: timedelta | None = None) -> dict[str, str]:
    token = create_access_token(user.user_id, expires_delta=expires_delta)
    return {"Authorization": f"Bearer {token}"}


async def _get_persisted_conversation(conv_id: uuid.UUID) -> Conversation:
    async with get_session_factory()() as independent_db:
        res = await independent_db.execute(
            select(Conversation).where(Conversation.id == conv_id)
        )
        conv = res.scalar_one()
        return conv


@pytest.mark.asyncio
async def test_verify_auth_required_and_invalid_tokens(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Missing, malformed, expired, or wrong-type tokens return 401 with Bearer challenge."""
    user = await _create_user(db_session, "alice_verify_auth")
    conv_id = uuid.uuid4()

    # Missing header
    res_missing = await client.post(f"/conversations/{conv_id}/verify")
    assert res_missing.status_code == 401
    assert res_missing.json()["detail"] == "not_authenticated"
    assert res_missing.headers.get("WWW-Authenticate") == "Bearer"

    # Malformed Authorization scheme / empty Bearer
    res_basic = await client.post(
        f"/conversations/{conv_id}/verify",
        headers={"Authorization": "Basic dXNlcjpwYXNz"},
    )
    assert res_basic.status_code == 401
    assert res_basic.json()["detail"] == "not_authenticated"
    assert res_basic.headers.get("WWW-Authenticate") == "Bearer"

    res_empty_bearer = await client.post(
        f"/conversations/{conv_id}/verify",
        headers={"Authorization": "Bearer "},
    )
    assert res_empty_bearer.status_code == 401
    assert res_empty_bearer.json()["detail"] == "not_authenticated"
    assert res_empty_bearer.headers.get("WWW-Authenticate") == "Bearer"

    # Garbage JWT
    res_garbage = await client.post(
        f"/conversations/{conv_id}/verify",
        headers={"Authorization": "Bearer not.a.valid.jwt"},
    )
    assert res_garbage.status_code == 401
    assert res_garbage.json()["detail"] == "invalid_token"
    assert res_garbage.headers.get("WWW-Authenticate") == "Bearer"

    # Expired access token
    expired_headers = _auth_headers(user, expires_delta=timedelta(seconds=-10))
    res_expired = await client.post(
        f"/conversations/{conv_id}/verify",
        headers=expired_headers,
    )
    assert res_expired.status_code == 401
    assert res_expired.json()["detail"] == "token_expired"
    assert res_expired.headers.get("WWW-Authenticate") == "Bearer"

    # Refresh token presented as access token
    refresh_token, _, _ = create_refresh_token(user.user_id)
    res_refresh = await client.post(
        f"/conversations/{conv_id}/verify",
        headers={"Authorization": f"Bearer {refresh_token}"},
    )
    assert res_refresh.status_code == 401
    assert res_refresh.json()["detail"] == "invalid_token"
    assert res_refresh.headers.get("WWW-Authenticate") == "Bearer"

    # Valid access token for a deleted user
    deleted_user = await _create_user(db_session, "deleted_verify_auth")
    deleted_headers = _auth_headers(deleted_user)
    await db_session.execute(delete(User).where(User.user_id == deleted_user.user_id))
    await db_session.commit()
    res_deleted = await client.post(
        f"/conversations/{conv_id}/verify",
        headers=deleted_headers,
    )
    assert res_deleted.status_code == 401
    assert res_deleted.json()["detail"] == "invalid_token"
    assert res_deleted.headers.get("WWW-Authenticate") == "Bearer"


@pytest.mark.asyncio
@pytest.mark.parametrize("initiator_is_user_a", [True, False])
async def test_verify_conversation_both_canonical_orderings(
    client: AsyncClient,
    db_session: AsyncSession,
    initiator_is_user_a: bool,
) -> None:
    """Verification works regardless of whether initiator is user_a_id or user_b_id."""
    low_uuid = uuid.UUID("11111111-1111-1111-1111-111111111111")
    high_uuid = uuid.UUID("ffffffff-ffff-ffff-ffff-ffffffffffff")

    if initiator_is_user_a:
        initiator = await _create_user(db_session, "init_a", user_id=low_uuid)
        peer = await _create_user(db_session, "peer_b", user_id=high_uuid)
    else:
        initiator = await _create_user(db_session, "init_b", user_id=high_uuid)
        peer = await _create_user(db_session, "peer_a", user_id=low_uuid)

    init_headers = _auth_headers(initiator)
    peer_headers = _auth_headers(peer)

    # Create conversation via API
    create_res = await client.post(
        "/conversations",
        json={"peer_id": str(peer.user_id)},
        headers=init_headers,
    )
    assert create_res.status_code == 201
    created = create_res.json()
    conv_id = uuid.UUID(created["id"])
    assert created["user_a_id"] == str(low_uuid)
    assert created["user_b_id"] == str(high_uuid)
    assert created["verified_by_me"] is False
    assert created["verified_by_peer"] is False

    # Confirm initial DB flags are False
    persisted_0 = await _get_persisted_conversation(conv_id)
    assert persisted_0.verified_a is False
    assert persisted_0.verified_b is False

    # 1. Initiator verifies (no request body)
    verify_init_res = await client.post(
        f"/conversations/{conv_id}/verify",
        headers=init_headers,
    )
    assert verify_init_res.status_code == 200
    body_init = verify_init_res.json()

    expected_keys = {
        "id",
        "user_a_id",
        "user_b_id",
        "peer",
        "verified_by_me",
        "verified_by_peer",
        "created_at",
        "last_message_at",
        "unread_count",
    }
    assert set(body_init.keys()) == expected_keys
    assert body_init["id"] == str(conv_id)
    assert body_init["user_a_id"] == str(low_uuid)
    assert body_init["user_b_id"] == str(high_uuid)
    assert body_init["peer"]["user_id"] == str(peer.user_id)
    assert body_init["peer"]["username"] == peer.username
    assert body_init["peer"]["display_name"] == peer.display_name
    assert body_init["verified_by_me"] is True
    assert body_init["verified_by_peer"] is False
    assert body_init["created_at"] == created["created_at"]
    assert body_init["last_message_at"] is None
    assert body_init["unread_count"] == 0

    # Independent DB check: only initiator's flag is True; peer's flag remains False
    persisted_1 = await _get_persisted_conversation(conv_id)
    if initiator_is_user_a:
        assert persisted_1.verified_a is True
        assert persisted_1.verified_b is False
    else:
        assert persisted_1.verified_a is False
        assert persisted_1.verified_b is True

    # Peer views conversation list: verified_by_me=False, verified_by_peer=True
    peer_list_res = await client.get("/conversations", headers=peer_headers)
    assert peer_list_res.status_code == 200
    peer_convs = peer_list_res.json()
    assert len(peer_convs) == 1
    assert peer_convs[0]["verified_by_me"] is False
    assert peer_convs[0]["verified_by_peer"] is True
    assert peer_convs[0]["peer"]["user_id"] == str(initiator.user_id)

    # 2. Peer verifies (no request body)
    verify_peer_res = await client.post(
        f"/conversations/{conv_id}/verify",
        headers=peer_headers,
    )
    assert verify_peer_res.status_code == 200
    body_peer = verify_peer_res.json()
    assert body_peer["id"] == str(conv_id)
    assert body_peer["peer"]["user_id"] == str(initiator.user_id)
    assert body_peer["verified_by_me"] is True
    assert body_peer["verified_by_peer"] is True

    # Independent DB check: both flags are now True, unrelated fields unchanged
    persisted_2 = await _get_persisted_conversation(conv_id)
    assert persisted_2.verified_a is True
    assert persisted_2.verified_b is True
    assert persisted_2.user_a_id == persisted_0.user_a_id
    assert persisted_2.user_b_id == persisted_0.user_b_id
    assert persisted_2.created_at == persisted_0.created_at

    # Initiator sees both flags True on GET /conversations
    init_list_res = await client.get("/conversations", headers=init_headers)
    assert init_list_res.status_code == 200
    assert init_list_res.json()[0]["verified_by_me"] is True
    assert init_list_res.json()[0]["verified_by_peer"] is True


@pytest.mark.asyncio
async def test_verify_idempotent_and_preserves_messages_and_stats(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Repeat verification returns 200, avoids duplicates, and reports accurate stats."""
    alice = await _create_user(db_session, "alice_idem")
    bob = await _create_user(db_session, "bob_idem")

    ua, ub = sorted([alice.user_id, bob.user_id])
    conv = Conversation(user_a_id=ua, user_b_id=ub)
    db_session.add(conv)
    await db_session.commit()
    await db_session.refresh(conv)

    t1 = datetime(2026, 11, 19, 10, 0, 0, tzinfo=UTC)
    t2 = datetime(2026, 11, 19, 10, 5, 0, tzinfo=UTC)
    t3 = datetime(2026, 11, 19, 10, 10, 0, tzinfo=UTC)

    # Bob -> Alice (unread)
    m1 = Message(
        conversation_id=conv.id,
        sender_id=bob.user_id,
        client_msg_id=uuid.uuid4(),
        created_at=t1,
        read_at=None,
    )
    # Alice -> Bob (unread by Bob, not counted as unread for Alice)
    m2 = Message(
        conversation_id=conv.id,
        sender_id=alice.user_id,
        client_msg_id=uuid.uuid4(),
        created_at=t2,
        read_at=None,
    )
    # Bob -> Alice (already read)
    m3 = Message(
        conversation_id=conv.id,
        sender_id=bob.user_id,
        client_msg_id=uuid.uuid4(),
        created_at=t3,
        read_at=datetime.now(UTC),
    )
    db_session.add_all([m1, m2, m3])
    await db_session.commit()

    alice_headers = _auth_headers(alice)

    res1 = await client.post(f"/conversations/{conv.id}/verify", headers=alice_headers)
    assert res1.status_code == 200
    b1 = res1.json()
    assert b1["verified_by_me"] is True
    assert b1["verified_by_peer"] is False
    assert b1["unread_count"] == 1
    assert "2026-11-19T10:10:00" in b1["last_message_at"]

    # Repeat verification by Alice
    res2 = await client.post(f"/conversations/{conv.id}/verify", headers=alice_headers)
    assert res2.status_code == 200
    b2 = res2.json()
    assert b2 == b1

    # Confirm no duplicate conversations, peer flag still False, and message read_at untouched
    async with get_session_factory()() as check_db:
        count_res = await check_db.execute(select(func.count()).select_from(Conversation))
        assert count_res.scalar_one() == 1
        persisted = (
            await check_db.execute(select(Conversation).where(Conversation.id == conv.id))
        ).scalar_one()
        if alice.user_id == ua:
            assert persisted.verified_a is True
            assert persisted.verified_b is False
        else:
            assert persisted.verified_a is False
            assert persisted.verified_b is True
        persisted_m1 = (
            await check_db.execute(select(Message).where(Message.id == m1.id))
        ).scalar_one()
        persisted_m2 = (
            await check_db.execute(select(Message).where(Message.id == m2.id))
        ).scalar_one()
        assert persisted_m1.read_at is None
        assert persisted_m2.read_at is None

    # Bob verifies and sees his own unread_count (1 from m2) and last_message_at
    bob_headers = _auth_headers(bob)
    res_bob = await client.post(f"/conversations/{conv.id}/verify", headers=bob_headers)
    assert res_bob.status_code == 200
    bob_body = res_bob.json()
    assert bob_body["verified_by_me"] is True
    assert bob_body["verified_by_peer"] is True
    assert bob_body["unread_count"] == 1
    assert "2026-11-19T10:10:00" in bob_body["last_message_at"]


@pytest.mark.asyncio
async def test_verify_stranger_and_unknown_return_identical_404_and_invalid_uuid_422(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Non-participant and unknown conversation return identical 404; bad UUID returns 422."""
    alice = await _create_user(db_session, "alice_404")
    bob = await _create_user(db_session, "bob_404")
    stranger = await _create_user(db_session, "stranger_404")

    ua, ub = sorted([alice.user_id, bob.user_id])
    conv = Conversation(user_a_id=ua, user_b_id=ub)
    db_session.add(conv)
    await db_session.commit()
    await db_session.refresh(conv)

    stranger_headers = _auth_headers(stranger)

    # Stranger attempting to verify Alice-Bob conversation
    res_stranger = await client.post(
        f"/conversations/{conv.id}/verify",
        headers=stranger_headers,
    )
    assert res_stranger.status_code == 404
    assert res_stranger.json() == {"detail": "conversation_not_found"}

    # Stranger attempting to verify unknown conversation UUID
    unknown_id = uuid.uuid4()
    res_unknown = await client.post(
        f"/conversations/{unknown_id}/verify",
        headers=stranger_headers,
    )
    assert res_unknown.status_code == 404
    assert res_unknown.json() == {"detail": "conversation_not_found"}

    # Malformed UUID path parameter
    res_bad_uuid = await client.post(
        "/conversations/not-a-uuid/verify",
        headers=stranger_headers,
    )
    assert res_bad_uuid.status_code == 422

    # Persisted state remains untouched
    persisted = await _get_persisted_conversation(conv.id)
    assert persisted.verified_a is False
    assert persisted.verified_b is False


@pytest.mark.asyncio
async def test_verify_ignores_body_identity_and_flag_injection(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Attempted JSON body injection cannot forge identity, peer flag, or other conversations."""
    alice = await _create_user(db_session, "alice_inj")
    bob = await _create_user(db_session, "bob_inj")
    charlie = await _create_user(db_session, "charlie_inj")

    ua1, ub1 = sorted([alice.user_id, bob.user_id])
    conv_ab = Conversation(user_a_id=ua1, user_b_id=ub1)

    ua2, ub2 = sorted([bob.user_id, charlie.user_id])
    conv_bc = Conversation(user_a_id=ua2, user_b_id=ub2)

    db_session.add_all([conv_ab, conv_bc])
    await db_session.commit()
    await db_session.refresh(conv_ab)
    await db_session.refresh(conv_bc)

    alice_headers = _auth_headers(alice)
    malicious_payload = {
        "user_id": str(bob.user_id),
        "current_user_id": str(bob.user_id),
        "user_a_id": str(bob.user_id),
        "user_b_id": str(alice.user_id),
        "verified_a": True,
        "verified_b": True,
        "verified_by_me": True,
        "verified_by_peer": True,
        "id": str(conv_bc.id),
        "conversation_id": str(conv_bc.id),
    }

    res = await client.post(
        f"/conversations/{conv_ab.id}/verify",
        json=malicious_payload,
        headers=alice_headers,
    )
    assert res.status_code == 200
    body = res.json()
    assert body["id"] == str(conv_ab.id)
    assert body["verified_by_me"] is True
    assert body["verified_by_peer"] is False

    # Independent DB check: only Alice's column on conv_ab changed; Bob & conv_bc untouched
    p_ab = await _get_persisted_conversation(conv_ab.id)
    if alice.user_id == ua1:
        assert p_ab.verified_a is True
        assert p_ab.verified_b is False
    else:
        assert p_ab.verified_a is False
        assert p_ab.verified_b is True

    p_bc = await _get_persisted_conversation(conv_bc.id)
    assert p_bc.verified_a is False
    assert p_bc.verified_b is False

    # Empty JSON object body is also ignored cleanly
    res_empty_json = await client.post(
        f"/conversations/{conv_ab.id}/verify",
        json={},
        headers=alice_headers,
    )
    assert res_empty_json.status_code == 200
    assert res_empty_json.json()["verified_by_me"] is True
    assert res_empty_json.json()["verified_by_peer"] is False


@pytest.mark.asyncio
async def test_verify_transaction_failure_rolls_back(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Database commit failure rolls back cleanly and does not persist or return 200."""
    alice = await _create_user(db_session, "alice_fail")
    bob = await _create_user(db_session, "bob_fail")

    ua, ub = sorted([alice.user_id, bob.user_id])
    conv = Conversation(user_a_id=ua, user_b_id=ub)
    db_session.add(conv)
    await db_session.commit()
    await db_session.refresh(conv)

    alice_headers = _auth_headers(alice)

    orig_rollback = AsyncSession.rollback
    rollback_calls = 0

    async def failing_commit(self: AsyncSession) -> None:
        raise SQLAlchemyError("simulated commit failure")

    async def tracked_rollback(self: AsyncSession) -> None:
        nonlocal rollback_calls
        rollback_calls += 1
        await orig_rollback(self)

    with (
        patch.object(AsyncSession, "commit", new=failing_commit),
        patch.object(AsyncSession, "rollback", new=tracked_rollback),
        pytest.raises(SQLAlchemyError, match="simulated commit failure"),
    ):
        await client.post(f"/conversations/{conv.id}/verify", headers=alice_headers)

    assert rollback_calls >= 1
    persisted = await _get_persisted_conversation(conv.id)
    assert persisted.verified_a is False
    assert persisted.verified_b is False


@pytest.mark.asyncio
async def test_concurrent_verify_both_participants_postgresql(
    db_session: AsyncSession,
) -> None:
    """Both participants verifying concurrently via independent sessions preserve both flags."""
    settings = get_settings()
    if not settings.sqlalchemy_url.startswith("postgresql"):
        pytest.skip("PostgreSQL concurrency test skipped on SQLite")

    alice = await _create_user(db_session, "alice_pg_conc")
    bob = await _create_user(db_session, "bob_pg_conc")

    ua, ub = sorted([alice.user_id, bob.user_id])
    conv = Conversation(user_a_id=ua, user_b_id=ub)
    db_session.add(conv)
    await db_session.commit()
    await db_session.refresh(conv)

    alice_headers = _auth_headers(alice)
    bob_headers = _auth_headers(bob)

    async with (
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client_a,
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client_b,
    ):
        res_a, res_b = await asyncio.wait_for(
            asyncio.gather(
                client_a.post(f"/conversations/{conv.id}/verify", headers=alice_headers),
                client_b.post(f"/conversations/{conv.id}/verify", headers=bob_headers),
            ),
            timeout=10.0,
        )
        assert res_a.status_code == 200
        assert res_b.status_code == 200
        assert res_a.json()["verified_by_me"] is True
        assert res_b.json()["verified_by_me"] is True

        # Repeated concurrent verification remains idempotent and returns both True
        res_a2, res_b2 = await asyncio.wait_for(
            asyncio.gather(
                client_a.post(f"/conversations/{conv.id}/verify", headers=alice_headers),
                client_b.post(f"/conversations/{conv.id}/verify", headers=bob_headers),
            ),
            timeout=10.0,
        )
        assert res_a2.status_code == 200
        assert res_b2.status_code == 200
        assert res_a2.json()["verified_by_me"] is True
        assert res_a2.json()["verified_by_peer"] is True
        assert res_b2.json()["verified_by_me"] is True
        assert res_b2.json()["verified_by_peer"] is True

    persisted = await _get_persisted_conversation(conv.id)
    assert persisted.verified_a is True
    assert persisted.verified_b is True


@pytest.mark.asyncio
async def test_concurrent_same_participant_verify_postgresql(
    db_session: AsyncSession,
) -> None:
    """Concurrent same-participant verification is idempotent and leaves peer False."""
    settings = get_settings()
    if not settings.sqlalchemy_url.startswith("postgresql"):
        pytest.skip("PostgreSQL concurrency test skipped on SQLite")

    alice = await _create_user(db_session, "alice_same_conc")
    bob = await _create_user(db_session, "bob_same_conc")

    ua, ub = sorted([alice.user_id, bob.user_id])
    conv = Conversation(user_a_id=ua, user_b_id=ub)
    db_session.add(conv)
    await db_session.commit()
    await db_session.refresh(conv)

    alice_headers = _auth_headers(alice)

    async with (
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client_1,
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client_2,
    ):
        res1, res2 = await asyncio.wait_for(
            asyncio.gather(
                client_1.post(f"/conversations/{conv.id}/verify", headers=alice_headers),
                client_2.post(f"/conversations/{conv.id}/verify", headers=alice_headers),
            ),
            timeout=10.0,
        )

    assert res1.status_code == 200
    assert res2.status_code == 200
    assert res1.json()["verified_by_me"] is True
    assert res1.json()["verified_by_peer"] is False
    assert res2.json()["verified_by_me"] is True
    assert res2.json()["verified_by_peer"] is False

    persisted = await _get_persisted_conversation(conv.id)
    if alice.user_id == ua:
        assert persisted.verified_a is True
        assert persisted.verified_b is False
    else:
        assert persisted.verified_a is False
        assert persisted.verified_b is True


async def _wait_for_pg_lock_contention(timeout: float = 5.0) -> int:
    """Poll pg_locks for an active ungranted lock in current_database()."""
    deadline = asyncio.get_running_loop().time() + timeout
    query = text(
        "SELECT count(*) FROM pg_locks l "
        "JOIN pg_stat_activity a ON l.pid = a.pid "
        "WHERE NOT l.granted AND a.datname = current_database() AND a.state = 'active'"
    )
    while asyncio.get_running_loop().time() < deadline:
        async with get_session_factory()() as monitor_db:
            res = await monitor_db.execute(query)
            blocked = int(res.scalar_one())
            if blocked >= 1:
                return blocked
        await asyncio.sleep(0.01)
    raise AssertionError("Expected PostgreSQL lock contention did not occur within timeout")


@pytest.mark.asyncio
@pytest.mark.parametrize("first_actor", ["a", "b"])
async def test_concurrent_verify_interleaved_row_lock_postgresql(
    db_session: AsyncSession,
    first_actor: str,
) -> None:
    """Deterministic overlap: second participant contends on PostgreSQL row lock in both orders."""
    settings = get_settings()
    if not settings.sqlalchemy_url.startswith("postgresql"):
        pytest.skip("PostgreSQL concurrency test skipped on SQLite")

    user_a = await _create_user(
        db_session,
        f"user_a_lock_{first_actor}",
        user_id=uuid.UUID("11111111-1111-1111-1111-111111111112"),
    )
    user_b = await _create_user(
        db_session,
        f"user_b_lock_{first_actor}",
        user_id=uuid.UUID("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"),
    )

    conv = Conversation(user_a_id=user_a.user_id, user_b_id=user_b.user_id)
    db_session.add(conv)
    await db_session.commit()
    await db_session.refresh(conv)

    headers_a = _auth_headers(user_a)
    headers_b = _auth_headers(user_b)
    if first_actor == "a":
        first_headers, second_headers = headers_a, headers_b
        second_col = "verified_b"
    else:
        first_headers, second_headers = headers_b, headers_a
        second_col = "verified_a"

    orig_commit = AsyncSession.commit
    orig_execute = AsyncSession.execute

    first_ready_to_commit = asyncio.Event()
    release_first = asyncio.Event()
    second_started_update = asyncio.Event()
    first_commit_intercepted = False

    async def tracked_execute(self: AsyncSession, statement, *args, **kwargs):
        if first_ready_to_commit.is_set() and not release_first.is_set():
            sql_text = str(statement)
            if "UPDATE conversations" in sql_text and second_col in sql_text:
                second_started_update.set()
        return await orig_execute(self, statement, *args, **kwargs)

    async def staged_commit(self: AsyncSession) -> None:
        nonlocal first_commit_intercepted
        if not first_commit_intercepted:
            first_commit_intercepted = True
            first_ready_to_commit.set()
            await asyncio.wait_for(release_first.wait(), timeout=5.0)
        await orig_commit(self)

    async with (
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client_1,
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client_2,
    ):
        with (
            patch.object(AsyncSession, "execute", new=tracked_execute),
            patch.object(AsyncSession, "commit", new=staged_commit),
        ):
            task_first = asyncio.create_task(
                client_1.post(f"/conversations/{conv.id}/verify", headers=first_headers)
            )
            try:
                await asyncio.wait_for(first_ready_to_commit.wait(), timeout=5.0)
                task_second = asyncio.create_task(
                    client_2.post(f"/conversations/{conv.id}/verify", headers=second_headers)
                )
                await asyncio.wait_for(second_started_update.wait(), timeout=5.0)
                blocked_locks = await _wait_for_pg_lock_contention(timeout=5.0)
                assert blocked_locks >= 1
                release_first.set()

                res_first, res_second = await asyncio.wait_for(
                    asyncio.gather(task_first, task_second),
                    timeout=10.0,
                )
            finally:
                release_first.set()

    assert res_first.status_code == 200
    assert res_second.status_code == 200
    assert res_first.json()["verified_by_me"] is True
    assert res_second.json()["verified_by_me"] is True
    assert res_second.json()["verified_by_peer"] is True

    persisted = await _get_persisted_conversation(conv.id)
    assert persisted.verified_a is True
    assert persisted.verified_b is True
