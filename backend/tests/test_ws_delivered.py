"""Automated tests for WebSocket DELIVERED acknowledgements, races, and safety (P2.7)."""
import asyncio
import base64
import logging
import uuid
from datetime import UTC, datetime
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
from app.ws.envelope import ClientDeliveredFrame, ClientMessageFrame
from app.ws.registry import registry
from app.ws.router import handle_delivered_frame, handle_message_frame
from tests.test_ws_router import _create_conversation, _create_user_and_tokens


class _RecordingSocket:
    """Minimal async WebSocket stand-in for direct handler and concurrency tests."""

    def __init__(self) -> None:
        self.sent_json: list[dict] = []

    async def send_json(self, data: dict) -> None:
        self.sent_json.append(data)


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
    ciphertext: bytes = b"seeded_ciphertext_p27",
    ctype: int = 1,
    created_at: datetime | None = None,
    delivered_at: datetime | None = None,
    read_at: datetime | None = None,
) -> Message:
    ts = created_at or datetime(2026, 12, 20, 10, 0, 0, 123456, tzinfo=UTC)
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
    raw_payload: bytes = b"live_ciphertext_p27",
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
# Successful Delivery (SENT & QUEUED), Metadata Preservation, History & Audit
# ============================================================================


async def test_delivered_sent_message_persists_notifies_and_matches_history_audit(
    client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Recipient acknowledges SENT message; DB/history/audit update; sender notified once."""
    caplog.set_level(logging.DEBUG)
    raw_payload = b"secret_sent_ciphertext_marker_xyz"
    b64_payload = base64.b64encode(raw_payload).decode("ascii")

    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_dlv_s")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_dlv_s")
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

            ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": msg_id})

            # Sender receives DELIVERED frame with UTC Z timestamp
            notif = ws_a.receive_json()
            assert set(notif.keys()) == {"v", "type", "message_id", "delivered_at"}
            assert notif["v"] == 1
            assert notif["type"] == "DELIVERED"
            assert notif["message_id"] == msg_id
            wire_delivered_at = _parse_iso_z_naive(notif["delivered_at"])

            # Recipient receives NO unintended success frame
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

    async with get_session_factory()() as verify_db:
        msg_row = (
            await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
        ).scalar_one()
        assert msg_row.status == MessageStatus.DELIVERED
        assert msg_row.delivered_at is not None
        assert _naive_utc(msg_row.delivered_at) == wire_delivered_at
        assert msg_row.read_at is None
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

    # History endpoint exposes DELIVERED + matching delivered_at
    hist_res = await client.get(
        f"/conversations/{conv.id}/messages",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert hist_res.status_code == 200
    items = hist_res.json()
    assert len(items) == 1
    assert items[0]["id"] == msg_id
    assert items[0]["status"] == "DELIVERED"
    assert items[0]["delivered_at"] is not None
    hist_dt = datetime.fromisoformat(items[0]["delivered_at"].replace("Z", "+00:00"))
    assert _naive_utc(hist_dt) == wire_delivered_at

    # Audit endpoint exposes DELIVERED + matching delivered_at
    audit_res = await client.get(
        "/me/audit",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert audit_res.status_code == 200
    audit_msgs = audit_res.json()["messages"]
    assert len(audit_msgs) == 1
    assert audit_msgs[0]["id"] == msg_id
    assert audit_msgs[0]["status"] == "DELIVERED"
    assert audit_msgs[0]["delivered_at"] is not None

    for secret in (token_a, token_b, "secret_sent_ciphertext_marker_xyz", b64_payload):
        assert secret not in caplog.text


async def test_delivered_queued_message_persists_and_notifies_sender(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Offline-queued message becomes DELIVERED on recipient receipt and notifies sender."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_dlv_q")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_dlv_q")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        msg = await _seed_message(
            db_session,
            conv_id=conv.id,
            sender_id=uuid.UUID(uid_a),
            status=MessageStatus.QUEUED,
            ciphertext=b"queued_cipher_bytes",
        )
        assert msg.status == MessageStatus.QUEUED

        with (
            sync_client.websocket_connect("/ws") as ws_a,
            sync_client.websocket_connect("/ws") as ws_b,
        ):
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": str(msg.id)})

            notif = ws_a.receive_json()
            assert notif["v"] == 1
            assert notif["type"] == "DELIVERED"
            assert notif["message_id"] == str(msg.id)
            wire_dt = _parse_iso_z_naive(notif["delivered_at"])

            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

    async with get_session_factory()() as verify_db:
        refreshed = (
            await verify_db.execute(select(Message).where(Message.id == msg.id))
        ).scalar_one()
        assert refreshed.status == MessageStatus.DELIVERED
        assert _naive_utc(refreshed.delivered_at) == wire_dt

    hist_res = await client.get(
        f"/conversations/{conv.id}/messages",
        headers={"Authorization": f"Bearer {token_b}"},
    )
    assert hist_res.status_code == 200
    assert hist_res.json()[0]["status"] == "DELIVERED"
    assert hist_res.json()[0]["delivered_at"] is not None


# ============================================================================
# Recipient-Only Authorization & Enumeration Safety
# ============================================================================


async def test_delivered_authorization_sender_forbidden_stranger_and_unknown_equivalent(
    db_session: AsyncSession,
) -> None:
    """Sender gets forbidden; third-party and unknown message get equivalent message_not_found."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_authz_d")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_authz_d")
        _, token_c, _ = _create_user_and_tokens(sync_client, "carol_authz_d")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with (
            sync_client.websocket_connect("/ws") as ws_a,
            sync_client.websocket_connect("/ws") as ws_b,
            sync_client.websocket_connect("/ws") as ws_c,
        ):
            for ws, tok in ((ws_a, token_a), (ws_b, token_b), (ws_c, token_c)):
                ws.send_json({"type": "AUTH", "token": tok})
                assert ws.receive_json()["type"] == "AUTH_OK"

            msg_id, _ = _send_live_message(ws_a, ws_b, str(conv.id), b"private_authz_cipher")

            # Sender cannot confirm own message
            ws_a.send_json({"v": 1, "type": "DELIVERED", "message_id": msg_id})
            err_sender = ws_a.receive_json()
            assert err_sender == {
                "v": 1,
                "type": "ERROR",
                "code": "forbidden",
                "detail": "only the recipient may confirm delivery",
                "message_id": msg_id,
            }

            # Third party gets message_not_found without detail
            ws_c.send_json({"v": 1, "type": "DELIVERED", "message_id": msg_id})
            err_stranger = ws_c.receive_json()
            assert err_stranger == {
                "v": 1,
                "type": "ERROR",
                "code": "message_not_found",
                "message_id": msg_id,
            }
            assert "detail" not in err_stranger

            # Unknown message UUID gets identical structure (enumeration-safe)
            unknown_id = str(uuid.uuid4())
            ws_c.send_json({"v": 1, "type": "DELIVERED", "message_id": unknown_id})
            err_unknown = ws_c.receive_json()
            assert err_unknown == {
                "v": 1,
                "type": "ERROR",
                "code": "message_not_found",
                "message_id": unknown_id,
            }
            assert {k: v for k, v in err_stranger.items() if k != "message_id"} == {
                k: v for k, v in err_unknown.items() if k != "message_id"
            }

            # No notification pushed to sender or recipient
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

    async with get_session_factory()() as verify_db:
        row = (
            await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
        ).scalar_one()
        assert row.status == MessageStatus.SENT
        assert row.delivered_at is None


async def test_delivered_inconsistent_sender_membership_fails_closed(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Never authorize caller merely because caller != sender when sender is not a participant."""
    caplog.set_level(logging.ERROR)
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_inc_s")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_inc_s")
        uid_c, _, _ = _create_user_and_tokens(sync_client, "carol_inc_s")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    # Intentionally seed an inconsistent row where sender_id is Carol (not in Alice-Bob conv)
    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_c),
        status=MessageStatus.SENT,
        ciphertext=b"corrupt_sender_secret",
    )

    ws_b = _RecordingSocket()
    ws_c = _RecordingSocket()
    registry.add(uid_c, ws_c)  # type: ignore[arg-type]
    try:
        frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
        await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_c, ws_c)  # type: ignore[arg-type]

    assert ws_b.sent_json == [
        {
            "v": 1,
            "type": "ERROR",
            "code": "message_not_found",
            "message_id": str(msg.id),
        }
    ]
    assert ws_c.sent_json == []
    assert "corrupt_sender_secret" not in caplog.text
    assert str(msg.id) in caplog.text

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.SENT
        assert row.delivered_at is None


def test_delivered_unauthenticated_socket_rejected() -> None:
    """Sending DELIVERED before AUTH closes socket with 4401 invalid_token."""
    with TestClient(app) as sync_client:
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with sync_client.websocket_connect("/ws") as ws:
                ws.send_json(
                    {
                        "v": 1,
                        "type": "DELIVERED",
                        "message_id": str(uuid.uuid4()),
                    }
                )
                ws.receive_json()
        assert exc_info.value.code == 4401
        assert exc_info.value.reason == "invalid_token"


# ============================================================================
# Idempotency, READ Non-Regression & Inconsistent Historical Rows
# ============================================================================


async def test_delivered_repeated_receipt_preserves_timestamp_and_notifies_once(
    db_session: AsyncSession,
) -> None:
    """Repeated DELIVERED frames keep original delivered_at and emit no second notification."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_idem_d")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_idem_d")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with (
            sync_client.websocket_connect("/ws") as ws_a,
            sync_client.websocket_connect("/ws") as ws_b,
        ):
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            msg_id, _ = _send_live_message(ws_a, ws_b, str(conv.id), b"idem_cipher")

            ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": msg_id})
            first_notif = ws_a.receive_json()
            assert first_notif["type"] == "DELIVERED"
            first_ts = _parse_iso_z_naive(first_notif["delivered_at"])

            # Repeated receipts from the same socket are silent no-ops
            ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": msg_id})
            ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": msg_id})
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

            # Sender must not receive duplicate DELIVERED notifications
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

    async with get_session_factory()() as verify_db:
        row = (
            await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
        ).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert _naive_utc(row.delivered_at) == first_ts


@pytest.mark.parametrize(
    ("initial_status", "initial_delivered_at", "initial_read_at"),
    [
        # Already read with delivered_at
        (
            MessageStatus.DELIVERED,
            datetime(2026, 12, 20, 10, 0, 1, tzinfo=UTC),
            datetime(2026, 12, 20, 10, 0, 2, tzinfo=UTC),
        ),
        # Inconsistent historical: read_at set while status is still SENT
        (MessageStatus.SENT, None, datetime(2026, 12, 20, 10, 0, 2, tzinfo=UTC)),
        # Inconsistent historical: delivered_at set while status is SENT
        (MessageStatus.SENT, datetime(2026, 12, 20, 10, 0, 1, tzinfo=UTC), None),
        # Inconsistent historical: delivered_at set while status is QUEUED
        (MessageStatus.QUEUED, datetime(2026, 12, 20, 10, 0, 1, tzinfo=UTC), None),
        # Inconsistent historical: status DELIVERED without delivered_at
        (MessageStatus.DELIVERED, None, None),
    ],
)
async def test_delivered_read_at_and_inconsistent_rows_not_downgraded_or_repaired(
    db_session: AsyncSession,
    initial_status: MessageStatus,
    initial_delivered_at: datetime | None,
    initial_read_at: datetime | None,
) -> None:
    """Existing read_at and inconsistent historical rows are untouched and emit no push."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_hist_d")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_hist_d")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=initial_status,
        delivered_at=initial_delivered_at,
        read_at=initial_read_at,
    )

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
        await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert ws_a.sent_json == []
    assert ws_b.sent_json == []

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == initial_status
        assert _naive_utc(row.delivered_at) == _naive_utc(initial_delivered_at)
        assert _naive_utc(row.read_at) == _naive_utc(initial_read_at)


async def test_delivered_simulated_future_read_status_never_downgrades(
    db_session: AsyncSession,
) -> None:
    """Controlled test double verifies hypothetical status='READ' never downgrades."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_sim_rd")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_sim_rd")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg_id = uuid.uuid4()
    fake_msg = SimpleNamespace(
        id=msg_id,
        conversation_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status="READ",
        delivered_at=None,
        read_at=None,
    )

    class _FakeRowResult:
        def one_or_none(self):
            return (fake_msg, conv)

    executed_stmts: list[str] = []

    async def fake_execute(self: AsyncSession, stmt, *args, **kwargs):
        sql = str(stmt)
        executed_stmts.append(sql)
        if sql.lstrip().upper().startswith("SELECT"):
            return _FakeRowResult()
        raise AssertionError(f"Unexpected mutating SQL for READ message: {sql}")

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg_id))
        with patch.object(AsyncSession, "execute", new=fake_execute):
            await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert len(executed_stmts) == 1
    assert ws_a.sent_json == []
    assert ws_b.sent_json == []


# ============================================================================
# Multiple Sockets, Failed Sender Socket & Offline Sender Recovery
# ============================================================================


async def test_delivered_multi_tab_sender_only_and_recipient_other_tab_silent(
    db_session: AsyncSession,
) -> None:
    """All sender tabs receive DELIVERED; recipient's other tabs receive nothing."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_mt_d")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_mt_d")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        msg = await _seed_message(
            db_session,
            conv_id=conv.id,
            sender_id=uuid.UUID(uid_a),
            status=MessageStatus.QUEUED,
        )

        with (
            sync_client.websocket_connect("/ws") as ws_a1,
            sync_client.websocket_connect("/ws") as ws_a2,
            sync_client.websocket_connect("/ws") as ws_b1,
            sync_client.websocket_connect("/ws") as ws_b2,
        ):
            for ws, tok in (
                (ws_a1, token_a),
                (ws_a2, token_a),
                (ws_b1, token_b),
                (ws_b2, token_b),
            ):
                ws.send_json({"type": "AUTH", "token": tok})
                assert ws.receive_json()["type"] == "AUTH_OK"

            ws_b1.send_json({"v": 1, "type": "DELIVERED", "message_id": str(msg.id)})

            n1 = ws_a1.receive_json()
            n2 = ws_a2.receive_json()
            assert n1 == n2
            assert n1["type"] == "DELIVERED"
            assert n1["message_id"] == str(msg.id)

            ws_b1.send_json({"type": "PING"})
            assert ws_b1.receive_json() == {"type": "PONG"}
            ws_b2.send_json({"type": "PING"})
            assert ws_b2.receive_json() == {"type": "PONG"}


async def test_delivered_failed_sender_socket_preserves_commit_and_notifies_healthy_socket(
    db_session: AsyncSession,
) -> None:
    """Broken sender socket does not undo commit or stop healthy sender socket notification."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_fsock")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_fsock")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )

    class _FailingSocket:
        def __init__(self) -> None:
            self.closed = False

        async def send_json(self, _data: dict) -> None:
            raise RuntimeError("broken sender pipe")

        async def close(self) -> None:
            self.closed = True

    ws_a_bad = _FailingSocket()
    ws_a_good = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a_bad)  # type: ignore[arg-type]
    registry.add(uid_a, ws_a_good)  # type: ignore[arg-type]
    try:
        frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
        await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a_bad)  # type: ignore[arg-type]
        registry.remove(uid_a, ws_a_good)  # type: ignore[arg-type]

    assert ws_a_bad.closed is True
    assert len(ws_a_good.sent_json) == 1
    assert ws_a_good.sent_json[0]["type"] == "DELIVERED"
    assert ws_a_good.sent_json[0]["message_id"] == str(msg.id)
    assert ws_b.sent_json == []

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert _naive_utc(row.delivered_at) == _parse_iso_z_naive(
            ws_a_good.sent_json[0]["delivered_at"]
        )


async def test_delivered_offline_sender_persists_for_history_recovery(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Offline sender does not prevent persistence; history returns DELIVERED after reconnect."""
    with TestClient(app) as sync_client:
        uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_off_s")
        uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_off_s")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        msg = await _seed_message(
            db_session,
            conv_id=conv.id,
            sender_id=uuid.UUID(uid_a),
            status=MessageStatus.QUEUED,
        )
        assert not registry.is_online(uid_a)

        with sync_client.websocket_connect("/ws") as ws_b:
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": str(msg.id)})
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

    hist_res = await client.get(
        f"/conversations/{conv.id}/messages",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert hist_res.status_code == 200
    assert hist_res.json()[0]["status"] == "DELIVERED"
    assert hist_res.json()[0]["delivered_at"] is not None


# ============================================================================
# Transaction Lifecycle, Cancellation & Failed Notification Safety
# ============================================================================


async def test_delivered_commit_before_push_and_session_closed_before_io(
    db_session: AsyncSession,
) -> None:
    """Session commits and closes before send_to_user (and before error send_json)."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_cbp_d")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_cbp_d")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )

    events: list[str] = []
    tracked_sessions: list[AsyncSession] = []
    closed_ids: set[int] = set()
    observed: dict[str, object] = {}

    orig_commit = AsyncSession.commit
    orig_close = AsyncSession.close
    orig_aexit = AsyncSession.__aexit__
    orig_send = registry.send_to_user

    async def tracked_commit(self: AsyncSession):
        tracked_sessions.append(self)
        res = await orig_commit(self)
        events.append("commit")
        return res

    async def tracked_close(self: AsyncSession):
        closed_ids.add(id(self))
        events.append("close")
        return await orig_close(self)

    async def tracked_aexit(self: AsyncSession, exc_type, exc, tb):
        res = await orig_aexit(self, exc_type, exc, tb)
        events.append("aexit")
        return res

    async def checking_send(user_id, payload):
        events.append("send_to_user")
        observed["all_closed"] = all(id(s) in closed_ids for s in tracked_sessions)
        async with get_session_factory()() as ind:
            row = (await ind.execute(select(Message).where(Message.id == msg.id))).scalar_one()
            observed["db_status"] = row.status
            observed["db_delivered_at"] = row.delivered_at
        return await orig_send(user_id, payload)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
        with (
            patch.object(AsyncSession, "commit", new=tracked_commit),
            patch.object(AsyncSession, "close", new=tracked_close),
            patch.object(AsyncSession, "__aexit__", new=tracked_aexit),
            patch.object(registry, "send_to_user", side_effect=checking_send),
        ):
            await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert observed["all_closed"] is True
    assert observed["db_status"] == MessageStatus.DELIVERED
    assert observed["db_delivered_at"] is not None
    # First 4 events cover the handler's session; checking_send opens its own independent session.
    assert events[:4] == ["commit", "close", "aexit", "send_to_user"]

    # Error delivery also closes DB session before websocket.send_json
    err_events: list[str] = []

    class _OrderSocket(_RecordingSocket):
        async def send_json(self, data: dict) -> None:
            err_events.append("ws_send_json")
            await super().send_json(data)

    async def tracked_err_aexit(self: AsyncSession, exc_type, exc, tb):
        res = await orig_aexit(self, exc_type, exc, tb)
        err_events.append("aexit")
        return res

    ws_sender = _OrderSocket()
    with patch.object(AsyncSession, "__aexit__", new=tracked_err_aexit):
        await handle_delivered_frame(uuid.UUID(uid_a), ws_sender, frame)  # type: ignore[arg-type]
    assert err_events == ["aexit", "ws_send_json"]
    assert ws_sender.sent_json[0]["code"] == "forbidden"


async def test_delivered_db_failure_and_cancellation_rollback_without_notification(
    db_session: AsyncSession,
) -> None:
    """Commit RuntimeError or asyncio.CancelledError rolls back and never pushes DELIVERED."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rb_d")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rb_d")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )
    frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
    orig_rollback = AsyncSession.rollback
    orig_close = AsyncSession.close

    for exc_to_raise in (RuntimeError("simulated commit failure"), asyncio.CancelledError()):
        rollback_calls = 0
        close_calls = 0

        async def failing_commit(self: AsyncSession, _exc=exc_to_raise):
            raise _exc

        async def tracked_rollback(self: AsyncSession):
            nonlocal rollback_calls
            rollback_calls += 1
            return await orig_rollback(self)

        async def tracked_close(self: AsyncSession):
            nonlocal close_calls
            close_calls += 1
            return await orig_close(self)

        ws_a = _RecordingSocket()
        ws_b = _RecordingSocket()
        registry.add(uid_a, ws_a)  # type: ignore[arg-type]
        try:
            with (
                patch.object(AsyncSession, "commit", new=failing_commit),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
                patch.object(AsyncSession, "close", new=tracked_close),
                pytest.raises(type(exc_to_raise)),
            ):
                await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
        finally:
            registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

        assert rollback_calls == 1
        assert close_calls == 1
        assert ws_a.sent_json == []
        assert ws_b.sent_json == []

        async with get_session_factory()() as verify_db:
            row = (
                await verify_db.execute(select(Message).where(Message.id == msg.id))
            ).scalar_one()
            assert row.status == MessageStatus.SENT
            assert row.delivered_at is None


async def test_delivered_notification_failure_does_not_undo_committed_state(
    db_session: AsyncSession,
) -> None:
    """Sole sender socket raising during push leaves DB state durably DELIVERED."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_nf")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_nf")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )

    class _DeadSocket:
        async def send_json(self, _data: dict) -> None:
            raise RuntimeError("socket dropped post-commit")

        async def close(self) -> None:
            pass

    ws_a_dead = _DeadSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a_dead)  # type: ignore[arg-type]
    try:
        frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
        await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a_dead)  # type: ignore[arg-type]

    assert not registry.is_online(uid_a)
    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert row.delivered_at is not None


# ============================================================================
# MESSAGE Fallback Race Fix (SENT -> QUEUED and QUEUED -> SENT)
# ============================================================================


async def test_message_fallback_race_does_not_downgrade_delivered_to_queued(
    db_session: AsyncSession,
) -> None:
    """Delayed/failed MESSAGE send returning 0 cannot overwrite concurrently committed DELIVERED."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_fb_race")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_fb_race")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    delivered_ts = datetime(2026, 12, 20, 11, 0, 5, 654321, tzinfo=UTC)
    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]

    async def racing_send_to_user(user_id, payload):
        # Simulate recipient receiving/confirming DELIVERED concurrently while send_to_user
        # ultimately reports 0 delivered sockets (delayed fallback race).
        async with get_session_factory()() as ack_db:
            await ack_db.execute(
                update(Message)
                .where(Message.id == uuid.UUID(payload["message_id"]))
                .values(status=MessageStatus.DELIVERED, delivered_at=delivered_ts)
            )
            await ack_db.commit()
        return 0

    try:
        frame = ClientMessageFrame(
            v=1,
            type="MESSAGE",
            conversation_id=str(conv.id),
            client_msg_id=str(uuid.uuid4()),
            ctype=1,
            body=base64.b64encode(b"fallback_race_payload").decode("ascii"),
        )
        with patch.object(registry, "send_to_user", side_effect=racing_send_to_user):
            await handle_message_frame(uuid.UUID(uid_a), ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    assert len(ws_a.sent_json) == 1
    ack = ws_a.sent_json[0]
    assert ack["type"] == "ACK"
    assert ack["status"] == "SENT"  # Must not report QUEUED for an already DELIVERED message

    async with get_session_factory()() as verify_db:
        msg_uuid = uuid.UUID(ack["message_id"])
        row = (
            await verify_db.execute(select(Message).where(Message.id == msg_uuid))
        ).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert _naive_utc(row.delivered_at) == _naive_utc(delivered_ts)


async def test_message_promote_race_does_not_downgrade_delivered_to_sent(
    db_session: AsyncSession,
) -> None:
    """Initial QUEUED message promoted after send_to_user=1 cannot overwrite DELIVERED."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pr_race")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pr_race")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    delivered_ts = datetime(2026, 12, 20, 11, 5, 5, 111222, tzinfo=UTC)
    ws_a = _RecordingSocket()

    async def racing_send_to_user(user_id, payload):
        async with get_session_factory()() as ack_db:
            await ack_db.execute(
                update(Message)
                .where(Message.id == uuid.UUID(payload["message_id"]))
                .values(status=MessageStatus.DELIVERED, delivered_at=delivered_ts)
            )
            await ack_db.commit()
        return 1

    # Bob appears offline during initial_status computation -> initial_status = QUEUED
    assert not registry.is_online(uid_b)
    frame = ClientMessageFrame(
        v=1,
        type="MESSAGE",
        conversation_id=str(conv.id),
        client_msg_id=str(uuid.uuid4()),
        ctype=1,
        body=base64.b64encode(b"promote_race_payload").decode("ascii"),
    )
    with patch.object(registry, "send_to_user", side_effect=racing_send_to_user):
        await handle_message_frame(uuid.UUID(uid_a), ws_a, frame)  # type: ignore[arg-type]

    assert len(ws_a.sent_json) == 1
    ack = ws_a.sent_json[0]
    assert ack["status"] == "SENT"

    async with get_session_factory()() as verify_db:
        msg_uuid = uuid.UUID(ack["message_id"])
        row = (
            await verify_db.execute(select(Message).where(Message.id == msg_uuid))
        ).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert _naive_utc(row.delivered_at) == _naive_utc(delivered_ts)


# ============================================================================
# Protocol Validation, Oversized Frame, Malformed JSON & Independent Rate Limit
# ============================================================================


@pytest.mark.parametrize(
    ("bad_frame", "expected_code", "expected_message_id"),
    [
        (
            {"type": "DELIVERED", "message_id": "44444444-4444-4444-4444-444444444444"},
            "missing_version",
            "44444444-4444-4444-4444-444444444444",
        ),
        (
            {"v": 2, "type": "DELIVERED", "message_id": "44444444-4444-4444-4444-444444444444"},
            "unsupported_version",
            "44444444-4444-4444-4444-444444444444",
        ),
        (
            {"v": 1, "type": "DELIVERED"},
            "invalid_frame",
            None,
        ),
        (
            {"v": 1, "type": "DELIVERED", "message_id": "NOT-A-UUID"},
            "invalid_frame",
            None,
        ),
        (
            {"v": 1, "type": "DELIVERED", "message_id": "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"},
            "invalid_frame",
            None,
        ),
        (
            {"v": 1, "type": "DELIVERED", "message_id": 12345},
            "invalid_frame",
            None,
        ),
        (
            {
                "v": 1,
                "type": "DELIVERED",
                "message_id": "44444444-4444-4444-4444-444444444444",
                "extra": True,
            },
            "invalid_frame",
            "44444444-4444-4444-4444-444444444444",
        ),
    ],
)
def test_delivered_malformed_envelopes_keep_socket_open(
    bad_frame: dict,
    expected_code: str,
    expected_message_id: str | None,
) -> None:
    """Malformed DELIVERED frames return ERROR, correlate only valid UUID, keep socket open."""
    with TestClient(app) as sync_client:
        _, token, _ = _create_user_and_tokens(sync_client, "bob_bad_dlv")
        with sync_client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            ws.send_json(bad_frame)
            err = ws.receive_json()
            assert err["v"] == 1
            assert err["type"] == "ERROR"
            assert err["code"] == expected_code
            if expected_message_id is None:
                assert "message_id" not in err
            else:
                assert err["message_id"] == expected_message_id

            ws.send_json({"type": "PING"})
            assert ws.receive_json() == {"type": "PONG"}


def test_delivered_malformed_json_and_oversized_frame() -> None:
    """Malformed JSON is ignored keeping socket open; oversized DELIVERED closes with 1009."""
    with TestClient(app) as sync_client:
        _, token, _ = _create_user_and_tokens(sync_client, "bob_size_dlv")
        with sync_client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            ws.send_text("{bad-json-delivered")
            ws.send_json({"type": "PING"})
            assert ws.receive_json() == {"type": "PONG"}

            oversized = '{"v":1,"type":"DELIVERED","message_id":"' + ("a" * 70000) + '"}'
            ws.send_text(oversized)
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 1009
            assert exc_info.value.reason == "message_too_big"


async def test_delivered_direct_invalid_uuid_rejected_without_echo() -> None:
    """Direct handler call with invalid UUID emits invalid_frame without echoing bad input."""
    ws = _RecordingSocket()
    bad_frame = SimpleNamespace(v=1, type="DELIVERED", message_id="NOT-A-CANONICAL-UUID")
    await handle_delivered_frame(uuid.uuid4(), ws, bad_frame)  # type: ignore[arg-type]
    assert ws.sent_json == [
        {"v": 1, "type": "ERROR", "code": "invalid_frame", "detail": "Invalid UUID"}
    ]


async def test_delivered_rate_limit_independent_of_ws_message_bucket(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ws_receipt bucket is separate from ws_message so receipts never starve MESSAGE/EDIT."""
    settings = get_settings()
    prev_enabled = settings.rate_limit_enabled
    prev_msg_count = settings.rate_limit_ws_message_count
    limiter.clear()
    settings.rate_limit_enabled = True
    settings.rate_limit_ws_message_count = 1
    monkeypatch.setattr(router_module, "DELIVERED_RATE_LIMIT_COUNT", 3)
    try:
        with TestClient(app) as sync_client:
            uid_a, token_a, _ = _create_user_and_tokens(sync_client, "alice_rl_r")
            uid_b, token_b, _ = _create_user_and_tokens(sync_client, "bob_rl_r")
            conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

            msgs = [
                await _seed_message(
                    db_session,
                    conv_id=conv.id,
                    sender_id=uuid.UUID(uid_a),
                    status=MessageStatus.QUEUED,
                )
                for _ in range(4)
            ]

            with (
                sync_client.websocket_connect("/ws") as ws_a,
                sync_client.websocket_connect("/ws") as ws_b,
            ):
                ws_a.send_json({"type": "AUTH", "token": token_a})
                assert ws_a.receive_json()["type"] == "AUTH_OK"
                ws_b.send_json({"type": "AUTH", "token": token_b})
                assert ws_b.receive_json()["type"] == "AUTH_OK"

                # Bob sends 3 DELIVERED receipts (hits ws_receipt limit of 3, NOT ws_message=1)
                for m in msgs[:3]:
                    ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": str(m.id)})
                    notif = ws_a.receive_json()
                    assert notif["type"] == "DELIVERED"
                    assert notif["message_id"] == str(m.id)

                # 4th DELIVERED is rate-limited without closing socket or updating DB
                ws_b.send_json({"v": 1, "type": "DELIVERED", "message_id": str(msgs[3].id)})
                err = ws_b.receive_json()
                assert err["type"] == "ERROR"
                assert err["code"] == "rate_limited"
                assert err["message_id"] == str(msgs[3].id)

                # Bob's ws_message quota (limit=1) is completely unconsumed!
                bob_msg_id = str(uuid.uuid4())
                ws_b.send_json(
                    {
                        "v": 1,
                        "type": "MESSAGE",
                        "conversation_id": str(conv.id),
                        "client_msg_id": bob_msg_id,
                        "ctype": 1,
                        "body": base64.b64encode(b"bob_still_allowed").decode("ascii"),
                    }
                )
                bob_ack = ws_b.receive_json()
                assert bob_ack["type"] == "ACK"
                assert bob_ack["client_msg_id"] == bob_msg_id
                assert ws_a.receive_json()["type"] == "MESSAGE"

                # A second MESSAGE from Bob hits ws_message=1 independently
                blocked_msg_id = str(uuid.uuid4())
                ws_b.send_json(
                    {
                        "v": 1,
                        "type": "MESSAGE",
                        "conversation_id": str(conv.id),
                        "client_msg_id": blocked_msg_id,
                        "ctype": 1,
                        "body": base64.b64encode(b"bob_blocked_second").decode("ascii"),
                    }
                )
                msg_err = ws_b.receive_json()
                assert msg_err["type"] == "ERROR"
                assert msg_err["code"] == "rate_limited"
                assert msg_err["client_msg_id"] == blocked_msg_id

        async with get_session_factory()() as verify_db:
            fourth = (
                await verify_db.execute(select(Message).where(Message.id == msgs[3].id))
            ).scalar_one()
            assert fourth.status == MessageStatus.QUEUED
            assert fourth.delivered_at is None
    finally:
        limiter.clear()
        settings.rate_limit_ws_message_count = prev_msg_count
        settings.rate_limit_enabled = prev_enabled


async def test_delivered_rate_limit_exact_boundary_shared_sockets_and_window_recovery(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default ws_receipt allows 300 across user sockets, rejects 301, and recovers at +10s."""
    assert router_module.DELIVERED_RATE_LIMIT_COUNT == 300
    assert router_module.DELIVERED_RATE_LIMIT_WINDOW == 10

    settings = get_settings()
    prev_enabled = settings.rate_limit_enabled
    now_holder = [1000.0]
    limiter.clear()
    settings.rate_limit_enabled = True
    monkeypatch.setattr(limiter, "clock", lambda: now_holder[0])
    try:
        with TestClient(app) as sync_client:
            uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_rl300")
            uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_rl300")
            conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        target_msg = await _seed_message(
            db_session,
            conv_id=conv.id,
            sender_id=uuid.UUID(uid_a),
            status=MessageStatus.QUEUED,
        )
        ws_a = _RecordingSocket()
        ws_b1 = _RecordingSocket()
        ws_b2 = _RecordingSocket()
        registry.add(uid_a, ws_a)  # type: ignore[arg-type]
        try:
            # 300 receipts split across two sockets of the same authenticated user (all allowed).
            unknown_id = str(uuid.uuid4())
            for i in range(300):
                sock = ws_b1 if i % 2 == 0 else ws_b2
                await handle_delivered_frame(
                    uuid.UUID(uid_b),
                    sock,  # type: ignore[arg-type]
                    ClientDeliveredFrame(v=1, type="DELIVERED", message_id=unknown_id),
                )
            assert all(f["code"] == "message_not_found" for f in ws_b1.sent_json + ws_b2.sent_json)
            assert len(ws_b1.sent_json) == 150
            assert len(ws_b2.sent_json) == 150

            # 301st receipt within the same 10s window is rejected on either socket; DB unchanged.
            await handle_delivered_frame(
                uuid.UUID(uid_b),
                ws_b2,  # type: ignore[arg-type]
                ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(target_msg.id)),
            )
            assert ws_b2.sent_json[-1] == {
                "v": 1,
                "type": "ERROR",
                "code": "rate_limited",
                "message_id": str(target_msg.id),
            }
            assert "retry_after" not in ws_b2.sent_json[-1]
            assert ws_a.sent_json == []

            async with get_session_factory()() as verify_db:
                row = (
                    await verify_db.execute(select(Message).where(Message.id == target_msg.id))
                ).scalar_one()
                assert row.status == MessageStatus.QUEUED
                assert row.delivered_at is None

            # ws_message bucket for Bob was not consumed by the 301 receipt hits.
            msg_allowed, _ = limiter.check(
                "ws_message",
                uid_b,
                settings.rate_limit_ws_message_count,
                settings.rate_limit_ws_message_window,
            )
            assert msg_allowed is True

            # Advance past the 10-second sliding window -> retry succeeds and persists DELIVERED.
            now_holder[0] += 10.0
            await handle_delivered_frame(
                uuid.UUID(uid_b),
                ws_b1,  # type: ignore[arg-type]
                ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(target_msg.id)),
            )
            assert len(ws_a.sent_json) == 1
            assert ws_a.sent_json[0]["type"] == "DELIVERED"
            assert ws_a.sent_json[0]["message_id"] == str(target_msg.id)
            async with get_session_factory()() as verify_db:
                row = (
                    await verify_db.execute(select(Message).where(Message.id == target_msg.id))
                ).scalar_one()
                assert row.status == MessageStatus.DELIVERED
                assert row.delivered_at is not None
        finally:
            registry.remove(uid_a, ws_a)  # type: ignore[arg-type]
    finally:
        limiter.clear()
        settings.rate_limit_enabled = prev_enabled


async def test_delivered_early_delivered_before_ack_and_duplicate_retries(
    db_session: AsyncSession,
) -> None:
    """DELIVERED may precede ACK; duplicates stay idempotent and never downgrade DELIVERED."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_early_d")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_early_d")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]
    orig_send_to_user = registry.send_to_user
    triggered = False

    async def deliver_and_ack_before_sender_ack(user_id, payload):
        nonlocal triggered
        if not triggered and payload.get("type") == "MESSAGE":
            triggered = True
            sent = await orig_send_to_user(user_id, payload)
            dlv_frame = ClientDeliveredFrame(
                v=1, type="DELIVERED", message_id=payload["message_id"]
            )
            await handle_delivered_frame(uuid.UUID(uid_b), ws_b, dlv_frame)  # type: ignore[arg-type]
            return sent
        return await orig_send_to_user(user_id, payload)

    client_msg_id = str(uuid.uuid4())
    msg_frame = ClientMessageFrame(
        v=1,
        type="MESSAGE",
        conversation_id=str(conv.id),
        client_msg_id=client_msg_id,
        ctype=1,
        body=base64.b64encode(b"early_delivered_payload").decode("ascii"),
    )
    try:
        with patch.object(registry, "send_to_user", side_effect=deliver_and_ack_before_sender_ack):
            await handle_message_frame(uuid.UUID(uid_a), ws_a, msg_frame)  # type: ignore[arg-type]

        # Sender observed DELIVERED before ACK, sharing the exact same message_id.
        assert [f["type"] for f in ws_a.sent_json] == ["DELIVERED", "ACK"]
        dlv_notif, ack = ws_a.sent_json
        assert dlv_notif["message_id"] == ack["message_id"]
        assert ack["client_msg_id"] == client_msg_id
        assert ack["status"] == "SENT"

        # Duplicate MESSAGE retry returns normalized ACK SENT with identical id/created_at.
        await handle_message_frame(uuid.UUID(uid_a), ws_a, msg_frame)  # type: ignore[arg-type]
        dup_ack = ws_a.sent_json[-1]
        assert dup_ack == ack

        # Duplicate DELIVERED emits no additional delivery event.
        await handle_delivered_frame(
            uuid.UUID(uid_b),
            ws_b,  # type: ignore[arg-type]
            ClientDeliveredFrame(v=1, type="DELIVERED", message_id=ack["message_id"]),
        )
        assert [f["type"] for f in ws_a.sent_json] == ["DELIVERED", "ACK", "ACK"]
        assert len(ws_b.sent_json) == 1  # Original MESSAGE only
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    async with get_session_factory()() as verify_db:
        msg_uuid = uuid.UUID(ack["message_id"])
        row = (
            await verify_db.execute(select(Message).where(Message.id == msg_uuid))
        ).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert _naive_utc(row.delivered_at) == _parse_iso_z_naive(dlv_notif["delivered_at"])
        msg_count = (
            await verify_db.execute(
                select(func.count()).select_from(Message).where(Message.conversation_id == conv.id)
            )
        ).scalar_one()
        ver_count = (
            await verify_db.execute(
                select(func.count())
                .select_from(MessageVersion)
                .where(MessageVersion.message_id == msg_uuid)
            )
        ).scalar_one()
        assert msg_count == 1
        assert ver_count == 1


@pytest.mark.parametrize("cancel_stage", ["before_update", "during_update", "commit_rb_fail"])
async def test_delivered_cancellation_stages_and_rollback_failure_suppressed(
    db_session: AsyncSession,
    cancel_stage: str,
) -> None:
    """Cancellation before/during UPDATE or with failing rollback re-raises cleanly without push."""
    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, f"alice_cs_{cancel_stage}")
        uid_b, _, _ = _create_user_and_tokens(sync_client, f"bob_cs_{cancel_stage}")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )
    frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
    orig_execute = AsyncSession.execute
    orig_rollback = AsyncSession.rollback
    orig_close = AsyncSession.close
    rollback_calls = 0
    close_calls = 0

    async def stage_execute(self: AsyncSession, stmt, *args, **kwargs):
        sql = str(stmt).lstrip().upper()
        if cancel_stage == "before_update" and sql.startswith("SELECT"):
            await orig_execute(self, stmt, *args, **kwargs)
            raise asyncio.CancelledError()
        if cancel_stage == "during_update" and sql.startswith("UPDATE"):
            await orig_execute(self, stmt, *args, **kwargs)
            raise asyncio.CancelledError()
        return await orig_execute(self, stmt, *args, **kwargs)

    async def cancel_commit(self: AsyncSession):
        raise asyncio.CancelledError()

    async def tracked_rollback(self: AsyncSession):
        nonlocal rollback_calls
        rollback_calls += 1
        if cancel_stage == "commit_rb_fail":
            await orig_rollback(self)
            raise RuntimeError("rollback transport failed")
        return await orig_rollback(self)

    async def tracked_close(self: AsyncSession):
        nonlocal close_calls
        close_calls += 1
        return await orig_close(self)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        if cancel_stage == "commit_rb_fail":
            with (
                patch.object(AsyncSession, "commit", new=cancel_commit),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
                patch.object(AsyncSession, "close", new=tracked_close),
                pytest.raises(asyncio.CancelledError),
            ):
                await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
        else:
            with (
                patch.object(AsyncSession, "execute", new=stage_execute),
                patch.object(AsyncSession, "rollback", new=tracked_rollback),
                patch.object(AsyncSession, "close", new=tracked_close),
                pytest.raises(asyncio.CancelledError),
            ):
                await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert rollback_calls == 1
    assert close_calls == 1
    assert ws_a.sent_json == []
    assert ws_b.sent_json == []

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.SENT
        assert row.delivered_at is None


# ============================================================================
# Deterministic PostgreSQL 16 Concurrency Tests
# ============================================================================


async def test_delivered_postgres_concurrent_receipts_single_transition(
    db_session: AsyncSession,
) -> None:
    """Two concurrent DELIVERED receipts on PostgreSQL produce 1 transition and 1 push."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_d1")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_d1")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.QUEUED,
        ciphertext=b"pg_concurrent_dlv_cipher",
    )

    entered = 0
    barrier_lock = asyncio.Lock()
    release_event = asyncio.Event()
    orig_execute = AsyncSession.execute

    async def barrier_execute(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal entered
        if str(stmt).lstrip().upper().startswith("UPDATE"):
            async with barrier_lock:
                entered += 1
                wait_here = entered <= 2
                if entered >= 2:
                    release_event.set()
            if wait_here:
                # Barrier sits BEFORE UPDATE executes so neither session holds a row lock.
                await asyncio.wait_for(release_event.wait(), timeout=10.0)
        return await orig_execute(self, stmt, *args, **kwargs)

    ws_a = _RecordingSocket()
    ws_b1 = _RecordingSocket()
    ws_b2 = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
    try:
        with patch.object(AsyncSession, "execute", new=barrier_execute):
            await asyncio.gather(
                handle_delivered_frame(uuid.UUID(uid_b), ws_b1, frame),  # type: ignore[arg-type]
                handle_delivered_frame(uuid.UUID(uid_b), ws_b2, frame),  # type: ignore[arg-type]
            )
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert entered == 2
    assert ws_b1.sent_json == []
    assert ws_b2.sent_json == []
    assert len(ws_a.sent_json) == 1
    assert ws_a.sent_json[0]["type"] == "DELIVERED"
    assert ws_a.sent_json[0]["message_id"] == str(msg.id)

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert _naive_utc(row.delivered_at) == _parse_iso_z_naive(
            ws_a.sent_json[0]["delivered_at"]
        )
        ver_count = (
            await verify_db.execute(
                select(func.count())
                .select_from(MessageVersion)
                .where(MessageVersion.message_id == msg.id)
            )
        ).scalar_one()
        assert ver_count == 1


async def test_delivered_postgres_concurrent_with_message_fallback_no_downgrade(
    db_session: AsyncSession,
) -> None:
    """Real PostgreSQL race: MESSAGE fallback returning 0 never downgrades DELIVERED."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_d2")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_d2")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    registry.add(uid_b, ws_b)  # type: ignore[arg-type]

    orig_send_to_user = registry.send_to_user
    triggered = False

    async def send_triggering_real_delivered(user_id, payload):
        nonlocal triggered
        if not triggered and payload.get("type") == "MESSAGE":
            triggered = True
            # Invoke the real handle_delivered_frame handler in an independent session
            # before returning 0 (simulating delayed fallback after recipient receipt).
            dlv_frame = ClientDeliveredFrame(
                v=1, type="DELIVERED", message_id=payload["message_id"]
            )
            await handle_delivered_frame(uuid.UUID(uid_b), ws_b, dlv_frame)  # type: ignore[arg-type]
            return 0
        return await orig_send_to_user(user_id, payload)

    try:
        msg_frame = ClientMessageFrame(
            v=1,
            type="MESSAGE",
            conversation_id=str(conv.id),
            client_msg_id=str(uuid.uuid4()),
            ctype=1,
            body=base64.b64encode(b"pg_msg_fallback_race").decode("ascii"),
        )
        with patch.object(registry, "send_to_user", side_effect=send_triggering_real_delivered):
            await handle_message_frame(uuid.UUID(uid_a), ws_a, msg_frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]
        registry.remove(uid_b, ws_b)  # type: ignore[arg-type]

    types_sent = [f["type"] for f in ws_a.sent_json]
    assert types_sent == ["DELIVERED", "ACK"]
    dlv_notif, ack = ws_a.sent_json
    assert ack["status"] == "SENT"
    assert dlv_notif["message_id"] == ack["message_id"]

    async with get_session_factory()() as verify_db:
        msg_uuid = uuid.UUID(ack["message_id"])
        row = (
            await verify_db.execute(select(Message).where(Message.id == msg_uuid))
        ).scalar_one()
        assert row.status == MessageStatus.DELIVERED
        assert _naive_utc(row.delivered_at) == _parse_iso_z_naive(dlv_notif["delivered_at"])


async def test_delivered_postgres_concurrent_with_read_at_update_never_downgrades(
    db_session: AsyncSession,
) -> None:
    """Real PostgreSQL race: competing read_at commit prevents DELIVERED transition."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")
    assert get_engine().dialect.name == "postgresql"

    with TestClient(app) as sync_client:
        uid_a, _, _ = _create_user_and_tokens(sync_client, "alice_pg_d3")
        uid_b, _, _ = _create_user_and_tokens(sync_client, "bob_pg_d3")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=uuid.UUID(uid_a),
        status=MessageStatus.SENT,
    )

    read_ts = datetime(2026, 12, 20, 12, 0, 10, 500000, tzinfo=UTC)
    injected_read = False
    orig_execute = AsyncSession.execute

    async def inject_read_before_update(self: AsyncSession, stmt, *args, **kwargs):
        nonlocal injected_read
        if not injected_read and str(stmt).lstrip().upper().startswith("UPDATE"):
            injected_read = True
            # Commit read_at in an independent PostgreSQL session right before UPDATE executes.
            async with get_session_factory()() as reader_db:
                await reader_db.execute(
                    update(Message).where(Message.id == msg.id).values(read_at=read_ts)
                )
                await reader_db.commit()
        return await orig_execute(self, stmt, *args, **kwargs)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(uid_a, ws_a)  # type: ignore[arg-type]
    try:
        frame = ClientDeliveredFrame(v=1, type="DELIVERED", message_id=str(msg.id))
        with patch.object(AsyncSession, "execute", new=inject_read_before_update):
            await handle_delivered_frame(uuid.UUID(uid_b), ws_b, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(uid_a, ws_a)  # type: ignore[arg-type]

    assert injected_read is True
    assert ws_a.sent_json == []
    assert ws_b.sent_json == []

    async with get_session_factory()() as verify_db:
        row = (await verify_db.execute(select(Message).where(Message.id == msg.id))).scalar_one()
        assert row.status == MessageStatus.SENT
        assert row.delivered_at is None
        assert _naive_utc(row.read_at) == _naive_utc(read_ts)
