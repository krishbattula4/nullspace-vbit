"""Automated tests for WebSocket READ receipts, authorization, races, and safety (P5.1)."""
import asyncio
import base64
import logging
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import app.ws.router as router_module
from app.core.config import get_settings
from app.core.db import get_engine, get_session_factory
from app.core.ratelimit import limiter
from app.main import app
from app.models.message import Message, MessageStatus
from app.models.message_version import MessageVersion, VersionAction
from app.ws.envelope import (
    ClientDeliveredFrame,
    ClientEditFrame,
    ClientMessageFrame,
    ClientReadFrame,
)
from app.ws.registry import registry
from app.ws.router import (
    handle_delivered_frame,
    handle_edit_frame,
    handle_message_frame,
    handle_read_frame,
)
from tests.test_ws_router import _create_conversation, _create_user_and_tokens


class _RecordingSocket:
    """Minimal async WebSocket stand-in for direct handler and concurrency tests."""

    def __init__(self) -> None:
        self.sent_json: list[dict] = []

    async def send_json(self, data: dict) -> None:
        self.sent_json.append(data)


class _FailingSocket:
    """Async WebSocket stand-in that always fails on send_json."""

    async def send_json(self, data: dict) -> None:
        raise RuntimeError("socket closed")

    async def close(self) -> None:
        pass


def _naive_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone(UTC).replace(tzinfo=None)
    return dt


def _parse_iso_z_naive(ts: str) -> datetime:
    assert ts.endswith("Z"), f"Expected Z-suffixed UTC timestamp, got {ts!r}"
    return datetime.fromisoformat(ts[:-1] + "+00:00").astimezone(UTC).replace(tzinfo=None)


async def _seed_message(
    db: AsyncSession,
    *,
    conv_id: uuid.UUID,
    sender_id: uuid.UUID,
    status: MessageStatus = MessageStatus.SENT,
    ciphertext: bytes = b"seeded_ciphertext_p51",
    ctype: int = 1,
    created_at: datetime | None = None,
    delivered_at: datetime | None = None,
    read_at: datetime | None = None,
) -> Message:
    ts = created_at or datetime(2026, 12, 30, 10, 0, 0, 123456, tzinfo=UTC)
    msg = Message(
        id=uuid.uuid4(),
        conversation_id=conv_id,
        sender_id=sender_id,
        client_msg_id=uuid.uuid4(),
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


def _send_live_message(
    ws_sender,
    ws_recipient,
    conv_id: str,
    raw_payload: bytes = b"live_ciphertext_p51",
    ctype: int = 1,
) -> tuple[str, str]:
    client_msg_id = str(uuid.uuid4())
    ws_sender.send_json(
        {
            "v": 1,
            "type": "MESSAGE",
            "conversation_id": conv_id,
            "client_msg_id": client_msg_id,
            "ctype": ctype,
            "body": base64.b64encode(raw_payload).decode("ascii"),
        }
    )
    ack = ws_sender.receive_json()
    assert ack["type"] == "ACK"
    delivered_msg = ws_recipient.receive_json()
    assert delivered_msg["type"] == "MESSAGE"
    assert delivered_msg["message_id"] == ack["message_id"]
    return ack["message_id"], client_msg_id


# ============================================================================
# A & B. Successful READ (SENT, QUEUED, DELIVERED), Timestamps, History & Audit
# ============================================================================


async def test_read_sent_message_persists_notifies_and_matches_history_audit(
    client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Recipient marks SENT message READ; DB/history/audit update; sender notified once."""
    caplog.set_level(logging.DEBUG)
    raw_payload = b"secret_read_ciphertext_marker_p51"
    b64_payload = base64.b64encode(raw_payload).decode("ascii")
    before_read = datetime.now(UTC)

    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_rd_s")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_rd_s")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with (
            sync_client.websocket_connect("/ws") as ws_a,
            sync_client.websocket_connect("/ws") as ws_b,
        ):
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            msg_id, client_msg_id = _send_live_message(
                ws_a, ws_b, str(conv.id), raw_payload, ctype=3
            )

            async with get_session_factory()() as before_db:
                before_row = (
                    await before_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
                ).scalar_one()
                assert before_row.status == MessageStatus.SENT
                orig_created_at = before_row.created_at

            ws_b.send_json({"v": 1, "type": "READ", "message_id": msg_id})

            notif = ws_a.receive_json()
            after_read = datetime.now(UTC)
            assert set(notif.keys()) == {"v", "type", "message_id", "read_at"}
            assert notif["v"] == 1
            assert notif["type"] == "READ"
            assert notif["message_id"] == msg_id
            wire_read_at = _parse_iso_z_naive(notif["read_at"])
            assert _naive_utc(before_read) <= wire_read_at <= _naive_utc(after_read)

            # Sender receives NO duplicate READ frame
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

            # Recipient receives NO unintended success frame
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

    async with get_session_factory()() as verify_db:
        msg_row = (
            await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
        ).scalar_one()
        assert msg_row.status == MessageStatus.READ
        assert msg_row.read_at is not None
        assert msg_row.delivered_at is not None
        assert _naive_utc(msg_row.read_at) == wire_read_at
        assert _naive_utc(msg_row.delivered_at) == wire_read_at
        assert msg_row.sender_id == uuid.UUID(uid_a)
        assert msg_row.conversation_id == conv.id
        assert msg_row.client_msg_id == uuid.UUID(client_msg_id)
        assert _naive_utc(msg_row.created_at) == _naive_utc(orig_created_at)
        assert msg_row.current_version == 1

        vers = list(
            (
                await verify_db.execute(
                    select(MessageVersion).where(MessageVersion.message_id == msg_row.id)
                )
            )
            .scalars()
            .all()
        )
        assert len(vers) == 1
        assert vers[0].action == VersionAction.CREATE
        assert vers[0].ctype == 3
        assert vers[0].ciphertext == raw_payload

    # History API returns persisted READ status and matching timestamps
    hist_res = await client.get(
        f"/conversations/{conv.id}/messages",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert hist_res.status_code == 200
    hist_item = hist_res.json()[0]
    assert hist_item["status"] == "READ"
    assert _naive_utc(datetime.fromisoformat(hist_item["read_at"])) == wire_read_at
    assert _naive_utc(datetime.fromisoformat(hist_item["delivered_at"])) == wire_read_at

    # Privacy audit API serializes READ cleanly without plaintext leakage
    audit_res = await client.get("/me/audit", headers={"Authorization": f"Bearer {token_a}"})
    assert audit_res.status_code == 200
    audit_items = [m for m in audit_res.json()["messages"] if m["id"] == msg_id]
    assert len(audit_items) == 1
    assert audit_items[0]["status"] == "READ"
    assert _naive_utc(datetime.fromisoformat(audit_items[0]["read_at"])) == wire_read_at
    assert _naive_utc(datetime.fromisoformat(audit_items[0]["delivered_at"])) == wire_read_at

    assert b64_payload not in caplog.text
    assert raw_payload.decode("ascii") not in caplog.text


async def test_read_queued_message_persists_populates_delivered_at_and_notifies(
    db_session: AsyncSession,
) -> None:
    """Recipient marks QUEUED message READ; delivered_at filled; sender notified."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_q")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_q")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.QUEUED,
    )
    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
        await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert len(ws_a.sent_json) == 1
    notif = ws_a.sent_json[0]
    assert notif["type"] == "READ"
    assert notif["message_id"] == str(msg.id)
    assert ws_b.sent_json == []

    wire_read_at = _parse_iso_z_naive(notif["read_at"])
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert _naive_utc(row.read_at) == wire_read_at
        assert _naive_utc(row.delivered_at) == wire_read_at


@pytest.mark.parametrize(
    ("initial_status", "initial_delivered_at"),
    [
        # Past delivered_at (< now UTC): proves COALESCE preserves earlier timestamp
        (MessageStatus.DELIVERED, datetime.now(UTC) - timedelta(minutes=5)),
        # Inconsistent historical rows with earlier delivered_at already set
        (MessageStatus.SENT, datetime.now(UTC) - timedelta(minutes=10)),
        (MessageStatus.QUEUED, datetime.now(UTC) - timedelta(minutes=15)),
        # Future delivered_at (e.g. clock skew): delivered_at preserved, read_at >= delivered_at
        (MessageStatus.DELIVERED, datetime.now(UTC) + timedelta(minutes=5)),
    ],
)
async def test_read_preserves_existing_delivered_at_and_enforces_ordering(
    db_session: AsyncSession,
    initial_status: MessageStatus,
    initial_delivered_at: datetime,
) -> None:
    """Existing delivered_at is never overwritten and read_at is always >= delivered_at."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_pres")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_pres")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=initial_status,
        delivered_at=initial_delivered_at,
    )
    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
        await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert len(ws_a.sent_json) == 1
    wire_read_at = _parse_iso_z_naive(ws_a.sent_json[0]["read_at"])
    assert ws_b.sent_json == []

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert _naive_utc(row.delivered_at) == _naive_utc(initial_delivered_at)
        assert _naive_utc(row.read_at) == wire_read_at
        assert _naive_utc(row.read_at) >= _naive_utc(row.delivered_at)


# ============================================================================
# C. Idempotency & Inconsistent read_at Rows
# ============================================================================


async def test_read_duplicate_preserves_timestamps_no_extra_write_or_push(
    db_session: AsyncSession,
) -> None:
    """Repeated READ frames are silent no-ops with zero UPDATEs and one sender push."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_dup")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_dup")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.DELIVERED,
        delivered_at=datetime(2026, 12, 30, 9, 5, 0, tzinfo=UTC),
    )
    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
    try:
        await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
        assert len(ws_a.sent_json) == 1
        first_read_at = ws_a.sent_json[0]["read_at"]

        orig_execute = AsyncSession.execute
        update_calls = 0

        async def count_updates(self: AsyncSession, stmt, *args, **kwargs):
            nonlocal update_calls
            if str(stmt).lstrip().upper().startswith("UPDATE"):
                update_calls += 1
            return await orig_execute(self, stmt, *args, **kwargs)

        with patch.object(AsyncSession, "execute", new=count_updates):
            await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert update_calls == 0
    assert len(ws_a.sent_json) == 1
    assert ws_a.sent_json[0]["read_at"] == first_read_at
    assert ws_b.sent_json == []

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert _naive_utc(row.read_at) == _parse_iso_z_naive(first_read_at)
        assert _naive_utc(row.delivered_at) == datetime(2026, 12, 30, 9, 5, 0)
        ver_count = (
            await verify_db.execute(
                select(func.count())
                .select_from(MessageVersion)
                .where(MessageVersion.message_id == msg.id)
            )
        ).scalar_one()
        assert ver_count == 1


@pytest.mark.parametrize(
    ("initial_status", "initial_delivered_at"),
    [
        (MessageStatus.SENT, None),
        (MessageStatus.QUEUED, None),
        (MessageStatus.DELIVERED, datetime(2026, 12, 30, 9, 10, 0, tzinfo=UTC)),
    ],
)
async def test_read_existing_read_at_inconsistent_rows_untouched(
    db_session: AsyncSession,
    initial_status: MessageStatus,
    initial_delivered_at: datetime | None,
) -> None:
    """Rows that already carry read_at are never overwritten or silently repaired."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_inc")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_inc")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    existing_read_at = datetime(2026, 12, 30, 9, 11, 0, tzinfo=UTC)
    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=initial_status,
        delivered_at=initial_delivered_at,
        read_at=existing_read_at,
    )
    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
        await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert ws_a.sent_json == []
    assert ws_b.sent_json == []
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == initial_status
        assert _naive_utc(row.delivered_at) == _naive_utc(initial_delivered_at)
        assert _naive_utc(row.read_at) == _naive_utc(existing_read_at)


# ============================================================================
# D. Authorization (Before Idempotency)
# ============================================================================


@pytest.mark.parametrize("already_read", [False, True])
async def test_read_authorization_sender_forbidden_stranger_and_unknown_equivalent(
    db_session: AsyncSession,
    already_read: bool,
) -> None:
    """Sender gets forbidden; stranger and unknown UUID get identical message_not_found."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_rd_auth")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_auth")
        _, token_c, _ = _create_user_and_tokens(sync_client, "eve_rd_auth")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        existing_ts = datetime(2026, 12, 30, 9, 20, 0, tzinfo=UTC) if already_read else None
        msg = await _seed_message(
            db_session,
            conv_id=conv.id,
            sender_id=uuid.UUID(uid_a),
            status=MessageStatus.READ if already_read else MessageStatus.SENT,
            delivered_at=existing_ts,
            read_at=existing_ts,
        )
        unknown_id = str(uuid.uuid4())

        with (
            sync_client.websocket_connect("/ws") as ws_a,
            sync_client.websocket_connect("/ws") as ws_c,
        ):
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_c.send_json({"type": "AUTH", "token": token_c})
            assert ws_c.receive_json()["type"] == "AUTH_OK"

            # Sender attempt -> forbidden even when already READ
            ws_a.send_json({"v": 1, "type": "READ", "message_id": str(msg.id)})
            sender_err = ws_a.receive_json()
            assert sender_err == {
                "v": 1,
                "type": "ERROR",
                "code": "forbidden",
                "detail": "only the recipient may mark a message read",
                "message_id": str(msg.id),
            }

            # Stranger attempt on existing message
            ws_c.send_json({"v": 1, "type": "READ", "message_id": str(msg.id)})
            stranger_err = ws_c.receive_json()

            # Stranger attempt on unknown message
            ws_c.send_json({"v": 1, "type": "READ", "message_id": unknown_id})
            unknown_err = ws_c.receive_json()

    assert stranger_err == {
        "v": 1,
        "type": "ERROR",
        "code": "message_not_found",
        "message_id": str(msg.id),
    }
    assert unknown_err == {
        "v": 1,
        "type": "ERROR",
        "code": "message_not_found",
        "message_id": unknown_id,
    }
    assert "detail" not in stranger_err
    assert "detail" not in unknown_err

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == (MessageStatus.READ if already_read else MessageStatus.SENT)
        assert _naive_utc(row.read_at) == _naive_utc(existing_ts)


async def test_read_inconsistent_sender_membership_fails_closed(
    db_session: AsyncSession,
) -> None:
    """If message.sender_id is outside conversation participants, fail closed."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_bad")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_bad")
        uid_c, _, _ = _create_user_and_tokens(sync_client, "eve_rd_bad")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_c),
        status=MessageStatus.SENT,
    )
    ws_b = _RecordingSocket()
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
    await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]

    assert ws_b.sent_json == [
        {
            "v": 1,
            "type": "ERROR",
            "code": "message_not_found",
            "message_id": str(msg.id),
        }
    ]
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.SENT
        assert row.read_at is None


# ============================================================================
# E. Malformed Frames, Forged Fields, UUID Correlation & Unauthenticated Socket
# ============================================================================


def test_read_unauthenticated_socket_rejected() -> None:
    """Sending READ before AUTH closes the socket with code 4401."""
    with TestClient(app) as sync_client:
        with sync_client.websocket_connect("/ws") as ws:
            ws.send_json({"v": 1, "type": "READ", "message_id": str(uuid.uuid4())})
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 4401


def test_read_malformed_envelopes_and_correlation_keep_socket_open() -> None:
    """Malformed READ frames reject forged fields/bad UUIDs/versions and keep socket open."""
    valid_id = str(uuid.uuid4())
    upper_id = valid_id.upper()
    with TestClient(app) as sync_client:
        _, token, _ = _create_user_and_tokens(sync_client, "alice_rd_mal")
        with sync_client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            cases = [
                ({"v": 1, "type": "READ", "message_id": "not-a-uuid"}, "invalid_frame", None),
                ({"v": 1, "type": "READ", "message_id": upper_id}, "invalid_frame", None),
                ({"v": 1, "type": "READ"}, "invalid_frame", None),
                ({"type": "READ", "message_id": valid_id}, "missing_version", valid_id),
                ({"v": 2, "type": "READ", "message_id": valid_id}, "unsupported_version", valid_id),
                (
                    {"v": True, "type": "READ", "message_id": valid_id},
                    "unsupported_version",
                    valid_id,
                ),
                (
                    {"v": "1", "type": "READ", "message_id": valid_id},
                    "unsupported_version",
                    valid_id,
                ),
                (
                    {
                        "v": 1,
                        "type": "READ",
                        "message_id": valid_id,
                        "read_at": "2020-01-01T00:00:00Z",
                    },
                    "invalid_frame",
                    valid_id,
                ),
                (
                    {
                        "v": 1,
                        "type": "READ",
                        "message_id": valid_id,
                        "plaintext": "secret_leak_marker",
                    },
                    "invalid_frame",
                    valid_id,
                ),
            ]
            for payload, expected_code, expected_corr in cases:
                ws.send_json(payload)
                err = ws.receive_json()
                assert err["v"] == 1
                assert err["type"] == "ERROR"
                assert err["code"] == expected_code
                assert "secret_leak_marker" not in str(err)
                assert err.get("message_id") == expected_corr

            # Non-JSON text ignored cleanly, socket stays usable
            ws.send_text("{not valid json")
            ws.send_json({"type": "PING"})
            assert ws.receive_json() == {"type": "PONG"}

            # Oversized frame closes with 1009
            oversized = "x" * (get_settings().max_message_bytes + 16)
            ws.send_text(oversized)
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1009


async def test_read_direct_invalid_uuid_rejected_without_echo() -> None:
    """Direct handler call with non-canonical UUID rejects without echoing it."""
    ws = _RecordingSocket()
    bad_frame = SimpleNamespace(v=1, type="READ", message_id="NOT-A-UUID")
    await handle_read_frame(uuid.uuid4(), ws, bad_frame)  # type: ignore[arg-type]
    assert ws.sent_json == [
        {"v": 1, "type": "ERROR", "code": "invalid_frame", "detail": "Invalid UUID"}
    ]


# ============================================================================
# F. Notification Fanout, Offline Sender & Socket Failures
# ============================================================================


async def test_read_multi_tab_sender_only_and_recipient_other_tab_silent(
    db_session: AsyncSession,
) -> None:
    """All active sender sockets receive READ; recipient tabs receive nothing."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_mt")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_mt")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    ws_a1, ws_a2 = _RecordingSocket(), _RecordingSocket()
    ws_b1, ws_b2 = _RecordingSocket(), _RecordingSocket()
    registry.add(uid_a, ws_a1)  # type: ignore[arg-type]
    registry.add(uid_a, ws_a2)  # type: ignore[arg-type]
    registry.add(uid_b, ws_b1)  # type: ignore[arg-type]
    registry.add(uid_b, ws_b2)  # type: ignore[arg-type]
    try:
        frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
        await handle_read_frame(uuid.UUID(uid_b), ws_b1, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a1)  # type: ignore[arg-type]
        registry.remove(uid_a, ws_a2)  # type: ignore[arg-type]
        registry.remove(uid_b, ws_b1)  # type: ignore[arg-type]
        registry.remove(uid_b, ws_b2)  # type: ignore[arg-type]

    assert len(ws_a1.sent_json) == 1
    assert ws_a1.sent_json == ws_a2.sent_json
    assert ws_b1.sent_json == []
    assert ws_b2.sent_json == []


async def test_read_offline_sender_persists_for_history_recovery(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Offline sender does not prevent READ persistence; history recovers READ state."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_rd_off")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_off")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    ws_b = _RecordingSocket()
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
    await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    assert ws_b.sent_json == []

    hist_res = await client.get(
        f"/conversations/{conv.id}/messages",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert hist_res.status_code == 200
    item = hist_res.json()[0]
    assert item["id"] == str(msg.id)
    assert item["status"] == "READ"
    assert item["read_at"] is not None
    assert item["delivered_at"] is not None


async def test_read_failed_sender_socket_preserves_commit_and_notifies_healthy_socket(
    db_session: AsyncSession,
) -> None:
    """A failing sender socket is removed; healthy socket gets READ; commit stays."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_fs")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_fs")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    ws_bad = _FailingSocket()
    ws_ok = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_bad)  # type: ignore[arg-type]
    registry.add(uid_a, ws_ok)  # type: ignore[arg-type]
    try:
        frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
        await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
        assert ws_bad not in registry.get(uid_a)
    finally:
        registry.remove(uid_a, ws_bad)  # type: ignore[arg-type]
        registry.remove(uid_a, ws_ok)  # type: ignore[arg-type]

    assert len(ws_ok.sent_json) == 1
    assert ws_ok.sent_json[0]["type"] == "READ"
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ


async def test_read_total_notification_failure_preserves_commit(
    db_session: AsyncSession,
) -> None:
    """Exception during notification does not undo persisted READ state."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_tnf")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_tnf")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    ws_b = _RecordingSocket()
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))

    async def boom(*args, **kwargs):
        raise RuntimeError("push broker down")

    with patch.object(registry, "send_to_user", side_effect=boom):
        with pytest.raises(RuntimeError, match="push broker down"):
            await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert row.read_at is not None


# ============================================================================
# G. Commit-Before-Push, Session Closure & Cancellation Stages
# ============================================================================


async def test_read_commit_before_push_and_session_closed_before_io(
    db_session: AsyncSession,
) -> None:
    """DB state is committed and handler session is closed before registry.send_to_user runs."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_cbp")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_cbp")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    events: list[str] = []
    orig_commit = AsyncSession.commit
    orig_close = AsyncSession.close

    async def tracked_commit(self: AsyncSession):
        res = await orig_commit(self)
        events.append("commit")
        return res

    async def tracked_close(self: AsyncSession):
        res = await orig_close(self)
        events.append("close")
        return res

    async def tracked_send(user_id, payload):
        events.append("send")
        async with get_session_factory()() as check_db:
            row = (await check_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
            assert row.status == MessageStatus.READ
            assert _naive_utc(row.read_at) == _parse_iso_z_naive(payload["read_at"])
        return 1

    ws_b = _RecordingSocket()
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
    with (
        patch.object(AsyncSession, "commit", new=tracked_commit),
        patch.object(AsyncSession, "close", new=tracked_close),
        patch.object(registry, "send_to_user", side_effect=tracked_send),
    ):
        await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]

    assert events.index("commit") < events.index("close") < events.index("send")


@pytest.mark.parametrize(
    "stage",
    ["before_update", "during_update", "commit_exc", "commit_cancel", "commit_rb_fail"],
)
async def test_read_db_failure_and_cancellation_stages_rollback_without_push(
    db_session: AsyncSession,
    stage: str,
) -> None:
    """Failures and cancellations roll back cleanly, suppress rb errors on cancel, never push."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, f"alice_rf_{stage[:6]}")
        uid_b, _, _ = _create_user_and_tokens(sync_client, f"bob_rf_{stage[:6]}")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
    orig_execute = AsyncSession.execute
    orig_rollback = AsyncSession.rollback
    rollback_calls = 0

    async def stage_execute(self: AsyncSession, stmt, *args, **kwargs):
        sql = str(stmt).lstrip().upper()
        if stage == "before_update" and "FOR UPDATE" in sql:
            raise asyncio.CancelledError()
        if stage == "during_update" and sql.startswith("UPDATE"):
            await orig_execute(self, stmt, *args, **kwargs)
            raise asyncio.CancelledError()
        return await orig_execute(self, stmt, *args, **kwargs)

    async def fail_commit(self: AsyncSession):
        if stage == "commit_exc":
            raise RuntimeError("commit failed")
        raise asyncio.CancelledError()

    async def tracked_rollback(self: AsyncSession):
        nonlocal rollback_calls
        rollback_calls += 1
        if stage == "commit_rb_fail":
            await orig_rollback(self)
            raise RuntimeError("rollback transport failed")
        return await orig_rollback(self)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        if stage == "commit_exc":
            with (
                patch.object(AsyncSession, "commit", new=fail_commit),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
            ):
                with pytest.raises(RuntimeError, match="commit failed"):
                    await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
        elif stage in ("commit_cancel", "commit_rb_fail"):
            with (
                patch.object(AsyncSession, "commit", new=fail_commit),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
            ):
                with pytest.raises(asyncio.CancelledError):
                    await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
        else:
            with (
                patch.object(AsyncSession, "execute", new=stage_execute),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
            ):
                with pytest.raises(asyncio.CancelledError):
                    await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert rollback_calls >= 1
    assert ws_a.sent_json == []
    assert ws_b.sent_json == []
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.SENT
        assert row.read_at is None
        assert row.delivered_at is None


# ============================================================================
# H & I. unread_count, Unrelated Messages & Conversations
# ============================================================================


async def test_read_unread_count_decreases_once_and_isolated_per_conversation(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Reading one incoming message decreases unread_count by 1; repeats and others unchanged."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_rd_uc")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_rd_uc")
        uid_c, token_c, _ = _create_user_and_tokens(sync_client, "carol_rd_uc")
        conv_ab = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        conv_cb = await _create_conversation(db_session, uuid.UUID(uid_c), uuid.UUID(uid_b))

    m1 = await _seed_message(db_session, conv_id=conv_ab.id, sender_id=uuid.UUID(uid_a))
    m2 = await _seed_message(db_session, conv_id=conv_ab.id, sender_id=uuid.UUID(uid_a))
    m_b = await _seed_message(db_session, conv_id=conv_ab.id, sender_id=uuid.UUID(uid_b))
    m_c = await _seed_message(db_session, conv_id=conv_cb.id, sender_id=uuid.UUID(uid_c))

    async def _unread_map(token: str) -> dict[str, int]:
        res = await client.get("/conversations", headers={"Authorization": f"Bearer {token}"})
        assert res.status_code == 200
        return {c["id"]: c["unread_count"] for c in res.json()}

    assert (await _unread_map(token_b))[str(conv_ab.id)] == 2
    assert (await _unread_map(token_b))[str(conv_cb.id)] == 1
    assert (await _unread_map(token_a))[str(conv_ab.id)] == 1
    assert (await _unread_map(token_c))[str(conv_cb.id)] == 0

    ws_b = _RecordingSocket()
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m1.id)),
    )
    assert (await _unread_map(token_b))[str(conv_ab.id)] == 1
    assert (await _unread_map(token_b))[str(conv_cb.id)] == 1
    assert (await _unread_map(token_a))[str(conv_ab.id)] == 1

    # Duplicate READ does not decrease further
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m1.id)),
    )
    assert (await _unread_map(token_b))[str(conv_ab.id)] == 1

    # Unrelated messages remain untouched
    async with get_session_factory()() as verify_db:
        for other_id in (m2.id, m_b.id, m_c.id):
            row = (
                await verify_db.execute(select(Message).where(Message.id == other_id))
            ).scalar_one()
            assert row.status == MessageStatus.SENT
            assert row.read_at is None
            assert row.delivered_at is None


# ============================================================================
# J. Shared ws_receipt Rate Limit (READ + DELIVERED, Independent of ws_message)
# ============================================================================


async def test_read_and_delivered_share_ws_receipt_bucket_independent_of_ws_message(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """DELIVERED and READ share ws_receipt across sockets without starving ws_message."""
    settings = get_settings()
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_ws_message_count", 1)
    monkeypatch.setattr(router_module, "DELIVERED_RATE_LIMIT_COUNT", 3)
    limiter.clear()

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_rl")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_rl")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msgs = [
        await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
        for _ in range(4)
    ]
    ws_b1, ws_b2 = _RecordingSocket(), _RecordingSocket()
    # 1 DELIVERED + 2 READ across two sockets exhaust shared quota of 3
    await handle_delivered_frame(
        uuid.UUID(uid_b),
        ws_b1,  # type: ignore[arg-type]
        ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msgs[0].id)),
    )
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b1,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(msgs[1].id)),
    )
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b2,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(msgs[2].id)),
    )
    # 4th receipt rejected with rate_limited + canonical message_id; no mutation
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b2,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(msgs[3].id)),
    )
    assert ws_b2.sent_json == [
        {
            "v": 1,
            "type": "ERROR",
            "code": "rate_limited",
            "message_id": str(msgs[3].id),
        }
    ]
    async with get_session_factory()() as verify_db:
        fourth = (
            await verify_db.execute(select(Message).where(Message.id == msgs[3].id))
        ).scalar_one()
        assert fourth.status == MessageStatus.SENT
        assert fourth.read_at is None

    # Bob can still send a MESSAGE (ws_message bucket is independent)
    await handle_message_frame(
        uuid.UUID(uid_b),
        ws_b1,  # type: ignore[arg-type]
        ClientMessageFrame(
            v=1,
            type="MESSAGE",
            conversation_id=str(conv.id),
            client_msg_id=str(uuid.uuid4()),
            ctype=1,
            body=base64.b64encode(b"bob_msg_after_receipts").decode("ascii"),
        ),
    )
    assert any(f.get("type") == "ACK" for f in ws_b1.sent_json)


async def test_read_default_ws_receipt_boundary_300_301_and_recovery(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default ws_receipt allows 300 combined receipts, rejects 301, recovers after 10s."""
    assert router_module.DELIVERED_RATE_LIMIT_COUNT == 300
    assert router_module.DELIVERED_RATE_LIMIT_WINDOW == 10

    now_clock = [1000.0]
    settings = get_settings()
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(limiter, "clock", lambda: now_clock[0])
    limiter.clear()

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_300")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_300")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.READ,
        delivered_at=datetime(2026, 12, 30, 9, 0, 0, tzinfo=UTC),
        read_at=datetime(2026, 12, 30, 9, 0, 1, tzinfo=UTC),
    )
    ws_b = _RecordingSocket()
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
    for _ in range(300):
        await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    assert ws_b.sent_json == []

    # 301st rejected
    await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    assert len(ws_b.sent_json) == 1
    assert ws_b.sent_json[0]["code"] == "rate_limited"
    assert ws_b.sent_json[0]["message_id"] == str(msg.id)

    # After 10s window expires, receipt succeeds again (no error)
    now_clock[0] += 10.01
    ws_b.sent_json.clear()
    await handle_read_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    assert ws_b.sent_json == []


# ============================================================================
# K. Early READ Before ACK, Duplicate MESSAGE ACK & Non-Regression
# ============================================================================


async def test_read_early_before_ack_and_duplicate_ack_normalizes_to_sent(
    db_session: AsyncSession,
) -> None:
    """READ before sender ACK keeps READ persisted; ACK and duplicate ACK return SENT."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_early")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_early")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    ws_a, ws_b = _RecordingSocket(), _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]
    orig_send = registry.send_to_user
    triggered = False

    async def send_triggering_read(user_id, payload):
        nonlocal triggered
        if not triggered and payload.get("type") == "MESSAGE":
            triggered = True
            await handle_read_frame(
                uuid.UUID(uid_b),
                ws_b,  # type: ignore[arg-type]
                ClientReadFrame(v=1, type="READ", message_id=payload["message_id"]),
            )
            return 0  # forces fallback SENT -> QUEUED path attempt
        return await orig_send(user_id, payload)

    client_msg_id = str(uuid.uuid4())
    msg_frame = ClientMessageFrame(
        v=1,
        type="MESSAGE",
        conversation_id=str(conv.id),
        client_msg_id=client_msg_id,
        ctype=1,
        body=base64.b64encode(b"early_read_cipher").decode("ascii"),
    )
    try:
        with patch.object(registry, "send_to_user", side_effect=send_triggering_read):
            await handle_message_frame(uuid.UUID(uid_a), ws_a, msg_frame)  # type: ignore[arg-type]

        assert [f["type"] for f in ws_a.sent_json] == ["READ", "ACK"]
        assert ws_a.sent_json[1]["status"] == "SENT"
        msg_id = ws_a.sent_json[1]["message_id"]

        # Duplicate MESSAGE ACK lookup path normalizes READ -> SENT without regression
        ws_a.sent_json.clear()
        await handle_message_frame(uuid.UUID(uid_a), ws_a, msg_frame)  # type: ignore[arg-type]
        assert len(ws_a.sent_json) == 1
        assert ws_a.sent_json[0]["type"] == "ACK"
        assert ws_a.sent_json[0]["status"] == "SENT"

        # Late DELIVERED receipt cannot downgrade READ
        ws_a.sent_json.clear()
        await handle_delivered_frame(
            uuid.UUID(uid_b),
            ws_b,  # type: ignore[arg-type]
            ClientDeliveredFrame(v=1, type="DELIVERED", message_id=msg_id),
        )
        assert ws_a.sent_json == []
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    async with get_session_factory()() as verify_db:
        row = (
            await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
        ).scalar_one()
        assert row.status == MessageStatus.READ
        assert row.read_at is not None
        assert row.delivered_at is not None


# ============================================================================
# L. Deterministic PostgreSQL Concurrency Tests
# ============================================================================


async def test_read_postgres_concurrent_reads_single_transition(
    db_session: AsyncSession,
) -> None:
    """Two concurrent READ receipts on PostgreSQL produce 1 transition and 1 push."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_r1")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_r1")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.QUEUED,
    )

    entered = 0
    barrier_lock = asyncio.Lock()
    release_event = asyncio.Event()
    orig_execute = AsyncSession.execute

    async def barrier_execute(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal entered
        if "FOR UPDATE" in str(stmt).upper():
            async with barrier_lock:
                entered += 1
                wait_here = entered <= 2
                if entered >= 2:
                    release_event.set()
            if wait_here:
                await asyncio.wait_for(release_event.wait(), timeout=10.0)
        return await orig_execute(self, stmt, *args, **kwargs)

    ws_a, ws_b1, ws_b2 = _RecordingSocket(), _RecordingSocket(), _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    frame = ClientReadFrame(v=1, type="READ", message_id=str(msg.id))
    try:
        with patch.object(AsyncSession, "execute", new=barrier_execute):
            await asyncio.gather(
                handle_read_frame(uuid.UUID(uid_b), ws_b1, frame),  # type: ignore[arg-type]
                handle_read_frame(uuid.UUID(uid_b), ws_b2, frame),  # type: ignore[arg-type]
            )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert len(ws_a.sent_json) == 1
    assert ws_a.sent_json[0]["type"] == "READ"
    wire_read_at = _parse_iso_z_naive(ws_a.sent_json[0]["read_at"])
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert _naive_utc(row.read_at) == wire_read_at
        assert _naive_utc(row.delivered_at) == wire_read_at


async def test_read_postgres_delivered_commits_between_precheck_and_lock_ordering(
    db_session: AsyncSession,
) -> None:
    """DELIVERED committing with a future timestamp before READ's lock preserves ordering."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_r2")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_r2")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )
    later_delivered_at = datetime.now(UTC) + timedelta(seconds=30)
    injected = False
    orig_execute = AsyncSession.execute

    async def inject_delivered_before_lock(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal injected
        if not injected and "FOR UPDATE" in str(stmt).upper():
            injected = True
            async with get_session_factory()() as dlv_db:
                await dlv_db.execute(
                    update(Message)
                    .where(Message.id == msg.id)
                    .values(status=MessageStatus.DELIVERED, delivered_at=later_delivered_at)
                )
                await dlv_db.commit()
        return await orig_execute(self, stmt, *args, **kwargs)

    ws_a, ws_b = _RecordingSocket(), _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        with patch.object(AsyncSession, "execute", new=inject_delivered_before_lock):
            await handle_read_frame(
                uuid.UUID(uid_b),
                ws_b,  # type: ignore[arg-type]
                ClientReadFrame(v=1, type="READ", message_id=str(msg.id)),
            )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert injected is True
    assert len(ws_a.sent_json) == 1
    wire_read_at = _parse_iso_z_naive(ws_a.sent_json[0]["read_at"])
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert _naive_utc(row.delivered_at) == _naive_utc(later_delivered_at)
        assert _naive_utc(row.read_at) == wire_read_at
        assert _naive_utc(row.read_at) >= _naive_utc(row.delivered_at)


async def test_read_postgres_read_wins_before_delivered_no_downgrade(
    db_session: AsyncSession,
) -> None:
    """When READ commits before DELIVERED's UPDATE executes, DELIVERED is a silent no-op."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_r3")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_r3")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )
    injected = False
    orig_execute = AsyncSession.execute
    ws_a, ws_b = _RecordingSocket(), _RecordingSocket()

    async def inject_read_before_dlv_update(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal injected
        if not injected and str(stmt).lstrip().upper().startswith("UPDATE"):
            injected = True
            await handle_read_frame(
                uuid.UUID(uid_b),
                ws_b,  # type: ignore[arg-type]
                ClientReadFrame(v=1, type="READ", message_id=str(msg.id)),
            )
        return await orig_execute(self, stmt, *args, **kwargs)

    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        with patch.object(AsyncSession, "execute", new=inject_read_before_dlv_update):
            await handle_delivered_frame(
                uuid.UUID(uid_b),
                ws_b,  # type: ignore[arg-type]
                ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id)),
            )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert injected is True
    assert [f["type"] for f in ws_a.sent_json] == ["READ"]
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert row.read_at is not None


async def test_read_postgres_concurrent_with_message_fallback_and_promote(
    db_session: AsyncSession,
) -> None:
    """Real PostgreSQL races: READ prevents both SENT->QUEUED fallback and QUEUED->SENT promote."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_r4")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_r4")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    for scenario in ("fallback", "promote"):
        ws_a, ws_b = _RecordingSocket(), _RecordingSocket()
        registry.add(uid_a, ws_a)  # type: ignore[arg-type]
        if scenario == "fallback":
            registry.add(uid_b, ws_b)  # type: ignore[arg-type]
        orig_send = registry.send_to_user
        triggered = False

        async def send_race(user_id, payload, _orig=orig_send, _sc=scenario, _ws_b=ws_b):
            nonlocal triggered
            if not triggered and payload.get("type") == "MESSAGE":
                triggered = True
                await handle_read_frame(
                    uuid.UUID(uid_b),
                    _ws_b,  # type: ignore[arg-type]
                    ClientReadFrame(v=1, type="READ", message_id=payload["message_id"]),
                )
                return 0 if _sc == "fallback" else 1
            return await _orig(user_id, payload)

        msg_frame = ClientMessageFrame(
            v=1,
            type="MESSAGE",
            conversation_id=str(conv.id),
            client_msg_id=str(uuid.uuid4()),
            ctype=1,
            body=base64.b64encode(f"pg_{scenario}_cipher".encode()).decode("ascii"),
        )
        orig_execute = AsyncSession.execute
        conditional_update_calls = 0

        async def track_conditional_update(
            self: AsyncSession, stmt, *args, _orig=orig_execute, **kwargs
        ):
            nonlocal conditional_update_calls
            sql = str(stmt).lstrip().upper()
            if (
                sql.startswith("UPDATE MESSAGES SET STATUS=")
                and "DELIVERED_AT IS NULL" in sql
                and "READ_AT IS NULL" in sql
            ):
                conditional_update_calls += 1
            return await _orig(self, stmt, *args, **kwargs)

        try:
            with (
                patch.object(registry, "send_to_user", side_effect=send_race),
                patch.object(AsyncSession, "execute", new=track_conditional_update),
            ):
                await handle_message_frame(uuid.UUID(uid_a), ws_a, msg_frame)  # type: ignore[arg-type]
        finally:
            registry.remove(uid_a, ws_a)  # type: ignore[arg-type]
            registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

        assert triggered is True
        assert conditional_update_calls == 1
        assert [f["type"] for f in ws_a.sent_json] == ["READ", "ACK"]
        assert ws_a.sent_json[1]["status"] == "SENT"
        msg_uuid = uuid.UUID(ws_a.sent_json[1]["message_id"])
        async with get_session_factory()() as verify_db:
            row = (
                await verify_db.execute(select(Message).where(Message.id == msg_uuid))
            ).scalar_one()
            assert row.status == MessageStatus.READ
            assert row.read_at is not None


async def test_read_postgres_concurrent_with_edit(
    db_session: AsyncSession,
) -> None:
    """Concurrent READ and EDIT on PostgreSQL preserve READ state and EDIT version."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_r5")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_r5")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.DELIVERED,
        delivered_at=datetime(2026, 12, 30, 9, 0, 0, tzinfo=UTC),
        ciphertext=b"edit_race_v1",
    )
    edited_bytes = b"edit_race_v2"
    ws_a, ws_b = _RecordingSocket(), _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]
    entered = 0
    barrier_lock = asyncio.Lock()
    release_event = asyncio.Event()
    orig_execute = AsyncSession.execute

    async def barrier_read_edit(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal entered
        sql = str(stmt).upper()
        if "FOR UPDATE" in sql or "LEFT OUTER JOIN MESSAGE_VERSIONS" in sql:
            async with barrier_lock:
                entered += 1
                wait_here = entered <= 2
                if entered >= 2:
                    release_event.set()
            if wait_here:
                await asyncio.wait_for(release_event.wait(), timeout=10.0)
        return await orig_execute(self, stmt, *args, **kwargs)

    try:
        with patch.object(AsyncSession, "execute", new=barrier_read_edit):
            await asyncio.gather(
                handle_read_frame(
                    uuid.UUID(uid_b),
                    ws_b,  # type: ignore[arg-type]
                    ClientReadFrame(v=1, type="READ", message_id=str(msg.id)),
                ),
                handle_edit_frame(
                    uuid.UUID(uid_a),
                    ws_a,  # type: ignore[arg-type]
                    ClientEditFrame(
                        v=1,
                        type="EDIT",
                        message_id=str(msg.id),
                        ctype=1,
                        body=base64.b64encode(edited_bytes).decode("ascii"),
                    ),
                ),
            )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    assert entered >= 2

    assert [f["type"] for f in ws_a.sent_json] == ["READ"]
    assert [f["type"] for f in ws_b.sent_json] == ["EDIT"]
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert row.read_at is not None
        assert _naive_utc(row.delivered_at) == datetime(2026, 12, 30, 9, 0, 0)
        assert row.current_version == 2
        vers = list(
            (
                await verify_db.execute(
                    select(MessageVersion)
                    .where(MessageVersion.message_id == msg.id)
                    .order_by(MessageVersion.version_no.asc())
                )
            )
            .scalars()
            .all()
        )
        assert [v.version_no for v in vers] == [1, 2]
        assert vers[0].ciphertext == b"edit_race_v1"
        assert vers[1].ciphertext == edited_bytes


# ============================================================================
# Phase 3 Adversarial Review Regression Tests
# ============================================================================


def test_read_validation_errors_no_reflection_and_bounded_size(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Validation errors never reflect values, unknown field names, types, or unbounded output."""
    caplog.set_level(logging.DEBUG)
    valid_id = str(uuid.uuid4())
    from app.ws.envelope import EnvelopeError, parse_client_frame

    marker_cases = [
        (
            {
                "v": 1,
                "type": "READ",
                "message_id": valid_id,
                "SECRET_FIELD_NAME_MARKER": "SECRET_VAL_MARKER",
            },
            "invalid_frame",
            "SECRET_FIELD_NAME_MARKER",
        ),
        (
            {
                "v": 1,
                "type": "READ",
                "message_id": valid_id,
                "nested_obj": {"inner_key": "NESTED_SECRET_MARKER"},
            },
            "invalid_frame",
            "NESTED_SECRET_MARKER",
        ),
        (
            {"v": 1, "type": "UNKNOWN_TYPE_MARKER", "message_id": valid_id},
            "unknown_type",
            "UNKNOWN_TYPE_MARKER",
        ),
        (
            {"v": 1, "type": "READ", "message_id": valid_id, "K" * 500: "BIG_KEY_VAL"},
            "invalid_frame",
            "KKKKKKKK",
        ),
        (
            {
                "v": 1,
                "type": "READ",
                "message_id": valid_id,
                **{f"EXTRA_MARKER_{i}": i for i in range(40)},
            },
            "invalid_frame",
            "EXTRA_MARKER_",
        ),
        ('{"v": 1, "type": "READ", SECRET_JSON_MARKER}', "invalid_json", "SECRET_JSON_MARKER"),
        (["LIST_SECRET_MARKER"], "not_an_object", "LIST_SECRET_MARKER"),
    ]
    for payload, expected_code, forbidden_marker in marker_cases:
        with pytest.raises(EnvelopeError) as exc_info:
            parse_client_frame(payload)
        assert exc_info.value.code == expected_code
        detail = exc_info.value.detail or ""
        assert forbidden_marker not in detail
        assert "SECRET_VAL_MARKER" not in detail
        assert len(detail) <= 200

    # End-to-end WebSocket check: attacker key name + value stay out of response and logs
    with TestClient(app) as sync_client:
        _, token, _ = _create_user_and_tokens(sync_client, "alice_rd_adv_err")
        with sync_client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"
            ws.send_json(
                {
                    "v": 1,
                    "type": "READ",
                    "message_id": valid_id,
                    "SECRET_WS_KEY": "SECRET_WS_VAL",
                    "read_at": "2020-01-01T00:00:00Z",
                }
            )
            err = ws.receive_json()
            assert err["code"] == "invalid_frame"
            assert err["message_id"] == valid_id
            assert "SECRET_WS_KEY" not in str(err)
            assert "SECRET_WS_VAL" not in str(err)
            assert len(err.get("detail", "")) <= 200
    assert "SECRET_WS_KEY" not in caplog.text
    assert "SECRET_WS_VAL" not in caplog.text


async def test_read_ws_receipt_quota_isolated_per_user_and_counts_dup_unauth(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Users do not share ws_receipt; dup/unauth valid frames count; malformed frames do not."""
    settings = get_settings()
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(router_module, "DELIVERED_RATE_LIMIT_COUNT", 2)
    limiter.clear()

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rd_iso")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rd_iso")
        uid_c, _, _ = _create_user_and_tokens(sync_client, "carol_rd_iso")
        conv_ab = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        conv_ac = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_c))

    m_ab = await _seed_message(db_session, conv_id=conv_ab.id, sender_id=uuid.UUID(uid_a))
    m_ac = await _seed_message(db_session, conv_id=conv_ac.id, sender_id=uuid.UUID(uid_a))
    ws_b, ws_c = _RecordingSocket(), _RecordingSocket()

    # Malformed UUID fails before rate limiter and does not consume Bob's quota
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b,  # type: ignore[arg-type]
        SimpleNamespace(v=1, type="READ", message_id="BAD"),  # type: ignore[arg-type]
    )
    # Valid READ #1 (succeeds) + valid duplicate READ #2 (consumes quota) exhaust Bob's quota
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m_ab.id)),
    )
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m_ab.id)),
    )
    # 3rd valid READ from Bob is rejected
    await handle_read_frame(
        uuid.UUID(uid_b),
        ws_b,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m_ab.id)),
    )
    assert ws_b.sent_json[-1]["code"] == "rate_limited"

    # Carol's quota is completely independent of Bob's
    await handle_read_frame(
        uuid.UUID(uid_c),
        ws_c,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m_ac.id)),
    )
    assert ws_c.sent_json == []
    async with get_session_factory()() as verify_db:
        row_ac = (
            await verify_db.execute(select(Message).where(Message.id == m_ac.id))
        ).scalar_one()
        assert row_ac.status == MessageStatus.READ

    # Valid unauthorized READ by sender also consumes Alice's own quota
    ws_a = _RecordingSocket()
    await handle_read_frame(
        uuid.UUID(uid_a),
        ws_a,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m_ab.id)),
    )
    await handle_read_frame(
        uuid.UUID(uid_a),
        ws_a,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m_ab.id)),
    )
    await handle_read_frame(
        uuid.UUID(uid_a),
        ws_a,  # type: ignore[arg-type]
        ClientReadFrame(v=1, type="READ", message_id=str(m_ab.id)),
    )
    assert [f["code"] for f in ws_a.sent_json] == ["forbidden", "forbidden", "rate_limited"]


async def test_read_cancel_after_commit_before_notify_keeps_read_for_history_recovery(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Cancellation after commit prevents push, keeps READ durable, and history recovers it."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_rd_cac")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_rd_cac")
        _, token_c, _ = _create_user_and_tokens(sync_client, "eve_rd_cac")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    ws_a, ws_b = _RecordingSocket(), _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]

    async def cancel_send(*args, **kwargs):
        raise asyncio.CancelledError()

    try:
        with patch.object(registry, "send_to_user", side_effect=cancel_send):
            with pytest.raises(asyncio.CancelledError):
                await handle_read_frame(
                    uuid.UUID(uid_b),
                    ws_b,  # type: ignore[arg-type]
                    ClientReadFrame(v=1, type="READ", message_id=str(msg.id)),
                )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert ws_a.sent_json == []
    # Both participants recover READ via authenticated history; unrelated user gets 404
    for tok in (token_a, token_b):
        res = await client.get(
            f"/conversations/{conv.id}/messages",
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert res.status_code == 200
        assert res.json()[0]["status"] == "READ"
        assert res.json()[0]["read_at"] is not None
        assert res.json()[0]["delivered_at"] is not None
    stranger_res = await client.get(
        f"/conversations/{conv.id}/messages",
        headers={"Authorization": f"Bearer {token_c}"},
    )
    assert stranger_res.status_code == 404


@pytest.mark.parametrize("stage", ["before_update", "during_update"])
async def test_read_non_cancel_error_closes_session_and_rolls_back(
    db_session: AsyncSession,
    stage: str,
) -> None:
    """Non-cancellation DB exceptions before/during UPDATE roll back, close session, no push."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, f"alice_ne_{stage[:4]}")
        uid_b, _, _ = _create_user_and_tokens(sync_client, f"bob_ne_{stage[:4]}")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
    orig_execute = AsyncSession.execute
    orig_close = AsyncSession.close
    orig_rollback = AsyncSession.rollback
    closed = 0
    rolled_back = 0

    async def fail_execute(self: AsyncSession, stmt, *args, **kwargs):
        sql = str(stmt).lstrip().upper()
        if stage == "before_update" and "FOR UPDATE" in sql:
            raise RuntimeError("lock query boom")
        if stage == "during_update" and sql.startswith("UPDATE"):
            await orig_execute(self, stmt, *args, **kwargs)
            raise RuntimeError("update boom")
        return await orig_execute(self, stmt, *args, **kwargs)

    async def track_close(self: AsyncSession):
        nonlocal closed
        closed += 1
        return await orig_close(self)

    async def track_rollback(self: AsyncSession):
        nonlocal rolled_back
        rolled_back += 1
        return await orig_rollback(self)

    ws_a, ws_b = _RecordingSocket(), _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        with (
            patch.object(AsyncSession, "execute", new=fail_execute),
            patch.object(AsyncSession, "close", new=track_close),
            patch.object(AsyncSession, "rollback", new=track_rollback),
        ):
            with pytest.raises(RuntimeError, match="boom"):
                await handle_read_frame(
                    uuid.UUID(uid_b),
                    ws_b,  # type: ignore[arg-type]
                    ClientReadFrame(v=1, type="READ", message_id=str(msg.id)),
                )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert closed >= 1
    assert rolled_back >= 1
    assert ws_a.sent_json == []
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.SENT
        assert row.read_at is None


async def test_read_postgres_real_delivered_races_before_read_lock(
    db_session: AsyncSession,
) -> None:
    """A real concurrent handle_delivered_frame committing before READ's lock preserves ordering."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_r6")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_r6")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )
    injected = False
    orig_execute = AsyncSession.execute
    ws_a, ws_b = _RecordingSocket(), _RecordingSocket()

    async def inject_real_delivered(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal injected
        if not injected and "FOR UPDATE" in str(stmt).upper():
            injected = True
            await handle_delivered_frame(
                uuid.UUID(uid_b),
                ws_b,  # type: ignore[arg-type]
                ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id)),
            )
        return await orig_execute(self, stmt, *args, **kwargs)

    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        with patch.object(AsyncSession, "execute", new=inject_real_delivered):
            await handle_read_frame(
                uuid.UUID(uid_b),
                ws_b,  # type: ignore[arg-type]
                ClientReadFrame(v=1, type="READ", message_id=str(msg.id)),
            )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert injected is True
    assert {f["type"] for f in ws_a.sent_json} == {"DELIVERED", "READ"}
    dlv_ts = _parse_iso_z_naive(
        next(f["delivered_at"] for f in ws_a.sent_json if f["type"] == "DELIVERED")
    )
    read_ts = _parse_iso_z_naive(
        next(f["read_at"] for f in ws_a.sent_json if f["type"] == "READ")
    )
    assert read_ts >= dlv_ts
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.READ
        assert _naive_utc(row.delivered_at) == dlv_ts
        assert _naive_utc(row.read_at) == read_ts
