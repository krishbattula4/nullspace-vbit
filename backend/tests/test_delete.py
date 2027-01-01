"""Tests for P5.4 WebSocket DELETE (delete before read), locking, races, and unread counts."""
import asyncio
import base64
import logging
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.testclient import TestClient

from app.core.config import get_settings
from app.core.db import get_session_factory
from app.core.ratelimit import limiter
from app.main import app
from app.models.conversation import Conversation
from app.models.message import Message, MessageStatus
from app.models.message_version import MessageVersion, VersionAction
from app.models.user import User
from app.ws.envelope import ClientDeleteFrame, ClientEditFrame, ClientMessageFrame, ClientReadFrame
from app.ws.registry import registry
from app.ws.router import (
    handle_delete_frame,
    handle_edit_frame,
    handle_message_frame,
    handle_read_frame,
)
from tests.test_ws_router import _create_user_and_tokens


class _RecordingSocket:
    def __init__(self) -> None:
        self.sent_json: list[dict] = []

    async def send_json(self, data: dict) -> None:
        self.sent_json.append(data)


async def _create_db_user(db: AsyncSession, prefix: str) -> User:
    username = f"{prefix}_{uuid.uuid4().hex[:8]}"
    user = User(
        username=username,
        password_hash="$2b$04$dummyhashfordemonstratingusercreation",
        display_name=username.title(),
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user


async def _create_db_conv(
    db: AsyncSession,
    u1: User,
    u2: User,
) -> Conversation:
    a, b = sorted([u1.user_id, u2.user_id])
    conv = Conversation(user_a_id=a, user_b_id=b)
    db.add(conv)
    await db.commit()
    await db.refresh(conv)
    return conv


async def _seed_message_with_edits(
    db: AsyncSession,
    *,
    conv_id: uuid.UUID,
    sender_id: uuid.UUID,
    bodies: list[bytes] | None = None,
    status: MessageStatus = MessageStatus.SENT,
    read_at: datetime | None = None,
    delivered_at: datetime | None = None,
    retracted: bool = False,
) -> Message:
    payloads = bodies if bodies is not None else [b"cipher_v1_secret"]
    base_time = datetime.now(UTC) - timedelta(seconds=10)
    total_versions = len(payloads) + (1 if retracted else 0)
    msg = Message(
        conversation_id=conv_id,
        sender_id=sender_id,
        client_msg_id=uuid.uuid4(),
        current_version=total_versions,
        status=status,
        created_at=base_time,
        delivered_at=delivered_at,
        read_at=read_at,
    )
    db.add(msg)
    await db.flush()
    for idx, body in enumerate(payloads, start=1):
        db.add(
            MessageVersion(
                message_id=msg.id,
                version_no=idx,
                ctype=1,
                ciphertext=body,
                action=VersionAction.CREATE if idx == 1 else VersionAction.EDIT,
                actor_id=sender_id,
                created_at=base_time + timedelta(milliseconds=idx),
            )
        )
    if retracted:
        db.add(
            MessageVersion(
                message_id=msg.id,
                version_no=len(payloads) + 1,
                ctype=1,
                ciphertext=b"",
                action=VersionAction.RETRACT,
                actor_id=sender_id,
                created_at=base_time + timedelta(milliseconds=len(payloads) + 1),
            )
        )
    await db.commit()
    await db.refresh(msg)
    return msg


async def _wait_for_pg_lock_waiter(
    timeout: float = 5.0,
) -> None:
    """Wait until PostgreSQL reports at least one backend blocked on a Lock."""
    session_factory = get_session_factory()
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        async with session_factory() as obs:
            res = await obs.execute(
                text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
            )
            if (res.scalar() or 0) >= 1:
                return
        await asyncio.sleep(0.02)
    raise AssertionError("Timed out waiting for PostgreSQL lock waiter")


@pytest.mark.asyncio
async def test_delete_erases_all_versions_appends_one_tombstone_and_broadcasts_to_all_sockets(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    limiter.clear()
    alice = await _create_db_user(db_session, "del_alice")
    bob = await _create_db_user(db_session, "del_bob")
    conv = await _create_db_conv(db_session, alice, bob)
    secret_v1 = b"NS_SECRET_V1_BYTES"
    secret_v2 = b"NS_SECRET_V2_BYTES"
    msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        bodies=[secret_v1, secret_v2],
    )

    alice_ws1 = _RecordingSocket()
    alice_ws2 = _RecordingSocket()
    bob_ws1 = _RecordingSocket()
    bob_ws2 = _RecordingSocket()
    registry.add(alice.user_id, alice_ws1)  # type: ignore[arg-type]
    registry.add(alice.user_id, alice_ws2)  # type: ignore[arg-type]
    registry.add(bob.user_id, bob_ws1)  # type: ignore[arg-type]
    registry.add(bob.user_id, bob_ws2)  # type: ignore[arg-type]
    try:
        with caplog.at_level(logging.DEBUG):
            await handle_delete_frame(
                alice.user_id,
                alice_ws1,  # type: ignore[arg-type]
                ClientDeleteFrame(message_id=str(msg.id)),
            )
    finally:
        for uid, ws in [
            (alice.user_id, alice_ws1),
            (alice.user_id, alice_ws2),
            (bob.user_id, bob_ws1),
            (bob.user_id, bob_ws2),
        ]:
            registry.remove(uid, ws)  # type: ignore[arg-type]

    # All sockets of both users receive the exact same DELETE frame & timestamp
    frames = [ws.sent_json for ws in (alice_ws1, alice_ws2, bob_ws1, bob_ws2)]
    for f_list in frames:
        assert len(f_list) == 1
        assert f_list[0]["type"] == "DELETE"
        assert f_list[0]["message_id"] == str(msg.id)
        assert f_list[0]["v"] == 1
    first_at = frames[0][0]["at"]
    assert all(f_list[0]["at"] == first_at for f_list in frames)

    # DB: every version erased with empty ciphertext and erased_at; one tombstone appended
    async with get_session_factory()() as check_db:
        reloaded = await check_db.scalar(select(Message).where(Message.id == msg.id))
        assert reloaded is not None
        assert reloaded.current_version == 3
        versions = list(
            (
                await check_db.execute(
                    select(MessageVersion)
                    .where(MessageVersion.message_id == msg.id)
                    .order_by(MessageVersion.version_no.asc())
                )
            ).scalars()
        )
        assert [v.version_no for v in versions] == [1, 2, 3]
        assert [v.action for v in versions] == [
            VersionAction.CREATE,
            VersionAction.EDIT,
            VersionAction.DELETE,
        ]
        for v in versions:
            assert v.ciphertext == b""
            assert v.erased_at is not None
        tombstone = versions[2]
        assert tombstone.ctype == 1
        assert tombstone.actor_id == alice.user_id
        assert tombstone.created_at == tombstone.erased_at

    # Zero secret bytes/base64 in logs
    log_text = caplog.text
    for secret in (secret_v1, secret_v2):
        assert secret.decode() not in log_text
        assert base64.b64encode(secret).decode() not in log_text


@pytest.mark.asyncio
async def test_delete_idempotent_replay_only_to_requesting_socket_with_original_time(
    db_session: AsyncSession,
) -> None:
    limiter.clear()
    alice = await _create_db_user(db_session, "del_idem_a")
    bob = await _create_db_user(db_session, "del_idem_b")
    conv = await _create_db_conv(db_session, alice, bob)
    msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
    )

    ws1 = _RecordingSocket()
    ws2 = _RecordingSocket()
    bob_ws = _RecordingSocket()
    registry.add(alice.user_id, ws1)  # type: ignore[arg-type]
    registry.add(alice.user_id, ws2)  # type: ignore[arg-type]
    registry.add(bob.user_id, bob_ws)  # type: ignore[arg-type]
    try:
        await handle_delete_frame(
            alice.user_id,
            ws1,  # type: ignore[arg-type]
            ClientDeleteFrame(message_id=str(msg.id)),
        )
        orig_at = ws1.sent_json[0]["at"]
        ws1.sent_json.clear()
        ws2.sent_json.clear()
        bob_ws.sent_json.clear()

        # Second delete from ws2 replays original frame ONLY to ws2
        await handle_delete_frame(
            alice.user_id,
            ws2,  # type: ignore[arg-type]
            ClientDeleteFrame(message_id=str(msg.id)),
        )
        assert ws2.sent_json == [
            {"v": 1, "type": "DELETE", "message_id": str(msg.id), "at": orig_at}
        ]
        assert ws1.sent_json == []
        assert bob_ws.sent_json == []
    finally:
        registry.remove(alice.user_id, ws1)  # type: ignore[arg-type]
        registry.remove(alice.user_id, ws2)  # type: ignore[arg-type]
        registry.remove(bob.user_id, bob_ws)  # type: ignore[arg-type]

    async with get_session_factory()() as check_db:
        versions = list(
            (
                await check_db.execute(
                    select(MessageVersion).where(MessageVersion.message_id == msg.id)
                )
            ).scalars()
        )
        assert len(versions) == 2


@pytest.mark.asyncio
async def test_delete_refusals_read_retracted_recipient_stranger_unknown_rate_limit(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    limiter.clear()
    alice = await _create_db_user(db_session, "del_ref_a")
    bob = await _create_db_user(db_session, "del_ref_b")
    mallory = await _create_db_user(db_session, "del_ref_m")
    conv = await _create_db_conv(db_session, alice, bob)

    # 1. Read via read_at set
    read_msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        bodies=[b"read_secret"],
        status=MessageStatus.DELIVERED,
        read_at=datetime.now(UTC),
    )
    # 2. Read via status == READ even if read_at is None
    status_read_msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        bodies=[b"status_read_secret"],
        status=MessageStatus.READ,
    )
    # 3. Retracted message
    retracted_msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        bodies=[b"retracted_secret"],
        status=MessageStatus.READ,
        read_at=datetime.now(UTC),
        retracted=True,
    )
    # 4. Normal unread message
    normal_msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        bodies=[b"normal_secret"],
    )

    ws = _RecordingSocket()
    await handle_delete_frame(
        alice.user_id, ws, ClientDeleteFrame(message_id=str(read_msg.id))  # type: ignore[arg-type]
    )
    assert ws.sent_json[-1]["code"] == "already_read"
    assert ws.sent_json[-1]["message_id"] == str(read_msg.id)

    await handle_delete_frame(
        alice.user_id, ws, ClientDeleteFrame(message_id=str(status_read_msg.id))  # type: ignore[arg-type]
    )
    assert ws.sent_json[-1]["code"] == "already_read"

    await handle_delete_frame(
        alice.user_id, ws, ClientDeleteFrame(message_id=str(retracted_msg.id))  # type: ignore[arg-type]
    )
    assert ws.sent_json[-1]["code"] == "forbidden"

    # Recipient refused and logged ONCE with action, user_id, message_id only
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="nullspace.ws.router"):
        await handle_delete_frame(
            bob.user_id, ws, ClientDeleteFrame(message_id=str(normal_msg.id))  # type: ignore[arg-type]
        )
    assert ws.sent_json[-1]["code"] == "forbidden"
    ownership_logs = [r for r in caplog.records if "ownership refused" in r.message]
    assert len(ownership_logs) == 1
    assert "action=DELETE" in ownership_logs[0].message
    assert f"user_id={bob.user_id}" in ownership_logs[0].message
    assert f"message_id={normal_msg.id}" in ownership_logs[0].message
    assert "normal_secret" not in ownership_logs[0].message

    # Stranger & unknown id return identical message_not_found with NO detail
    await handle_delete_frame(
        mallory.user_id, ws, ClientDeleteFrame(message_id=str(normal_msg.id))  # type: ignore[arg-type]
    )
    assert ws.sent_json[-1] == {
        "v": 1,
        "type": "ERROR",
        "code": "message_not_found",
        "message_id": str(normal_msg.id),
    }

    unknown_id = str(uuid.uuid4())
    await handle_delete_frame(
        alice.user_id, ws, ClientDeleteFrame(message_id=unknown_id)  # type: ignore[arg-type]
    )
    assert ws.sent_json[-1] == {
        "v": 1,
        "type": "ERROR",
        "code": "message_not_found",
        "message_id": unknown_id,
    }

    # Verify refused messages' rows are completely unchanged
    async with get_session_factory()() as check_db:
        for target, expected in [
            (read_msg, b"read_secret"),
            (status_read_msg, b"status_read_secret"),
            (normal_msg, b"normal_secret"),
        ]:
            vers = list(
                (
                    await check_db.execute(
                        select(MessageVersion).where(MessageVersion.message_id == target.id)
                    )
                ).scalars()
            )
            assert len(vers) == 1
            assert vers[0].ciphertext == expected
            assert vers[0].erased_at is None

    # Rate limit checked before DB access (same ws_message bucket)
    settings = get_settings()
    with patch.object(settings, "rate_limit_enabled", True), patch.object(
        settings, "rate_limit_ws_message_count", 1
    ):
        limiter.clear()
        await handle_delete_frame(
            alice.user_id, ws, ClientDeleteFrame(message_id=unknown_id)  # type: ignore[arg-type]
        )
        assert ws.sent_json[-1]["code"] == "message_not_found"
        await handle_delete_frame(
            alice.user_id, ws, ClientDeleteFrame(message_id=str(normal_msg.id))  # type: ignore[arg-type]
        )
        assert ws.sent_json[-1]["code"] == "rate_limited"
        assert ws.sent_json[-1]["message_id"] == str(normal_msg.id)
    limiter.clear()


async def _async_create_user_and_token(
    client: AsyncClient, prefix: str, password: str = "P@ssword12345!"
) -> tuple[str, str]:
    username = f"{prefix}_{uuid.uuid4().hex[:8]}"
    reg_res = await client.post(
        "/auth/register",
        json={"username": username, "password": password, "display_name": username.title()},
    )
    assert reg_res.status_code == 201
    user_id = reg_res.json()["user_id"]
    login_res = await client.post(
        "/auth/login",
        json={"username": username, "password": password},
    )
    assert login_res.status_code == 200
    return user_id, login_res.json()["access_token"]


def test_ws_delete_dispatch_and_malformed_frame_correlation() -> None:
    limiter.clear()
    with TestClient(app) as client:
        _, alice_token, _ = _create_user_and_tokens(client, "ws_del_a")
        bob_id, bob_token, _ = _create_user_and_tokens(client, "ws_del_b")
        conv_res = client.post(
            "/conversations",
            json={"peer_id": bob_id},
            headers={"Authorization": f"Bearer {alice_token}"},
        )
        assert conv_res.status_code in (200, 201)
        conv_id = conv_res.json()["id"]

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": alice_token})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": bob_token})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            # Malformed DELETE with valid canonical UUID echoes message_id
            valid_uuid = str(uuid.uuid4())
            ws_a.send_json({"v": 1, "type": "DELETE", "message_id": valid_uuid, "extra": 1})
            err = ws_a.receive_json()
            assert err["type"] == "ERROR"
            assert err["code"] == "invalid_frame"
            assert err["message_id"] == valid_uuid

            # Malformed DELETE with invalid UUID never echoes it
            ws_a.send_json({"v": 1, "type": "DELETE", "message_id": "NOT-A-UUID"})
            err2 = ws_a.receive_json()
            assert err2["type"] == "ERROR"
            assert err2["code"] == "invalid_frame"
            assert "message_id" not in err2

            # Send a message, delete it over WS, both receive DELETE with same `at`
            ws_a.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": conv_id,
                    "client_msg_id": str(uuid.uuid4()),
                    "ctype": 1,
                    "body": base64.b64encode(b"wire_secret_bytes").decode(),
                }
            )
            ack = ws_a.receive_json()
            assert ack["type"] == "ACK"
            msg_id = ack["message_id"]
            b_msg = ws_b.receive_json()
            assert b_msg["type"] == "MESSAGE"

            ws_a.send_json({"v": 1, "type": "DELETE", "message_id": msg_id})
            del_a = ws_a.receive_json()
            del_b = ws_b.receive_json()
            assert del_a["type"] == "DELETE"
            assert del_b["type"] == "DELETE"
            assert del_a["at"] == del_b["at"]


@pytest.mark.asyncio
async def test_history_audit_and_unread_count_after_delete_and_edit(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    limiter.clear()
    alice_id_str, alice_token = await _async_create_user_and_token(client, "hist_del_a")
    bob_id_str, bob_token = await _async_create_user_and_token(client, "hist_del_b")
    alice_id = uuid.UUID(alice_id_str)
    bob_id = uuid.UUID(bob_id_str)

    conv_res = await client.post(
        "/conversations",
        json={"peer_id": bob_id_str},
        headers={"Authorization": f"Bearer {alice_token}"},
    )
    assert conv_res.status_code == 201
    conv_id = uuid.UUID(conv_res.json()["id"])

    # Message 1: edited (2 versions), unread -> MUST count as 1 unread (never 2!)
    m_edited = await _seed_message_with_edits(
        db_session,
        conv_id=conv_id,
        sender_id=alice_id,
        bodies=[b"edited_v1", b"edited_v2"],
    )
    # Message 2: deleted -> MUST count as 0 unread, return no ciphertext in history/audit
    m_deleted = await _seed_message_with_edits(
        db_session,
        conv_id=conv_id,
        sender_id=alice_id,
        bodies=[b"deleted_v1", b"deleted_v2"],
    )
    ws = _RecordingSocket()
    await handle_delete_frame(
        alice_id, ws, ClientDeleteFrame(message_id=str(m_deleted.id))  # type: ignore[arg-type]
    )

    # Check both GET /conversations and POST /conversations (existing -> _get_conversation_stats)
    list_res = await client.get(
        "/conversations", headers={"Authorization": f"Bearer {bob_token}"}
    )
    assert list_res.status_code == 200
    assert list_res.json()[0]["unread_count"] == 1
    assert list_res.json()[0]["last_message_at"] is not None

    create_existing_res = await client.post(
        "/conversations",
        json={"peer_id": alice_id_str},
        headers={"Authorization": f"Bearer {bob_token}"},
    )
    assert create_existing_res.status_code == 200
    assert create_existing_res.json()["unread_count"] == 1

    # History returns empty ciphertext and erased_at on every version of deleted message
    hist_res = await client.get(
        f"/conversations/{conv_id}/messages",
        headers={"Authorization": f"Bearer {bob_token}"},
    )
    assert hist_res.status_code == 200
    del_entry = next(m for m in hist_res.json() if m["id"] == str(m_deleted.id))
    for v in del_entry["versions"]:
        assert v["ciphertext"] == ""
        assert v["erased_at"] is not None

    # Audit reports 0 ciphertext_bytes for deleted message and omits it from ciphertext_sample
    audit_res = await client.get(
        "/me/audit", headers={"Authorization": f"Bearer {bob_token}"}
    )
    assert audit_res.status_code == 200
    audit = audit_res.json()
    del_audit = next(m for m in audit["messages"] if m["id"] == str(m_deleted.id))
    assert del_audit["ciphertext_bytes"] == 0
    assert audit["ciphertext_sample"]["message_id"] == str(m_edited.id)
    assert bob_id != alice_id


@pytest.mark.asyncio
async def test_delete_failure_before_commit_rolls_back_and_sends_nothing(
    db_session: AsyncSession,
) -> None:
    limiter.clear()
    alice = await _create_db_user(db_session, "del_rb_a")
    bob = await _create_db_user(db_session, "del_rb_b")
    conv = await _create_db_conv(db_session, alice, bob)
    msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        bodies=[b"survive_rollback"],
    )

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        with patch.object(
            AsyncSession,
            "commit",
            side_effect=RuntimeError("simulated db failure"),
        ):
            with pytest.raises(RuntimeError, match="simulated db failure"):
                await handle_delete_frame(
                    alice.user_id,
                    ws_a,  # type: ignore[arg-type]
                    ClientDeleteFrame(message_id=str(msg.id)),
                )
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert ws_a.sent_json == []
    assert ws_b.sent_json == []
    async with get_session_factory()() as check_db:
        vers = list(
            (
                await check_db.execute(
                    select(MessageVersion).where(MessageVersion.message_id == msg.id)
                )
            ).scalars()
        )
        assert len(vers) == 1
        assert vers[0].ciphertext == b"survive_rollback"
        assert vers[0].erased_at is None


@pytest.mark.asyncio
async def test_sqlite_delete_vs_delete_retry_leaves_exactly_one_tombstone(
    db_session: AsyncSession,
) -> None:
    limiter.clear()
    alice = await _create_db_user(db_session, "del_retry_a")
    bob = await _create_db_user(db_session, "del_retry_b")
    conv = await _create_db_conv(db_session, alice, bob)
    msg = await _seed_message_with_edits(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
    )

    real_commit = AsyncSession.commit
    attempts = 0

    async def fail_first_commit(self: AsyncSession) -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise IntegrityError(
                "INSERT",
                {},
                Exception(
                    "UNIQUE constraint failed: message_versions.message_id, "
                    "message_versions.version_no"
                ),
            )
        await real_commit(self)

    ws = _RecordingSocket()
    with patch.object(AsyncSession, "commit", fail_first_commit):
        await handle_delete_frame(
            alice.user_id, ws, ClientDeleteFrame(message_id=str(msg.id))  # type: ignore[arg-type]
        )
    assert attempts == 2

    async with get_session_factory()() as check_db:
        vers = list(
            (
                await check_db.execute(
                    select(MessageVersion).where(MessageVersion.message_id == msg.id)
                )
            ).scalars()
        )
        assert [v.action for v in vers] == [VersionAction.CREATE, VersionAction.DELETE]


@pytest.mark.asyncio
async def test_postgresql_delete_locks_only_message_row_new_message_does_not_wait(
    db_session: AsyncSession,
) -> None:
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL for real FOR UPDATE OF messages row lock")

    limiter.clear()
    alice = await _create_db_user(db_session, "pg_del_conv_a")
    bob = await _create_db_user(db_session, "pg_del_conv_b")
    conv = await _create_db_conv(db_session, alice, bob)
    msg = await _seed_message_with_edits(
        db_session, conv_id=conv.id, sender_id=alice.user_id
    )

    session_factory = get_session_factory()
    async with session_factory() as lock_sess:
        # Hold the exact same FOR UPDATE OF messages lock as handle_delete_frame
        await lock_sess.execute(
            select(Message, Conversation)
            .join(Conversation, Message.conversation_id == Conversation.id)
            .where(Message.id == msg.id)
            .with_for_update(of=Message)
        )
        ws = _RecordingSocket()
        new_msg_frame = ClientMessageFrame(
            conversation_id=str(conv.id),
            client_msg_id=str(uuid.uuid4()),
            ctype=1,
            body=base64.b64encode(b"concurrent_new_msg").decode(),
        )
        # Must NOT block on the Conversation row!
        await asyncio.wait_for(
            handle_message_frame(alice.user_id, ws, new_msg_frame),  # type: ignore[arg-type]
            timeout=3.0,
        )
        assert ws.sent_json[0]["type"] == "ACK"
        await lock_sess.rollback()


@pytest.mark.asyncio
async def test_postgresql_delete_vs_read_both_orders(
    db_session: AsyncSession,
) -> None:
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL for real row-level locking")

    limiter.clear()
    alice = await _create_db_user(db_session, "pg_dr_a")
    bob = await _create_db_user(db_session, "pg_dr_b")
    conv = await _create_db_conv(db_session, alice, bob)

    # Order 1: DELETE holds lock, READ waits -> DELETE wins, READ writes/sends nothing
    m1 = await _seed_message_with_edits(db_session, conv_id=conv.id, sender_id=alice.user_id)
    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        async with get_session_factory()() as holder:
            await holder.execute(
                select(Message).where(Message.id == m1.id).with_for_update()
            )
            read_task = asyncio.create_task(
                handle_read_frame(
                    bob.user_id, ws_b, ClientReadFrame(message_id=str(m1.id))  # type: ignore[arg-type]
                )
            )
            await _wait_for_pg_lock_waiter()
            # Commit DELETE tombstone directly before releasing lock
            now = datetime.now(UTC)
            ver = await holder.scalar(
                select(MessageVersion).where(
                    MessageVersion.message_id == m1.id, MessageVersion.version_no == 1
                )
            )
            assert ver is not None
            ver.ciphertext = b""
            ver.erased_at = now
            holder.add(
                MessageVersion(
                    message_id=m1.id,
                    version_no=2,
                    ctype=1,
                    ciphertext=b"",
                    action=VersionAction.DELETE,
                    actor_id=alice.user_id,
                    created_at=now,
                    erased_at=now,
                )
            )
            msg_row = await holder.scalar(select(Message).where(Message.id == m1.id))
            assert msg_row is not None
            msg_row.current_version = 2
            await holder.commit()

            await asyncio.wait_for(read_task, timeout=5.0)
            assert ws_a.sent_json == []  # READ sent nothing!

        # Order 2: READ holds lock, DELETE waits -> READ wins, DELETE returns already_read
        m2 = await _seed_message_with_edits(db_session, conv_id=conv.id, sender_id=alice.user_id)
        async with get_session_factory()() as holder:
            await holder.execute(
                select(Message).where(Message.id == m2.id).with_for_update()
            )
            del_task = asyncio.create_task(
                handle_delete_frame(
                    alice.user_id, ws_a, ClientDeleteFrame(message_id=str(m2.id))  # type: ignore[arg-type]
                )
            )
            await _wait_for_pg_lock_waiter()
            msg_row2 = await holder.scalar(select(Message).where(Message.id == m2.id))
            assert msg_row2 is not None
            msg_row2.status = MessageStatus.READ
            msg_row2.read_at = datetime.now(UTC)
            await holder.commit()

            await asyncio.wait_for(del_task, timeout=5.0)
            assert ws_a.sent_json[-1]["code"] == "already_read"
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_postgresql_delete_vs_edit_and_delete_vs_delete_both_orders(
    db_session: AsyncSession,
) -> None:
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL for real row-level locking")

    limiter.clear()
    alice = await _create_db_user(db_session, "pg_de_a")
    bob = await _create_db_user(db_session, "pg_de_b")
    conv = await _create_db_conv(db_session, alice, bob)
    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        # 1. EDIT holds lock, DELETE waits -> EDIT commits v2 -> DELETE sees & erases v1 AND v2!
        m1 = await _seed_message_with_edits(
            db_session, conv_id=conv.id, sender_id=alice.user_id, bodies=[b"orig_v1"]
        )
        async with get_session_factory()() as holder:
            await holder.execute(
                select(Message).where(Message.id == m1.id).with_for_update()
            )
            del_task = asyncio.create_task(
                handle_delete_frame(
                    alice.user_id, ws_a, ClientDeleteFrame(message_id=str(m1.id))  # type: ignore[arg-type]
                )
            )
            await _wait_for_pg_lock_waiter()
            now = datetime.now(UTC)
            holder.add(
                MessageVersion(
                    message_id=m1.id,
                    version_no=2,
                    ctype=1,
                    ciphertext=b"just_committed_edit_v2",
                    action=VersionAction.EDIT,
                    actor_id=alice.user_id,
                    created_at=now,
                )
            )
            row1 = await holder.scalar(select(Message).where(Message.id == m1.id))
            assert row1 is not None
            row1.current_version = 2
            await holder.commit()

            await asyncio.wait_for(del_task, timeout=5.0)
        async with get_session_factory()() as check_db:
            vers = list(
                (
                    await check_db.execute(
                        select(MessageVersion)
                        .where(MessageVersion.message_id == m1.id)
                        .order_by(MessageVersion.version_no.asc())
                    )
                ).scalars()
            )
            assert [v.action for v in vers] == [
                VersionAction.CREATE,
                VersionAction.EDIT,
                VersionAction.DELETE,
            ]
            assert all(v.ciphertext == b"" and v.erased_at is not None for v in vers)

        # 2. DELETE holds lock, EDIT waits -> DELETE commits -> EDIT retries, returns forbidden
        m2 = await _seed_message_with_edits(
            db_session, conv_id=conv.id, sender_id=alice.user_id, bodies=[b"orig_m2"]
        )
        ws_a.sent_json.clear()
        async with get_session_factory()() as holder:
            await holder.execute(
                select(Message).where(Message.id == m2.id).with_for_update()
            )
            edit_task = asyncio.create_task(
                handle_edit_frame(
                    alice.user_id,
                    ws_a,  # type: ignore[arg-type]
                    ClientEditFrame(
                        message_id=str(m2.id),
                        ctype=1,
                        body=base64.b64encode(b"racing_edit").decode(),
                    ),
                )
            )
            await _wait_for_pg_lock_waiter()
            now = datetime.now(UTC)
            ver2 = await holder.scalar(
                select(MessageVersion).where(
                    MessageVersion.message_id == m2.id, MessageVersion.version_no == 1
                )
            )
            assert ver2 is not None
            ver2.ciphertext = b""
            ver2.erased_at = now
            holder.add(
                MessageVersion(
                    message_id=m2.id,
                    version_no=2,
                    ctype=1,
                    ciphertext=b"",
                    action=VersionAction.DELETE,
                    actor_id=alice.user_id,
                    created_at=now,
                    erased_at=now,
                )
            )
            row2 = await holder.scalar(select(Message).where(Message.id == m2.id))
            assert row2 is not None
            row2.current_version = 2
            await holder.commit()

            await asyncio.wait_for(edit_task, timeout=5.0)
            assert ws_a.sent_json[-1]["code"] == "forbidden"

        # 3. DELETE holds lock, second DELETE waits -> exactly one tombstone, replay original `at`
        m3 = await _seed_message_with_edits(
            db_session, conv_id=conv.id, sender_id=alice.user_id, bodies=[b"orig_m3"]
        )
        ws_a.sent_json.clear()
        async with get_session_factory()() as holder:
            await holder.execute(
                select(Message).where(Message.id == m3.id).with_for_update()
            )
            del2_task = asyncio.create_task(
                handle_delete_frame(
                    alice.user_id, ws_a, ClientDeleteFrame(message_id=str(m3.id))  # type: ignore[arg-type]
                )
            )
            await _wait_for_pg_lock_waiter()
            orig_now = datetime.now(UTC) - timedelta(seconds=1)
            ver3 = await holder.scalar(
                select(MessageVersion).where(
                    MessageVersion.message_id == m3.id, MessageVersion.version_no == 1
                )
            )
            assert ver3 is not None
            ver3.ciphertext = b""
            ver3.erased_at = orig_now
            holder.add(
                MessageVersion(
                    message_id=m3.id,
                    version_no=2,
                    ctype=1,
                    ciphertext=b"",
                    action=VersionAction.DELETE,
                    actor_id=alice.user_id,
                    created_at=orig_now,
                    erased_at=orig_now,
                )
            )
            row3 = await holder.scalar(select(Message).where(Message.id == m3.id))
            assert row3 is not None
            row3.current_version = 2
            await holder.commit()

            await asyncio.wait_for(del2_task, timeout=5.0)
            assert ws_a.sent_json[-1]["type"] == "DELETE"
            assert ws_a.sent_json[-1]["message_id"] == str(m3.id)
            assert ws_a.sent_json[-1]["at"] == orig_now.isoformat().replace("+00:00", "Z")

        async with get_session_factory()() as check_db:
            vers3 = list(
                (
                    await check_db.execute(
                        select(MessageVersion).where(MessageVersion.message_id == m3.id)
                    )
                ).scalars()
            )
            assert [v.action for v in vers3] == [VersionAction.CREATE, VersionAction.DELETE]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]
