"""Automated tests for WebSocket Message Router, persistence, delivery, and idempotency."""
import asyncio
import base64
import logging
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.testclient import TestClient

from app.core.config import get_settings
from app.core.db import get_engine, get_session_factory
from app.main import app
from app.models.conversation import Conversation
from app.models.message import Message, MessageStatus
from app.models.message_version import MessageVersion, VersionAction
from app.ws.envelope import ClientMessageFrame
from app.ws.registry import registry
from app.ws.router import (
    _is_message_uniqueness_conflict,
    _normalize_ack_status,
    handle_message_frame,
)


def _create_user_and_tokens(
    client: TestClient,
    username_prefix: str = "ws_router",
    password: str = "P@ssword12345!",
) -> tuple[str, str, str]:
    """Register and login a unique test user synchronously via TestClient."""
    unique_user = f"{username_prefix}_{uuid.uuid4().hex[:8]}"
    reg_res = client.post(
        "/auth/register",
        json={"username": unique_user, "password": password, "display_name": unique_user.title()},
    )
    assert reg_res.status_code == 201
    user_id = reg_res.json()["user_id"]

    login_res = client.post(
        "/auth/login",
        json={"username": unique_user, "password": password},
    )
    assert login_res.status_code == 200
    tokens = login_res.json()
    return user_id, tokens["access_token"], tokens["refresh_token"]


async def _create_conversation(
    db: AsyncSession,
    user_a_id: uuid.UUID,
    user_b_id: uuid.UUID,
) -> Conversation:
    """Create a canonical conversation pair in the database."""
    ua, ub = sorted([user_a_id, user_b_id])
    conv = Conversation(user_a_id=ua, user_b_id=ub)
    db.add(conv)
    await db.commit()
    await db.refresh(conv)
    return conv


# ============================================================================
# Test 1 — Successful recipient delivery
# ============================================================================


async def test_message_routing_successful_recipient_delivery(
    db_session: AsyncSession,
) -> None:
    """Sender sends MESSAGE; recipient receives MESSAGE; sender gets ACK; DB stores bytes."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_route")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_route")

        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        raw_payload = b"encrypted_secret_payload_alice_to_bob_v1"
        b64_body = base64.b64encode(raw_payload).decode("ascii")
        client_msg_id = str(uuid.uuid4())

        with client.websocket_connect("/ws") as ws_a:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"

            with client.websocket_connect("/ws") as ws_b:
                ws_b.send_json({"type": "AUTH", "token": token_b})
                assert ws_b.receive_json()["type"] == "AUTH_OK"

                msg_frame = {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": client_msg_id,
                    "ctype": 1,
                    "body": b64_body,
                }
                ws_a.send_json(msg_frame)

                # Sender A receives ACK
                ack = ws_a.receive_json()
                assert ack["type"] == "ACK"
                assert ack["v"] == 1
                assert ack["client_msg_id"] == client_msg_id
                assert ack["status"] == "SENT"
                server_msg_id = ack["message_id"]

                # Recipient B receives MESSAGE frame
                delivered = ws_b.receive_json()
                assert delivered["type"] == "MESSAGE"
                assert delivered["v"] == 1
                assert delivered["message_id"] == server_msg_id
                assert delivered["conversation_id"] == str(conv.id)
                assert delivered["sender_id"] == uid_a
                assert delivered["version_no"] == 1
                assert delivered["ctype"] == 1
                assert delivered["body"] == b64_body
                assert "created_at" in delivered

        # Verify DB records
        stmt_msg = select(Message).where(Message.id == uuid.UUID(server_msg_id))
        msg_rows = list((await db_session.execute(stmt_msg)).scalars().all())
        assert len(msg_rows) == 1
        msg = msg_rows[0]
        assert msg.conversation_id == conv.id
        assert msg.sender_id == uuid.UUID(uid_a)
        assert msg.client_msg_id == uuid.UUID(client_msg_id)
        assert msg.current_version == 1
        assert msg.status == MessageStatus.SENT

        stmt_ver = select(MessageVersion).where(MessageVersion.message_id == msg.id)
        ver_rows = list((await db_session.execute(stmt_ver)).scalars().all())
        assert len(ver_rows) == 1
        ver = ver_rows[0]
        assert ver.version_no == 1
        assert ver.ctype == 1
        assert ver.action == VersionAction.CREATE
        assert ver.actor_id == uuid.UUID(uid_a)
        assert ver.ciphertext == raw_payload


# ============================================================================
# Test 2 — Offline recipient
# ============================================================================


async def test_message_routing_offline_recipient_queued(
    db_session: AsyncSession,
) -> None:
    """Sender sends MESSAGE to offline recipient; ACK status is QUEUED; DB rows exist."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_off")
        uid_b, _, _ = _create_user_and_tokens(client, "bob_off")

        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        assert not registry.is_online(uid_b)

        client_msg_id = str(uuid.uuid4())
        raw_payload = b"queued_payload_for_offline_recipient"
        b64_body = base64.b64encode(raw_payload).decode("ascii")

        with client.websocket_connect("/ws") as ws_a:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"

            msg_frame = {
                "v": 1,
                "type": "MESSAGE",
                "conversation_id": str(conv.id),
                "client_msg_id": client_msg_id,
                "ctype": 3,
                "body": b64_body,
            }
            ws_a.send_json(msg_frame)

            ack = ws_a.receive_json()
            assert ack["type"] == "ACK"
            assert ack["client_msg_id"] == client_msg_id
            assert ack["status"] == "QUEUED"
            server_msg_id = ack["message_id"]

        # Verify DB rows exist with QUEUED status
        stmt_msg = select(Message).where(Message.id == uuid.UUID(server_msg_id))
        msg = (await db_session.execute(stmt_msg)).scalar_one()
        assert msg.status == MessageStatus.QUEUED

        stmt_ver = select(MessageVersion).where(MessageVersion.message_id == msg.id)
        ver = (await db_session.execute(stmt_ver)).scalar_one()
        assert ver.ciphertext == raw_payload
        assert ver.version_no == 1
        assert ver.action == VersionAction.CREATE


# ============================================================================
# Test 3 — Duplicate client_msg_id
# ============================================================================


async def test_message_routing_duplicate_client_msg_id_idempotency(
    db_session: AsyncSession,
) -> None:
    """Same client_msg_id sent twice yields identical server message_id and no duplicate rows."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_dup")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_dup")

        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        client_msg_id = str(uuid.uuid4())
        b64_body = base64.b64encode(b"idempotency_test_payload").decode("ascii")

        with client.websocket_connect("/ws") as ws_a:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"

            with client.websocket_connect("/ws") as ws_b:
                ws_b.send_json({"type": "AUTH", "token": token_b})
                assert ws_b.receive_json()["type"] == "AUTH_OK"

                msg_frame = {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": client_msg_id,
                    "ctype": 1,
                    "body": b64_body,
                }

                # First transmission
                ws_a.send_json(msg_frame)
                ack1 = ws_a.receive_json()
                assert ack1["type"] == "ACK"
                assert ack1["status"] == "SENT"
                server_msg_id_1 = ack1["message_id"]

                delivered = ws_b.receive_json()
                assert delivered["type"] == "MESSAGE"
                assert delivered["message_id"] == server_msg_id_1

                # Second transmission with exact same client_msg_id
                ws_a.send_json(msg_frame)
                ack2 = ws_a.receive_json()
                assert ack2["type"] == "ACK"
                assert ack2["status"] == "SENT"
                assert ack2["message_id"] == server_msg_id_1

                # Verify ws_b did NOT receive any second message (check with PING/PONG)
                ws_b.send_json({"type": "PING"})
                assert ws_b.receive_json() == {"type": "PONG"}

        # Verify only one Message and one MessageVersion row exist
        stmt_msg = select(Message).where(Message.sender_id == uuid.UUID(uid_a))
        msgs = list((await db_session.execute(stmt_msg)).scalars().all())
        assert len(msgs) == 1

        stmt_ver = select(MessageVersion).where(MessageVersion.message_id == msgs[0].id)
        vers = list((await db_session.execute(stmt_ver)).scalars().all())
        assert len(vers) == 1


# ============================================================================
# Test 4 — Sender outside conversation
# ============================================================================


async def test_message_routing_sender_outside_conversation_rejected(
    db_session: AsyncSession,
) -> None:
    """Non-participant sender receives ERROR conversation_not_found; no rows or delivery."""
    with TestClient(app) as client:
        uid_a, _, _ = _create_user_and_tokens(client, "alice_out")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_out")
        uid_c, token_c, _ = _create_user_and_tokens(client, "charlie_out")

        # Conversation exists between Alice and Bob
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        client_msg_id = str(uuid.uuid4())
        b64_body = base64.b64encode(b"intruder_message_payload").decode("ascii")

        with client.websocket_connect("/ws") as ws_b:
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            with client.websocket_connect("/ws") as ws_c:
                ws_c.send_json({"type": "AUTH", "token": token_c})
                assert ws_c.receive_json()["type"] == "AUTH_OK"

                # Charlie (not participant) sends MESSAGE for Alice-Bob conv
                msg_frame = {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": client_msg_id,
                    "ctype": 1,
                    "body": b64_body,
                }
                ws_c.send_json(msg_frame)

                # Charlie receives ERROR conversation_not_found
                err = ws_c.receive_json()
                assert err["type"] == "ERROR"
                assert err["code"] == "conversation_not_found"
                assert err.get("client_msg_id") == client_msg_id

                # Bob receives nothing: verify via PING
                ws_b.send_json({"type": "PING"})
                assert ws_b.receive_json() == {"type": "PONG"}

        # Verify no Message or MessageVersion was inserted
        stmt_msg = select(Message).where(Message.client_msg_id == uuid.UUID(client_msg_id))
        msgs = list((await db_session.execute(stmt_msg)).scalars().all())
        assert len(msgs) == 0


# ============================================================================
# Test 5 — Invalid envelope keeps connection alive
# ============================================================================


def test_message_routing_invalid_envelope_keeps_connection_alive() -> None:
    """Invalid text frame yields ERROR frame and connection remains open for PING/PONG."""
    with TestClient(app) as client:
        _, token, _ = _create_user_and_tokens(client, "alice_inv")

        with client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            # Send invalid envelope (invalid UUID and invalid ctype)
            bad_frame = {
                "v": 1,
                "type": "MESSAGE",
                "conversation_id": "not-a-valid-uuid",
                "client_msg_id": "not-a-valid-uuid",
                "ctype": 99,
                "body": "AQID",
            }
            ws.send_json(bad_frame)

            err = ws.receive_json()
            assert err["type"] == "ERROR"
            assert err["code"] == "invalid_frame"

            # Connection remains open and responds to PING
            ws.send_json({"type": "PING"})
            pong = ws.receive_json()
            assert pong == {"type": "PONG"}


# ============================================================================
# Test 6 — Sender with multiple tabs
# ============================================================================


async def test_message_routing_sender_multiple_tabs_ack_isolation(
    db_session: AsyncSession,
) -> None:
    """When sender has 2 tabs, ACK is sent only to submitting tab; recipient gets MESSAGE."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_tabs")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_tabs")

        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        client_msg_id = str(uuid.uuid4())
        b64_body = base64.b64encode(b"multi_tab_message_payload").decode("ascii")

        with client.websocket_connect("/ws") as ws_a1:
            ws_a1.send_json({"type": "AUTH", "token": token_a})
            assert ws_a1.receive_json()["type"] == "AUTH_OK"

            with client.websocket_connect("/ws") as ws_a2:
                ws_a2.send_json({"type": "AUTH", "token": token_a})
                assert ws_a2.receive_json()["type"] == "AUTH_OK"

                with client.websocket_connect("/ws") as ws_b:
                    ws_b.send_json({"type": "AUTH", "token": token_b})
                    assert ws_b.receive_json()["type"] == "AUTH_OK"

                    # Tab 1 sends MESSAGE
                    msg_frame = {
                        "v": 1,
                        "type": "MESSAGE",
                        "conversation_id": str(conv.id),
                        "client_msg_id": client_msg_id,
                        "ctype": 1,
                        "body": b64_body,
                    }
                    ws_a1.send_json(msg_frame)

                    # Tab 1 receives ACK
                    ack = ws_a1.receive_json()
                    assert ack["type"] == "ACK"
                    assert ack["client_msg_id"] == client_msg_id
                    server_msg_id = ack["message_id"]

                    # Tab 2 must NOT receive this ACK: verify via PING
                    ws_a2.send_json({"type": "PING"})
                    assert ws_a2.receive_json() == {"type": "PONG"}

                    # Recipient B receives MESSAGE frame
                    delivered = ws_b.receive_json()
                    assert delivered["type"] == "MESSAGE"
                    assert delivered["message_id"] == server_msg_id


# ============================================================================
# Additional Coverage Tests
# ============================================================================


async def test_message_routing_unknown_conversation_uuid_returns_error() -> None:
    """MESSAGE for completely non-existent conversation returns conversation_not_found."""
    with TestClient(app) as client:
        _, token, _ = _create_user_and_tokens(client, "alice_unk_c")

        with client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            random_conv_id = str(uuid.uuid4())
            msg_frame = {
                "v": 1,
                "type": "MESSAGE",
                "conversation_id": random_conv_id,
                "client_msg_id": str(uuid.uuid4()),
                "ctype": 1,
                "body": base64.b64encode(b"payload").decode("ascii"),
            }
            ws.send_json(msg_frame)

            err = ws.receive_json()
            assert err["type"] == "ERROR"
            assert err["code"] == "conversation_not_found"


def test_message_routing_unsupported_protocol_version() -> None:
    """Envelope with unsupported version returns unsupported_version and socket stays open."""
    with TestClient(app) as client:
        _, token, _ = _create_user_and_tokens(client, "alice_bad_v")

        with client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            bad_version_frame = {
                "v": 2,
                "type": "MESSAGE",
                "conversation_id": str(uuid.uuid4()),
                "client_msg_id": str(uuid.uuid4()),
                "ctype": 1,
                "body": "AQID",
            }
            ws.send_json(bad_version_frame)

            err = ws.receive_json()
            assert err["type"] == "ERROR"
            assert err["code"] == "unsupported_version"

            # Verify connection stays alive
            ws.send_json({"type": "PING"})
            assert ws.receive_json() == {"type": "PONG"}


# ============================================================================
# P2.7 Commit 1 — Duplicate ACK Normalization & IntegrityError Safety
# ============================================================================


class _RecordingSocket:
    """Minimal async WebSocket stand-in for direct router and concurrency tests."""

    def __init__(self) -> None:
        self.sent_json: list[dict] = []

    async def send_json(self, data: dict) -> None:
        self.sent_json.append(data)


async def _seed_message_with_version(
    db: AsyncSession,
    *,
    conv_id: uuid.UUID,
    sender_id: uuid.UUID,
    client_msg_id: uuid.UUID,
    status: MessageStatus,
    ciphertext: bytes = b"original_seeded_ciphertext",
    ctype: int = 1,
    created_at: datetime | None = None,
    delivered_at: datetime | None = None,
    read_at: datetime | None = None,
) -> Message:
    """Insert a message and version 1 with explicit status and timestamps."""
    ts = created_at or datetime(2026, 12, 18, 10, 0, 0, 123456, tzinfo=UTC)
    msg = Message(
        id=uuid.uuid4(),
        conversation_id=conv_id,
        sender_id=sender_id,
        client_msg_id=client_msg_id,
        current_version=1,
        status=status,
        created_at=ts,
        delivered_at=delivered_at,
        read_at=read_at,
    )
    ver = MessageVersion(
        id=uuid.uuid4(),
        message_id=msg.id,
        version_no=1,
        ctype=ctype,
        ciphertext=ciphertext,
        action=VersionAction.CREATE,
        actor_id=sender_id,
        created_at=ts,
    )
    db.add(msg)
    db.add(ver)
    await db.commit()
    await db.refresh(msg)
    return msg


def _naive_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone(UTC).replace(tzinfo=None)
    return dt


def _parse_iso_z_naive(ts: str) -> datetime:
    assert ts.endswith("Z"), f"Expected Z-suffixed UTC timestamp, got {ts!r}"
    return datetime.fromisoformat(ts[:-1] + "+00:00").astimezone(UTC).replace(tzinfo=None)


def test_normalize_ack_status_mapping() -> None:
    """QUEUED maps to QUEUED; every other enum/string status maps to SENT."""
    assert _normalize_ack_status(MessageStatus.QUEUED) == "QUEUED"
    assert _normalize_ack_status("QUEUED") == "QUEUED"
    assert _normalize_ack_status(MessageStatus.SENT) == "SENT"
    assert _normalize_ack_status("SENT") == "SENT"
    assert _normalize_ack_status(MessageStatus.DELIVERED) == "SENT"
    assert _normalize_ack_status("DELIVERED") == "SENT"
    assert _normalize_ack_status("READ") == "SENT"
    assert _normalize_ack_status("UNKNOWN_FUTURE_STATE") == "SENT"


def test_is_message_uniqueness_conflict_classification() -> None:
    """Only exact uq_messages_sender_id_client_msg_id conflicts classify as duplicate."""

    class _FakeDriverError(Exception):
        def __init__(
            self,
            msg: str,
            *,
            sqlstate: str | None = None,
            pgcode: str | None = None,
            constraint_name: str | None = None,
        ) -> None:
            super().__init__(msg)
            self.sqlstate = sqlstate
            self.pgcode = pgcode
            self.constraint_name = constraint_name

    # Missing orig
    assert _is_message_uniqueness_conflict(IntegrityError("stmt", {}, None)) is False  # type: ignore[arg-type]

    # PostgreSQL asyncpg-shaped exact match (orig.__cause__)
    pg_match_cause = _FakeDriverError(
        "duplicate key value violates unique constraint",
        sqlstate="23505",
        constraint_name="uq_messages_sender_id_client_msg_id",
    )
    pg_match_orig = _FakeDriverError(
        "duplicate key value violates unique constraint",
        sqlstate="23505",
        constraint_name=None,
    )
    pg_match_orig.__cause__ = pg_match_cause
    assert _is_message_uniqueness_conflict(IntegrityError("stmt", {}, pg_match_orig)) is True

    # PostgreSQL direct driver exception match (pgcode)
    pg_direct = _FakeDriverError(
        "duplicate key value",
        pgcode="23505",
        constraint_name="uq_messages_sender_id_client_msg_id",
    )
    assert _is_message_uniqueness_conflict(IntegrityError("stmt", {}, pg_direct)) is True

    # PostgreSQL wrong constraint (PK, version uniqueness, etc.)
    pg_pk_cause = _FakeDriverError(
        "duplicate key on pk_messages",
        sqlstate="23505",
        constraint_name="pk_messages",
    )
    pg_pk_orig = _FakeDriverError("duplicate key", sqlstate="23505")
    pg_pk_orig.__cause__ = pg_pk_cause
    assert _is_message_uniqueness_conflict(IntegrityError("stmt", {}, pg_pk_orig)) is False

    # PostgreSQL wrong SQLSTATE even with matching constraint name
    pg_fk_cause = _FakeDriverError(
        "foreign key violation",
        sqlstate="23503",
        constraint_name="uq_messages_sender_id_client_msg_id",
    )
    pg_fk_orig = Exception("foreign key violation")
    pg_fk_orig.__cause__ = pg_fk_cause
    assert _is_message_uniqueness_conflict(IntegrityError("stmt", {}, pg_fk_orig)) is False

    # PostgreSQL sqlstate present without constraint_name must NOT fall back to SQLite text match
    pg_no_constraint = _FakeDriverError(
        "UNIQUE constraint failed: messages.sender_id, messages.client_msg_id",
        sqlstate="23514",
        constraint_name=None,
    )
    assert _is_message_uniqueness_conflict(IntegrityError("stmt", {}, pg_no_constraint)) is False

    # SQLite exact message match
    sqlite_exact = Exception(
        "UNIQUE constraint failed: messages.sender_id, messages.client_msg_id"
    )
    assert _is_message_uniqueness_conflict(IntegrityError("stmt", {}, sqlite_exact)) is True

    # SQLite unrelated or non-exact strings must NOT match
    non_matching = [
        "UNIQUE constraint failed: messages.id",
        "UNIQUE constraint failed: messages.client_msg_id, messages.sender_id",
        "UNIQUE constraint failed: messages.sender_id, messages.client_msg_id, messages.id",
        "CHECK constraint failed: ck_message_versions_ctype_values",
        "FOREIGN KEY constraint failed",
        "prefix UNIQUE constraint failed: messages.sender_id, messages.client_msg_id",
        "UNIQUE constraint failed: messages.sender_id, messages.client_msg_id suffix",
        "uq_messages_sender_id_client_msg_id",
    ]
    for err_text in non_matching:
        assert (
            _is_message_uniqueness_conflict(IntegrityError("stmt", {}, Exception(err_text)))
            is False
        ), f"Should not match: {err_text!r}"


@pytest.mark.parametrize(
    ("stored_status", "expected_ack_status", "set_delivered_at", "set_read_at"),
    [
        (MessageStatus.SENT, "SENT", False, False),
        (MessageStatus.QUEUED, "QUEUED", False, False),
        (MessageStatus.DELIVERED, "SENT", True, False),
    ],
)
async def test_duplicate_lookup_path_normalizes_ack_and_keeps_socket_usable(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
    stored_status: MessageStatus,
    expected_ack_status: str,
    set_delivered_at: bool,
    set_read_at: bool,
) -> None:
    """Path 1 normalizes ACK status without mutating stored rows or closing the WebSocket."""
    caplog.set_level(logging.DEBUG)
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_p1_dup")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_p1_dup")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        orig_created_at = datetime(2026, 12, 18, 10, 1, 2, 345678, tzinfo=UTC)
        orig_delivered_at = (
            orig_created_at + timedelta(seconds=2) if set_delivered_at else None
        )
        orig_read_at = orig_created_at + timedelta(seconds=5) if set_read_at else None
        orig_ciphertext = b"secret_original_ciphertext_p1"
        retry_ciphertext = b"secret_retry_ciphertext_p1"
        followup_ciphertext = b"secret_followup_ciphertext_p1"
        dup_client_msg_id = uuid.uuid4()

        seeded = await _seed_message_with_version(
            db_session,
            conv_id=conv.id,
            sender_id=uuid.UUID(uid_a),
            client_msg_id=dup_client_msg_id,
            status=stored_status,
            ciphertext=orig_ciphertext,
            created_at=orig_created_at,
            delivered_at=orig_delivered_at,
            read_at=orig_read_at,
        )

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            # Duplicate retry must normalize status, preserve identity/created_at, and not re-push
            ws_a.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": str(dup_client_msg_id),
                    "ctype": 1,
                    "body": base64.b64encode(retry_ciphertext).decode("ascii"),
                }
            )
            ack = ws_a.receive_json()
            assert ack["v"] == 1
            assert ack["type"] == "ACK"
            assert ack["client_msg_id"] == str(dup_client_msg_id)
            assert ack["message_id"] == str(seeded.id)
            assert ack["status"] == expected_ack_status
            assert _parse_iso_z_naive(ack["created_at"]) == _naive_utc(orig_created_at)

            # Recipient must NOT receive duplicate message
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

            # Same WebSocket remains usable for PING/PONG and subsequent valid MESSAGE
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

            followup_id = str(uuid.uuid4())
            followup_b64 = base64.b64encode(followup_ciphertext).decode("ascii")
            ws_a.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": followup_id,
                    "ctype": 1,
                    "body": followup_b64,
                }
            )
            followup_ack = ws_a.receive_json()
            assert followup_ack["type"] == "ACK"
            assert followup_ack["client_msg_id"] == followup_id
            assert followup_ack["status"] == "SENT"
            assert followup_ack["message_id"] != str(seeded.id)

            delivered = ws_b.receive_json()
            assert delivered["type"] == "MESSAGE"
            assert delivered["message_id"] == followup_ack["message_id"]
            assert delivered["body"] == followup_b64

        async with get_session_factory()() as verify_db:
            msg_row = (
                await verify_db.execute(select(Message).where(Message.id == seeded.id))
            ).scalar_one()
            assert msg_row.status == stored_status
            assert msg_row.current_version == 1
            assert _naive_utc(msg_row.created_at) == _naive_utc(orig_created_at)
            assert _naive_utc(msg_row.delivered_at) == _naive_utc(orig_delivered_at)
            assert _naive_utc(msg_row.read_at) == _naive_utc(orig_read_at)

            orig_vers = list(
                (
                    await verify_db.execute(
                        select(MessageVersion).where(MessageVersion.message_id == seeded.id)
                    )
                )
                .scalars()
                .all()
            )
            assert len(orig_vers) == 1
            assert orig_vers[0].ciphertext == orig_ciphertext

            total_msgs = (
                await verify_db.execute(select(func.count()).select_from(Message))
            ).scalar_one()
            total_vers = (
                await verify_db.execute(select(func.count()).select_from(MessageVersion))
            ).scalar_one()
            assert total_msgs == 2
            assert total_vers == 2

        for secret in (
            token_a,
            token_b,
            "secret_original_ciphertext_p1",
            "secret_retry_ciphertext_p1",
            "secret_followup_ciphertext_p1",
            base64.b64encode(orig_ciphertext).decode("ascii"),
            base64.b64encode(retry_ciphertext).decode("ascii"),
        ):
            assert secret not in caplog.text


@pytest.mark.parametrize(
    ("stored_status", "expected_ack_status", "set_delivered_at"),
    [
        (MessageStatus.SENT, "SENT", False),
        (MessageStatus.QUEUED, "QUEUED", False),
        (MessageStatus.DELIVERED, "SENT", True),
    ],
)
async def test_duplicate_integrity_error_recovery_normalizes_ack_and_keeps_socket_usable(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
    stored_status: MessageStatus,
    expected_ack_status: str,
    set_delivered_at: bool,
) -> None:
    """Path 2 real DB IntegrityError rolls back, normalizes ACK, and leaves socket usable."""
    caplog.set_level(logging.DEBUG)
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_p2_dup")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_p2_dup")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        orig_created_at = datetime(2026, 12, 18, 11, 2, 3, 456789, tzinfo=UTC)
        orig_delivered_at = (
            orig_created_at + timedelta(seconds=3) if set_delivered_at else None
        )
        orig_ciphertext = b"secret_winner_ciphertext_p2"
        loser_ciphertext = b"secret_loser_ciphertext_p2"
        followup_ciphertext = b"secret_followup_ciphertext_p2"
        dup_client_msg_id = uuid.uuid4()

        winner_holder: dict[str, uuid.UUID] = {}
        orig_commit = AsyncSession.commit
        orig_rollback = AsyncSession.rollback
        injected = False
        rollback_count = 0
        classified_results: list[bool] = []

        async def racing_commit(self: AsyncSession):
            nonlocal injected
            if not injected:
                injected = True
                async with get_session_factory()() as competitor:
                    winner = Message(
                        id=uuid.uuid4(),
                        conversation_id=conv.id,
                        sender_id=uuid.UUID(uid_a),
                        client_msg_id=dup_client_msg_id,
                        current_version=1,
                        status=stored_status,
                        created_at=orig_created_at,
                        delivered_at=orig_delivered_at,
                    )
                    winner_ver = MessageVersion(
                        id=uuid.uuid4(),
                        message_id=winner.id,
                        version_no=1,
                        ctype=1,
                        ciphertext=orig_ciphertext,
                        action=VersionAction.CREATE,
                        actor_id=uuid.UUID(uid_a),
                        created_at=orig_created_at,
                    )
                    competitor.add(winner)
                    competitor.add(winner_ver)
                    await orig_commit(competitor)
                    winner_holder["id"] = winner.id
            return await orig_commit(self)

        async def tracked_rollback(self: AsyncSession):
            nonlocal rollback_count
            rollback_count += 1
            return await orig_rollback(self)

        def tracked_classifier(exc: IntegrityError) -> bool:
            res = _is_message_uniqueness_conflict(exc)
            classified_results.append(res)
            return res

        with (
            client.websocket_connect("/ws") as ws_a,
            client.websocket_connect("/ws") as ws_b,
        ):
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            with (
                patch.object(AsyncSession, "commit", new=racing_commit),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
                patch(
                    "app.ws.router._is_message_uniqueness_conflict",
                    side_effect=tracked_classifier,
                ),
            ):
                ws_a.send_json(
                    {
                        "v": 1,
                        "type": "MESSAGE",
                        "conversation_id": str(conv.id),
                        "client_msg_id": str(dup_client_msg_id),
                        "ctype": 1,
                        "body": base64.b64encode(loser_ciphertext).decode("ascii"),
                    }
                )
                ack = ws_a.receive_json()

            assert injected is True
            assert rollback_count >= 1
            assert classified_results == [True]
            assert ack["v"] == 1
            assert ack["type"] == "ACK"
            assert ack["client_msg_id"] == str(dup_client_msg_id)
            assert ack["message_id"] == str(winner_holder["id"])
            assert ack["status"] == expected_ack_status
            assert _parse_iso_z_naive(ack["created_at"]) == _naive_utc(orig_created_at)

            # Recipient must NOT receive the losing duplicate
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

            # Same WebSocket remains usable for PING/PONG and subsequent valid MESSAGE
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

            followup_id = str(uuid.uuid4())
            followup_b64 = base64.b64encode(followup_ciphertext).decode("ascii")
            ws_a.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": followup_id,
                    "ctype": 1,
                    "body": followup_b64,
                }
            )
            followup_ack = ws_a.receive_json()
            assert followup_ack["type"] == "ACK"
            assert followup_ack["client_msg_id"] == followup_id
            assert followup_ack["status"] == "SENT"
            assert followup_ack["message_id"] != str(winner_holder["id"])

            delivered = ws_b.receive_json()
            assert delivered["type"] == "MESSAGE"
            assert delivered["message_id"] == followup_ack["message_id"]
            assert delivered["body"] == followup_b64

        async with get_session_factory()() as verify_db:
            msg_row = (
                await verify_db.execute(
                    select(Message).where(Message.id == winner_holder["id"])
                )
            ).scalar_one()
            assert msg_row.status == stored_status
            assert msg_row.current_version == 1
            assert _naive_utc(msg_row.created_at) == _naive_utc(orig_created_at)
            assert _naive_utc(msg_row.delivered_at) == _naive_utc(orig_delivered_at)
            assert msg_row.read_at is None

            orig_vers = list(
                (
                    await verify_db.execute(
                        select(MessageVersion).where(
                            MessageVersion.message_id == winner_holder["id"]
                        )
                    )
                )
                .scalars()
                .all()
            )
            assert len(orig_vers) == 1
            assert orig_vers[0].ciphertext == orig_ciphertext

            total_msgs = (
                await verify_db.execute(select(func.count()).select_from(Message))
            ).scalar_one()
            total_vers = (
                await verify_db.execute(select(func.count()).select_from(MessageVersion))
            ).scalar_one()
            assert total_msgs == 2
            assert total_vers == 2

        for secret in (
            token_a,
            token_b,
            "secret_winner_ciphertext_p2",
            "secret_loser_ciphertext_p2",
            "secret_followup_ciphertext_p2",
            base64.b64encode(orig_ciphertext).decode("ascii"),
            base64.b64encode(loser_ciphertext).decode("ascii"),
        ):
            assert secret not in caplog.text


async def test_duplicate_future_read_status_both_paths_simulated(
    db_session: AsyncSession,
) -> None:
    """Controlled test doubles verify future stored READ normalizes to ACK SENT on both paths."""
    with TestClient(app) as client:
        uid_a, _, _ = _create_user_and_tokens(client, "alice_read_sim")
        uid_b, _, _ = _create_user_and_tokens(client, "bob_read_sim")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg_id = uuid.uuid4()
    client_msg_id = uuid.uuid4()
    orig_ts = datetime(2026, 12, 18, 12, 0, 0, 654321, tzinfo=UTC)
    fake_read_msg = SimpleNamespace(
        id=msg_id,
        status="READ",
        created_at=orig_ts,
        delivered_at=orig_ts + timedelta(seconds=1),
        read_at=orig_ts + timedelta(seconds=2),
    )

    frame = ClientMessageFrame(
        v=1,
        type="MESSAGE",
        conversation_id=str(conv.id),
        client_msg_id=str(client_msg_id),
        ctype=1,
        body=base64.b64encode(b"read_sim_ciphertext").decode("ascii"),
    )

    class _FakeResult:
        def __init__(self, value):
            self._value = value

        def scalar_one_or_none(self):
            return self._value

    # Path 1: normal duplicate lookup returns simulated READ row
    ws_p1 = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]
    orig_execute = AsyncSession.execute
    orig_commit = AsyncSession.commit
    commit_calls = 0

    async def p1_execute(self: AsyncSession, stmt, *args, **kwargs):
        sql = str(stmt)
        if "FROM messages" in sql:
            return _FakeResult(fake_read_msg)
        return await orig_execute(self, stmt, *args, **kwargs)

    async def count_commit(self: AsyncSession):
        nonlocal commit_calls
        commit_calls += 1
        return await orig_commit(self)

    try:
        with (
            patch.object(AsyncSession, "execute", new=p1_execute),
            patch.object(AsyncSession, "commit", new=count_commit),
        ):
            await handle_message_frame(uuid.UUID(uid_a), ws_p1, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    assert commit_calls == 0
    assert ws_b.sent_json == []
    assert ws_p1.sent_json == [
        {
            "v": 1,
            "type": "ACK",
            "client_msg_id": str(client_msg_id),
            "message_id": str(msg_id),
            "status": "SENT",
            "created_at": "2026-12-18T12:00:00.654321Z",
        }
    ]

    # Path 2: genuine uniqueness IntegrityError followed by lookup returning simulated READ row
    ws_p2 = _RecordingSocket()
    msg_lookups = 0
    rollback_calls = 0
    orig_rollback = AsyncSession.rollback
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]

    async def p2_execute(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal msg_lookups
        if "FROM messages" in str(stmt):
            msg_lookups += 1
            if msg_lookups == 1:
                return _FakeResult(None)
            return _FakeResult(fake_read_msg)
        return await orig_execute(self, stmt, *args, **kwargs)

    async def p2_commit(self: AsyncSession):
        raise IntegrityError(
            "INSERT INTO messages ...",
            params={},
            orig=Exception("UNIQUE constraint failed: messages.sender_id, messages.client_msg_id"),
        )

    async def p2_rollback(self: AsyncSession):
        nonlocal rollback_calls
        rollback_calls += 1
        return await orig_rollback(self)

    try:
        with (
            patch.object(AsyncSession, "execute", new=p2_execute),
            patch.object(AsyncSession, "commit", new=p2_commit),
            patch.object(AsyncSession, "rollback", new=p2_rollback),
        ):
            await handle_message_frame(uuid.UUID(uid_a), ws_p2, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    assert msg_lookups == 2
    assert rollback_calls == 1
    assert ws_b.sent_json == []
    assert ws_p2.sent_json == [
        {
            "v": 1,
            "type": "ACK",
            "client_msg_id": str(client_msg_id),
            "message_id": str(msg_id),
            "status": "SENT",
            "created_at": "2026-12-18T12:00:00.654321Z",
        }
    ]


async def test_unrelated_integrity_error_not_swallowed_even_if_matching_row_exists(
    db_session: AsyncSession,
) -> None:
    """Unrelated IntegrityErrors roll back and propagate instead of returning a fake ACK."""
    with TestClient(app) as client:
        uid_a, _, _ = _create_user_and_tokens(client, "alice_unrel_ie")
        uid_b, _, _ = _create_user_and_tokens(client, "bob_unrel_ie")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    client_msg_id = uuid.uuid4()
    frame = ClientMessageFrame(
        v=1,
        type="MESSAGE",
        conversation_id=str(conv.id),
        client_msg_id=str(client_msg_id),
        ctype=1,
        body=base64.b64encode(b"unrelated_ie_payload").decode("ascii"),
    )

    # Seed a matching row before the test loop to prove unrelated IntegrityErrors
    # are NOT swallowed even when stmt_existing would find a match in the database.
    await _seed_message_with_version(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        client_msg_id=client_msg_id,
        status=MessageStatus.DELIVERED,
        ciphertext=b"existing_matching_row",
        delivered_at=datetime.now(UTC),
    )

    class _FakeDriverError(Exception):
        def __init__(self, msg: str, *, sqlstate: str, constraint_name: str) -> None:
            super().__init__(msg)
            self.sqlstate = sqlstate
            self.constraint_name = constraint_name

    pg_pk_orig = Exception("duplicate key on pk_messages")
    pg_pk_orig.__cause__ = _FakeDriverError(
        "duplicate key on pk_messages",
        sqlstate="23505",
        constraint_name="pk_messages",
    )
    pg_fk_orig = Exception("foreign key violation")
    pg_fk_orig.__cause__ = _FakeDriverError(
        "foreign key violation",
        sqlstate="23503",
        constraint_name="fk_messages_conversation_id_conversations",
    )

    unrelated_origs = [
        Exception("CHECK constraint failed: ck_message_versions_ctype_values"),
        Exception("FOREIGN KEY constraint failed"),
        Exception("UNIQUE constraint failed: messages.id"),
        pg_pk_orig,
        pg_fk_orig,
    ]

    orig_rollback = AsyncSession.rollback
    orig_execute = AsyncSession.execute

    for bad_orig in unrelated_origs:
        ws_a = _RecordingSocket()
        ws_b = _RecordingSocket()
        registry.add(uid_b, ws_b)  # type: ignore[arg-type]
        rollback_calls = 0
        msg_lookups = 0

        async def bad_commit(self: AsyncSession, _orig=bad_orig):
            raise IntegrityError("INSERT INTO messages ...", params={}, orig=_orig)

        async def tracked_rollback(self: AsyncSession):
            nonlocal rollback_calls
            rollback_calls += 1
            return await orig_rollback(self)

        async def hiding_first_lookup(self: AsyncSession, stmt, *args, **kwargs):
            nonlocal msg_lookups
            if "FROM messages" in str(stmt):
                msg_lookups += 1
                if msg_lookups == 1:
                    class _Empty:
                        def scalar_one_or_none(self):
                            return None

                    return _Empty()
            return await orig_execute(self, stmt, *args, **kwargs)

        try:
            with (
                patch.object(AsyncSession, "execute", new=hiding_first_lookup),
                patch.object(AsyncSession, "commit", new=bad_commit),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
                pytest.raises(IntegrityError),
            ):
                await handle_message_frame(uuid.UUID(uid_a), ws_a, frame)  # type: ignore[arg-type]
        finally:
            registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

        assert rollback_calls == 1
        assert msg_lookups == 1  # Never executed recovery lookup
        assert ws_a.sent_json == []
        assert ws_b.sent_json == []


async def test_duplicate_client_msg_id_isolated_per_sender(db_session: AsyncSession) -> None:
    """Two different senders can reuse the same client_msg_id without leaking or colliding."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_scope")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_scope")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        shared_client_msg_id = str(uuid.uuid4())
        body_a = base64.b64encode(b"alice_payload_shared_id").decode("ascii")
        body_b = base64.b64encode(b"bob_payload_shared_id").decode("ascii")

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            ws_a.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": shared_client_msg_id,
                    "ctype": 1,
                    "body": body_a,
                }
            )
            ack_a = ws_a.receive_json()
            msg_for_b = ws_b.receive_json()
            assert ack_a["type"] == "ACK"
            assert msg_for_b["type"] == "MESSAGE"

            # Mark Alice's message DELIVERED in DB
            async with get_session_factory()() as db:
                alice_msg_id = uuid.UUID(ack_a["message_id"])
                row_a = (
                    await db.execute(select(Message).where(Message.id == alice_msg_id))
                ).scalar_one()
                row_a.status = MessageStatus.DELIVERED
                row_a.delivered_at = datetime.now(UTC)
                await db.commit()

            # Bob sends the EXACT same client_msg_id: must create Bob's own distinct message
            ws_b.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": shared_client_msg_id,
                    "ctype": 1,
                    "body": body_b,
                }
            )
            ack_b = ws_b.receive_json()
            msg_for_a = ws_a.receive_json()
            assert ack_b["type"] == "ACK"
            assert ack_b["client_msg_id"] == shared_client_msg_id
            assert ack_b["message_id"] != ack_a["message_id"]
            assert msg_for_a["type"] == "MESSAGE"
            assert msg_for_a["sender_id"] == uid_b
            assert msg_for_a["body"] == body_b

            # Alice resending her client_msg_id still returns Alice's own message ID with ACK SENT
            ws_a.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": shared_client_msg_id,
                    "ctype": 1,
                    "body": body_a,
                }
            )
            ack_a_dup = ws_a.receive_json()
            assert ack_a_dup["type"] == "ACK"
            assert ack_a_dup["message_id"] == ack_a["message_id"]
            assert ack_a_dup["status"] == "SENT"


async def test_duplicate_insert_postgres_concurrent_race_deterministic(
    db_session: AsyncSession,
) -> None:
    """Two concurrent MESSAGE inserts on PostgreSQL race cleanly via real UniqueViolationError."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")

    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as client:
        uid_a, _, _ = _create_user_and_tokens(client, "alice_pg_dup")
        uid_b, _, _ = _create_user_and_tokens(client, "bob_pg_dup")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    shared_client_msg_id = uuid.uuid4()
    frame = ClientMessageFrame(
        v=1,
        type="MESSAGE",
        conversation_id=str(conv.id),
        client_msg_id=str(shared_client_msg_id),
        ctype=1,
        body=base64.b64encode(b"pg_concurrent_dup_payload").decode("ascii"),
    )

    entered = 0
    barrier_lock = asyncio.Lock()
    release_event = asyncio.Event()
    orig_commit = AsyncSession.commit
    orig_rollback = AsyncSession.rollback
    classified_results: list[bool] = []
    rollback_count = 0

    async def barrier_commit(self: AsyncSession):
        nonlocal entered
        async with barrier_lock:
            entered += 1
            wait_here = entered <= 2
            if entered >= 2:
                release_event.set()
        if wait_here:
            # Synchronize BEFORE orig_commit flushes INSERT so neither session holds locks yet.
            await asyncio.wait_for(release_event.wait(), timeout=10.0)
        return await orig_commit(self)

    async def tracked_rollback(self: AsyncSession):
        nonlocal rollback_count
        rollback_count += 1
        return await orig_rollback(self)

    def tracked_classifier(exc: IntegrityError) -> bool:
        res = _is_message_uniqueness_conflict(exc)
        classified_results.append(res)
        return res

    ws_a1 = _RecordingSocket()
    ws_a2 = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]

    try:
        with (
            patch.object(AsyncSession, "commit", new=barrier_commit),
            patch.object(AsyncSession, "rollback", new=tracked_rollback),
            patch(
                "app.ws.router._is_message_uniqueness_conflict",
                side_effect=tracked_classifier,
            ),
        ):
            await asyncio.gather(
                handle_message_frame(uuid.UUID(uid_a), ws_a1, frame),  # type: ignore[arg-type]
                handle_message_frame(uuid.UUID(uid_a), ws_a2, frame),  # type: ignore[arg-type]
            )
    finally:
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    assert entered == 2
    assert rollback_count == 1
    assert classified_results == [True]
    assert len(ws_a1.sent_json) == 1
    assert len(ws_a2.sent_json) == 1
    ack1, ack2 = ws_a1.sent_json[0], ws_a2.sent_json[0]
    assert ack1["type"] == "ACK" and ack2["type"] == "ACK"
    assert ack1["client_msg_id"] == str(shared_client_msg_id)
    assert ack2["client_msg_id"] == str(shared_client_msg_id)
    assert ack1["message_id"] == ack2["message_id"]
    assert ack1["created_at"] == ack2["created_at"]
    assert ack1["status"] == "SENT" and ack2["status"] == "SENT"
    # Only the winning transaction pushed MESSAGE to recipient
    assert len(ws_b.sent_json) == 1
    assert ws_b.sent_json[0]["message_id"] == ack1["message_id"]

    async with get_session_factory()() as verify_db:
        msgs = list(
            (
                await verify_db.execute(
                    select(Message).where(
                        Message.sender_id == uuid.UUID(uid_a),
                        Message.client_msg_id == shared_client_msg_id,
                    )
                )
            )
            .scalars()
            .all()
        )
        assert len(msgs) == 1
        assert msgs[0].id == uuid.UUID(ack1["message_id"])

        vers = list(
            (
                await verify_db.execute(
                    select(MessageVersion).where(MessageVersion.message_id == msgs[0].id)
                )
            )
            .scalars()
            .all()
        )
        assert len(vers) == 1
        assert vers[0].ciphertext == b"pg_concurrent_dup_payload"
