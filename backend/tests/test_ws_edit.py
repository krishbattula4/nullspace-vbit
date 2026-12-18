"""Automated tests for WebSocket EDIT routing, persistence, hardening, and concurrency."""
import asyncio
import base64
import logging
import re
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.testclient import TestClient

from app.core.config import get_settings
from app.core.db import get_engine, get_session_factory
from app.core.ratelimit import limiter
from app.core.tokens import create_access_token
from app.main import app
from app.models.message import Message, MessageStatus
from app.models.message_version import MessageVersion, VersionAction
from app.models.user import User
from app.ws.envelope import MAX_BODY_BYTES, ClientEditFrame
from app.ws.registry import registry
from app.ws.router import MAX_EDIT_RETRIES, _is_version_uniqueness_conflict, handle_edit_frame
from tests.test_ws_router import _create_conversation, _create_user_and_tokens

ISO_Z = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$")


class _RecordingSocket:
    """Minimal async WebSocket stand-in for concurrency and unit handler tests."""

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


async def _seed_message(
    db: AsyncSession,
    *,
    conv_id: uuid.UUID,
    sender_id: uuid.UUID,
    ciphertext: bytes = b"initial_cipher_v1",
    ctype: int = 1,
    status: MessageStatus = MessageStatus.SENT,
) -> Message:
    msg = Message(
        conversation_id=conv_id,
        sender_id=sender_id,
        client_msg_id=uuid.uuid4(),
        current_version=1,
        status=status,
    )
    db.add(msg)
    await db.flush()
    ver = MessageVersion(
        message_id=msg.id,
        version_no=1,
        ctype=ctype,
        ciphertext=ciphertext,
        action=VersionAction.CREATE,
        actor_id=sender_id,
    )
    db.add(ver)
    await db.commit()
    await db.refresh(msg)
    return msg


def _send_initial_message(
    ws_sender,
    ws_recipient,
    conv_id: str,
    raw_payload: bytes = b"initial_msg_payload",
    ctype: int = 1,
) -> str:
    """Send a MESSAGE over WS and return server message_id after consuming ACK & delivery."""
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
    delivered = ws_recipient.receive_json()
    assert delivered["type"] == "MESSAGE"
    assert delivered["message_id"] == ack["message_id"]
    return ack["message_id"]


# ============================================================================
# Valid & Repeated Edits, Recipient-Only Delivery, No Sender Echo/ACK
# ============================================================================


async def test_edit_valid_delivery_and_persistence(db_session: AsyncSession) -> None:
    """Sender edits message; recipient gets EDIT frame; sender gets no echo/ACK; DB stores bytes."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_edit")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_edit")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        edit_bytes = b"edited_ciphertext_bytes_v2"
        edit_b64 = base64.b64encode(edit_bytes).decode("ascii")

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            msg_id = _send_initial_message(ws_a, ws_b, str(conv.id), b"original_v1", ctype=3)

            ws_a.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": msg_id,
                    "ctype": 1,
                    "body": edit_b64,
                }
            )

            # Recipient B receives the EDIT server frame
            edit_frame_out = ws_b.receive_json()
            assert edit_frame_out["v"] == 1
            assert edit_frame_out["type"] == "EDIT"
            assert edit_frame_out["message_id"] == msg_id
            assert edit_frame_out["version_no"] == 2
            assert edit_frame_out["ctype"] == 1
            assert edit_frame_out["body"] == edit_b64
            assert ISO_Z.match(edit_frame_out["edited_at"])

            # Sender A receives neither ACK nor EDIT echo
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

        async with get_session_factory()() as verify_db:
            msg = (
                await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
            ).scalar_one()
            assert msg.current_version == 2

            versions = list(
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
            assert len(versions) == 2
            assert versions[0].version_no == 1
            assert versions[0].action == VersionAction.CREATE
            assert versions[0].ciphertext == b"original_v1"
            assert versions[0].ctype == 3

            assert versions[1].version_no == 2
            assert versions[1].action == VersionAction.EDIT
            assert versions[1].actor_id == uuid.UUID(uid_a)
            assert versions[1].ctype == 1
            assert versions[1].ciphertext == edit_bytes
            assert versions[1].erased_at is None
            stored_ts = versions[1].created_at.replace(tzinfo=None)
            wire_ts = datetime.fromisoformat(
                edit_frame_out["edited_at"].replace("Z", "+00:00")
            ).replace(tzinfo=None)
            assert wire_ts == stored_ts


async def test_edit_repeated_edits_preserve_all_previous_versions(
    db_session: AsyncSession,
) -> None:
    """Multiple sequential edits increment version_no monotonically and preserve all versions."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_rep")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_rep")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        edits = [
            (1, b"edit_payload_v2"),
            (3, b"edit_payload_v3"),
            (1, b"edit_payload_v4"),
        ]

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            msg_id = _send_initial_message(ws_a, ws_b, str(conv.id), b"initial_v1")

            for expected_ver, (ctype, raw_bytes) in enumerate(edits, start=2):
                b64_body = base64.b64encode(raw_bytes).decode("ascii")
                ws_a.send_json(
                    {
                        "v": 1,
                        "type": "EDIT",
                        "message_id": msg_id,
                        "ctype": ctype,
                        "body": b64_body,
                    }
                )
                delivered = ws_b.receive_json()
                assert delivered["type"] == "EDIT"
                assert delivered["message_id"] == msg_id
                assert delivered["version_no"] == expected_ver
                assert delivered["ctype"] == ctype
                assert delivered["body"] == b64_body

            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

        async with get_session_factory()() as verify_db:
            msg = (
                await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
            ).scalar_one()
            assert msg.current_version == 4

            versions = list(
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
            assert [v.version_no for v in versions] == [1, 2, 3, 4]
            assert [v.action for v in versions] == [
                VersionAction.CREATE,
                VersionAction.EDIT,
                VersionAction.EDIT,
                VersionAction.EDIT,
            ]
            assert [v.ciphertext for v in versions] == [
                b"initial_v1",
                b"edit_payload_v2",
                b"edit_payload_v3",
                b"edit_payload_v4",
            ]
            assert [v.ctype for v in versions] == [1, 1, 3, 1]


async def test_edit_multi_tab_recipient_only_delivery(db_session: AsyncSession) -> None:
    """When both sender and recipient have 2 tabs, all recipient tabs get EDIT; sender gets none."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_mt")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_mt")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with (
            client.websocket_connect("/ws") as ws_a1,
            client.websocket_connect("/ws") as ws_a2,
            client.websocket_connect("/ws") as ws_b1,
            client.websocket_connect("/ws") as ws_b2,
        ):
            for ws, tok in (
                (ws_a1, token_a),
                (ws_a2, token_a),
                (ws_b1, token_b),
                (ws_b2, token_b),
            ):
                ws.send_json({"type": "AUTH", "token": tok})
                assert ws.receive_json()["type"] == "AUTH_OK"

            ws_a1.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": str(uuid.uuid4()),
                    "ctype": 1,
                    "body": base64.b64encode(b"msg_v1").decode("ascii"),
                }
            )
            msg_id = ws_a1.receive_json()["message_id"]
            assert ws_b1.receive_json()["type"] == "MESSAGE"
            assert ws_b2.receive_json()["type"] == "MESSAGE"

            edit_b64 = base64.b64encode(b"msg_v2_edit").decode("ascii")
            ws_a1.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": msg_id,
                    "ctype": 1,
                    "body": edit_b64,
                }
            )

            out1 = ws_b1.receive_json()
            out2 = ws_b2.receive_json()
            assert out1["type"] == "EDIT" and out1["version_no"] == 2 and out1["body"] == edit_b64
            assert out2["type"] == "EDIT" and out2["version_no"] == 2 and out2["body"] == edit_b64

            # Neither sender tab gets an echo or ACK
            ws_a1.send_json({"type": "PING"})
            assert ws_a1.receive_json() == {"type": "PONG"}
            ws_a2.send_json({"type": "PING"})
            assert ws_a2.receive_json() == {"type": "PONG"}


# ============================================================================
# Authorization, Membership, Unknown Target, Malformed, Invalid Ciphertext
# ============================================================================


async def test_edit_authorization_non_sender_forbidden(db_session: AsyncSession) -> None:
    """Recipient participant attempting to edit sender's message gets ERROR forbidden."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_authz")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_authz")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            msg_id = _send_initial_message(ws_a, ws_b, str(conv.id), b"alice_owned_v1")

            ws_b.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": msg_id,
                    "ctype": 1,
                    "body": base64.b64encode(b"bob_tamper").decode("ascii"),
                }
            )
            err = ws_b.receive_json()
            assert err == {
                "v": 1,
                "type": "ERROR",
                "code": "forbidden",
                "detail": "only the sender may edit",
                "message_id": msg_id,
            }

            # Socket stays open and Alice receives nothing
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

        async with get_session_factory()() as verify_db:
            msg = (
                await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
            ).scalar_one()
            assert msg.current_version == 1
            vers = list(
                (
                    await verify_db.execute(
                        select(MessageVersion).where(MessageVersion.message_id == msg.id)
                    )
                )
                .scalars()
                .all()
            )
            assert len(vers) == 1


async def test_edit_nonparticipant_rejected_with_message_not_found(
    db_session: AsyncSession,
) -> None:
    """Non-participant attempting to edit receives message_not_found without writes or pushes."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_np")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_np")
        _, token_c, _ = _create_user_and_tokens(client, "charlie_np")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with (
            client.websocket_connect("/ws") as ws_a,
            client.websocket_connect("/ws") as ws_b,
            client.websocket_connect("/ws") as ws_c,
        ):
            for ws, tok in ((ws_a, token_a), (ws_b, token_b), (ws_c, token_c)):
                ws.send_json({"type": "AUTH", "token": tok})
                assert ws.receive_json()["type"] == "AUTH_OK"

            msg_id = _send_initial_message(ws_a, ws_b, str(conv.id), b"private_msg")

            ws_c.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": msg_id,
                    "ctype": 1,
                    "body": base64.b64encode(b"charlie_edit").decode("ascii"),
                }
            )
            err_nonparticipant = ws_c.receive_json()
            assert err_nonparticipant == {
                "v": 1,
                "type": "ERROR",
                "code": "message_not_found",
                "message_id": msg_id,
            }
            assert "detail" not in err_nonparticipant

            # Unknown message UUID response must be enumeration-safe (identical structure/details)
            unknown_id = str(uuid.uuid4())
            ws_c.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": unknown_id,
                    "ctype": 1,
                    "body": base64.b64encode(b"charlie_unknown").decode("ascii"),
                }
            )
            err_unknown = ws_c.receive_json()
            assert err_unknown == {
                "v": 1,
                "type": "ERROR",
                "code": "message_not_found",
                "message_id": unknown_id,
            }
            assert {k: v for k, v in err_nonparticipant.items() if k != "message_id"} == {
                k: v for k, v in err_unknown.items() if k != "message_id"
            }

            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}
            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

        async with get_session_factory()() as verify_db:
            msg = (
                await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
            ).scalar_one()
            assert msg.current_version == 1


def test_edit_unknown_message_rejected() -> None:
    """EDIT targeting a nonexistent message UUID returns ERROR message_not_found."""
    with TestClient(app) as client:
        _, token, _ = _create_user_and_tokens(client, "alice_unk_msg")
        unknown_id = str(uuid.uuid4())

        with client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            ws.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": unknown_id,
                    "ctype": 1,
                    "body": base64.b64encode(b"ghost_edit").decode("ascii"),
                }
            )
            err = ws.receive_json()
            assert err == {
                "v": 1,
                "type": "ERROR",
                "code": "message_not_found",
                "message_id": unknown_id,
            }
            assert "detail" not in err

            ws.send_json({"type": "PING"})
            assert ws.receive_json() == {"type": "PONG"}


@pytest.mark.parametrize(
    ("bad_frame", "expected_code", "expected_message_id"),
    [
        (
            {
                "v": 2,
                "type": "EDIT",
                "message_id": "44444444-4444-4444-4444-444444444444",
                "ctype": 1,
                "body": "AQID",
            },
            "unsupported_version",
            "44444444-4444-4444-4444-444444444444",
        ),
        (
            {
                "type": "EDIT",
                "message_id": "44444444-4444-4444-4444-444444444444",
                "ctype": 1,
                "body": "AQID",
            },
            "missing_version",
            "44444444-4444-4444-4444-444444444444",
        ),
        (
            {
                "v": 1,
                "type": "EDIT",
                "message_id": "NOT-A-UUID",
                "ctype": 1,
                "body": "AQID",
            },
            "invalid_frame",
            None,
        ),
        (
            {
                "v": 1,
                "type": "EDIT",
                "message_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa".upper(),
                "ctype": 1,
                "body": "AQID",
            },
            "invalid_frame",
            None,
        ),
        (
            {
                "v": 1,
                "type": "EDIT",
                "message_id": 12345,
                "ctype": 1,
                "body": "AQID",
            },
            "invalid_frame",
            None,
        ),
        (
            {
                "v": 1,
                "type": "EDIT",
                "ctype": 1,
                "body": "AQID",
            },
            "invalid_frame",
            None,
        ),
        (
            {
                "v": 1,
                "type": "EDIT",
                "message_id": "44444444-4444-4444-4444-444444444444",
                "ctype": 2,
                "body": "AQID",
            },
            "invalid_frame",
            "44444444-4444-4444-4444-444444444444",
        ),
        (
            {
                "v": 1,
                "type": "EDIT",
                "message_id": "44444444-4444-4444-4444-444444444444",
                "ctype": 1,
                "body": "AQID",
                "extra": "forbidden_extra",
            },
            "invalid_frame",
            "44444444-4444-4444-4444-444444444444",
        ),
        (
            {
                "v": 1,
                "type": "EDIT",
                "message_id": "44444444-4444-4444-4444-444444444444",
                "ctype": 1,
            },
            "invalid_frame",
            "44444444-4444-4444-4444-444444444444",
        ),
    ],
)
def test_edit_malformed_envelope_rejected_keeps_socket_open(
    bad_frame: dict, expected_code: str, expected_message_id: str | None
) -> None:
    """Malformed EDIT envelopes yield ERROR, correlating only valid message_id, keeping WS open."""
    with TestClient(app) as client:
        _, token, _ = _create_user_and_tokens(client, "alice_bad_env")

        with client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": token})
            assert ws.receive_json()["type"] == "AUTH_OK"

            ws.send_json(bad_frame)
            err = ws.receive_json()
            assert err["type"] == "ERROR"
            assert err["code"] == expected_code
            if expected_message_id is None:
                assert "message_id" not in err
            else:
                assert err["message_id"] == expected_message_id

            # Preserve existing MESSAGE malformed envelope error shape (no correlated ID)
            ws.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": "11111111-1111-1111-1111-111111111111",
                    "client_msg_id": "22222222-2222-2222-2222-222222222222",
                    "ctype": 99,
                    "body": "AQID",
                }
            )
            msg_err = ws.receive_json()
            assert msg_err["type"] == "ERROR"
            assert msg_err["code"] == "invalid_frame"
            assert "client_msg_id" not in msg_err
            assert "message_id" not in msg_err

            ws.send_json({"type": "PING"})
            assert ws.receive_json() == {"type": "PONG"}


async def test_edit_invalid_ciphertext_rejected_no_write_or_push(
    db_session: AsyncSession,
) -> None:
    """Invalid base64, empty body, non-canonical padding, and oversized ciphertext are rejected."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_bad_ct")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_bad_ct")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        bad_bodies = [
            "",
            "not_base64!!",
            "AQI",
            "AB==",  # non-canonical base64 padding
        ]

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            msg_id = _send_initial_message(ws_a, ws_b, str(conv.id), b"valid_v1")

            for bad_body in bad_bodies:
                ws_a.send_json(
                    {
                        "v": 1,
                        "type": "EDIT",
                        "message_id": msg_id,
                        "ctype": 1,
                        "body": bad_body,
                    }
                )
                err = ws_a.receive_json()
                assert err["type"] == "ERROR"
                assert err["code"] == "invalid_frame"

            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

        # Also verify direct handle_edit_frame defense-in-depth on unvalidated frames
        bad_direct_cases = [
            ("not-a-uuid", "AQID"),
            (msg_id, "not_valid_base64!!"),
            (msg_id, ""),
            (msg_id, base64.b64encode(b"x" * (MAX_BODY_BYTES + 1)).decode("ascii")),
        ]
        for target_mid, raw_bad_body in bad_direct_cases:
            unvalidated = SimpleNamespace(
                v=1,
                type="EDIT",
                message_id=target_mid,
                ctype=1,
                body=raw_bad_body,
            )
            fake_ws = _RecordingSocket()
            await handle_edit_frame(uuid.UUID(uid_a), fake_ws, unvalidated)  # type: ignore[arg-type]
            assert len(fake_ws.sent_json) == 1
            assert fake_ws.sent_json[0]["code"] == "invalid_frame"
            if target_mid == msg_id:
                assert fake_ws.sent_json[0]["message_id"] == msg_id

        async with get_session_factory()() as verify_db:
            msg = (
                await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
            ).scalar_one()
            assert msg.current_version == 1


# ============================================================================
# Lifecycle Rejection: Deleted & Retracted Messages, Offline Recipient
# ============================================================================


async def test_edit_deleted_message_rejected_without_writes_or_pushes(
    db_session: AsyncSession,
) -> None:
    """Editing a deleted message returns ERROR forbidden with no DB writes or recipient pushes."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_del")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_del")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
        del_ver = MessageVersion(
            message_id=msg.id,
            version_no=2,
            ctype=1,
            ciphertext=b"",
            action=VersionAction.DELETE,
            actor_id=uuid.UUID(uid_a),
            erased_at=datetime.now(UTC),
        )
        msg.current_version = 2
        db_session.add(del_ver)
        await db_session.commit()

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            ws_a.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": str(msg.id),
                    "ctype": 1,
                    "body": base64.b64encode(b"edit_after_delete").decode("ascii"),
                }
            )
            err = ws_a.receive_json()
            assert err == {
                "v": 1,
                "type": "ERROR",
                "code": "forbidden",
                "detail": "cannot edit a deleted message",
                "message_id": str(msg.id),
            }

            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

        async with get_session_factory()() as verify_db:
            refreshed = (
                await verify_db.execute(select(Message).where(Message.id == msg.id))
            ).scalar_one()
            assert refreshed.current_version == 2
            vers = list(
                (
                    await verify_db.execute(
                        select(MessageVersion).where(MessageVersion.message_id == msg.id)
                    )
                )
                .scalars()
                .all()
            )
            assert len(vers) == 2


async def test_edit_retracted_message_rejected_without_writes_or_pushes(
    db_session: AsyncSession,
) -> None:
    """Editing a retracted message returns ERROR forbidden with no DB writes or pushes."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_ret")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_ret")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        msg = await _seed_message(db_session, conv_id=conv.id, sender_id=uuid.UUID(uid_a))
        ret_ver = MessageVersion(
            message_id=msg.id,
            version_no=2,
            ctype=1,
            ciphertext=b"",
            action=VersionAction.RETRACT,
            actor_id=uuid.UUID(uid_a),
        )
        msg.current_version = 2
        db_session.add(ret_ver)
        await db_session.commit()

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            ws_a.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": str(msg.id),
                    "ctype": 1,
                    "body": base64.b64encode(b"edit_after_retract").decode("ascii"),
                }
            )
            err = ws_a.receive_json()
            assert err == {
                "v": 1,
                "type": "ERROR",
                "code": "forbidden",
                "detail": "cannot edit a retracted message",
                "message_id": str(msg.id),
            }

            ws_b.send_json({"type": "PING"})
            assert ws_b.receive_json() == {"type": "PONG"}

        async with get_session_factory()() as verify_db:
            refreshed = (
                await verify_db.execute(select(Message).where(Message.id == msg.id))
            ).scalar_one()
            assert refreshed.current_version == 2
            vers = list(
                (
                    await verify_db.execute(
                        select(MessageVersion).where(MessageVersion.message_id == msg.id)
                    )
                )
                .scalars()
                .all()
            )
            assert len(vers) == 2


async def test_edit_offline_recipient_persists_cleanly(db_session: AsyncSession) -> None:
    """Edits while the recipient is offline persist new versions without error or ACK."""
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_off_ed")
        uid_b, _, _ = _create_user_and_tokens(client, "bob_off_ed")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        assert not registry.is_online(uid_b)

        edit_bytes = b"offline_edited_ciphertext"
        with client.websocket_connect("/ws") as ws_a:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"

            ws_a.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "conversation_id": str(conv.id),
                    "client_msg_id": str(uuid.uuid4()),
                    "ctype": 3,
                    "body": base64.b64encode(b"offline_initial").decode("ascii"),
                }
            )
            ack = ws_a.receive_json()
            assert ack["status"] == "QUEUED"
            msg_id = ack["message_id"]

            ws_a.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": msg_id,
                    "ctype": 1,
                    "body": base64.b64encode(edit_bytes).decode("ascii"),
                }
            )
            ws_a.send_json({"type": "PING"})
            assert ws_a.receive_json() == {"type": "PONG"}

        async with get_session_factory()() as verify_db:
            msg = (
                await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
            ).scalar_one()
            assert msg.current_version == 2
            assert msg.status == MessageStatus.QUEUED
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
            assert vers[1].action == VersionAction.EDIT
            assert vers[1].ciphertext == edit_bytes


# ============================================================================
# History Endpoint Integration
# ============================================================================


async def test_edit_history_endpoint_exposes_latest_version_and_metadata(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """GET /conversations/{id}/messages returns updated current_version and full version trail."""
    alice = await _create_db_user(db_session, "alice_hist")
    bob = await _create_db_user(db_session, "bob_hist")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        ciphertext=b"hist_v1",
        ctype=3,
    )

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        for ctype, payload in ((1, b"hist_v2"), (1, b"hist_v3")):
            frame = ClientEditFrame(
                v=1,
                type="EDIT",
                message_id=str(msg.id),
                ctype=ctype,
                body=base64.b64encode(payload).decode("ascii"),
            )
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert len(ws_a.sent_json) == 0
    assert len(ws_b.sent_json) == 2

    bob_token = create_access_token(bob.user_id)
    res = await client.get(
        f"/conversations/{conv.id}/messages",
        headers={"Authorization": f"Bearer {bob_token}"},
    )
    assert res.status_code == 200
    items = res.json()
    assert len(items) == 1
    m = items[0]
    assert m["id"] == str(msg.id)
    assert m["current_version"] == 3
    assert [v["version_no"] for v in m["versions"]] == [1, 2, 3]
    assert [v["action"] for v in m["versions"]] == ["CREATE", "EDIT", "EDIT"]
    assert [v["ctype"] for v in m["versions"]] == [3, 1, 1]
    assert [v["actor_id"] for v in m["versions"]] == [str(alice.user_id)] * 3
    assert [base64.b64decode(v["ciphertext"]) for v in m["versions"]] == [
        b"hist_v1",
        b"hist_v2",
        b"hist_v3",
    ]
    assert all(v["erased_at"] is None for v in m["versions"])
    latest_wire = ws_b.sent_json[-1]
    assert latest_wire["version_no"] == 3
    wire_dt = datetime.fromisoformat(latest_wire["edited_at"].replace("Z", "+00:00"))
    hist_dt = datetime.fromisoformat(m["versions"][2]["created_at"].replace("Z", "+00:00"))
    assert wire_dt.replace(tzinfo=None) == hist_dt.replace(tzinfo=None)


# ============================================================================
# Commit-Before-Push, Rollback, Retries, Rate Limit, Logging Safety
# ============================================================================


async def test_edit_commit_before_push_verified_through_independent_session(
    db_session: AsyncSession,
) -> None:
    """Inside registry.send_to_user, an independent session already observes committed EDIT."""
    alice = await _create_db_user(db_session, "alice_cbp")
    bob = await _create_db_user(db_session, "bob_cbp")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=alice.user_id)

    observed_during_push: dict[str, object] = {}
    orig_send = registry.send_to_user

    async def checking_send_to_user(user_id, payload):
        async with get_session_factory()() as independent_session:
            db_msg = (
                await independent_session.execute(select(Message).where(Message.id == msg.id))
            ).scalar_one()
            db_vers = list(
                (
                    await independent_session.execute(
                        select(MessageVersion)
                        .where(MessageVersion.message_id == msg.id)
                        .order_by(MessageVersion.version_no.asc())
                    )
                )
                .scalars()
                .all()
            )
            observed_during_push["current_version"] = db_msg.current_version
            observed_during_push["versions"] = [(v.version_no, v.action) for v in db_vers]
        return await orig_send(user_id, payload)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        frame = ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=base64.b64encode(b"committed_first").decode("ascii"),
        )
        with patch.object(registry, "send_to_user", side_effect=checking_send_to_user):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert observed_during_push["current_version"] == 2
    assert observed_during_push["versions"] == [
        (1, VersionAction.CREATE),
        (2, VersionAction.EDIT),
    ]
    assert len(ws_b.sent_json) == 1


async def test_edit_session_closed_and_no_refresh_before_send_to_user(
    db_session: AsyncSession,
) -> None:
    """Edit persistence commits, avoids post-commit refresh, and closes session before push."""
    session_factory = get_session_factory()
    assert session_factory.kw.get("expire_on_commit") is False

    alice = await _create_db_user(db_session, "alice_sess_life")
    bob = await _create_db_user(db_session, "bob_sess_life")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=alice.user_id)

    events: list[str] = []
    tracked_sessions: list[AsyncSession] = []
    closed_sessions: set[int] = set()
    refresh_calls = 0
    push_observations: dict[str, object] = {}

    orig_commit = AsyncSession.commit
    orig_refresh = AsyncSession.refresh
    orig_close = AsyncSession.close
    orig_aexit = AsyncSession.__aexit__
    orig_send = registry.send_to_user

    async def tracked_commit(self: AsyncSession):
        tracked_sessions.append(self)
        res = await orig_commit(self)
        events.append("commit")
        return res

    async def tracked_refresh(self: AsyncSession, *args, **kwargs):
        nonlocal refresh_calls
        refresh_calls += 1
        return await orig_refresh(self, *args, **kwargs)

    async def tracked_close(self: AsyncSession):
        closed_sessions.add(id(self))
        events.append("close")
        return await orig_close(self)

    async def tracked_aexit(self: AsyncSession, exc_type, exc, tb):
        res = await orig_aexit(self, exc_type, exc, tb)
        events.append("aexit")
        return res

    async def checking_send_to_user(user_id, payload):
        events.append("send_to_user")
        push_observations["tracked_count"] = len(tracked_sessions)
        push_observations["all_closed"] = all(id(s) in closed_sessions for s in tracked_sessions)
        push_observations["any_in_tx"] = any(s.in_transaction() for s in tracked_sessions)
        push_observations["any_sync_tx"] = any(
            s.sync_session.get_transaction() is not None for s in tracked_sessions
        )
        return await orig_send(user_id, payload)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        frame = ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=base64.b64encode(b"session_lifecycle_v2").decode("ascii"),
        )
        with (
            patch.object(AsyncSession, "commit", new=tracked_commit),
            patch.object(AsyncSession, "refresh", new=tracked_refresh),
            patch.object(AsyncSession, "close", new=tracked_close),
            patch.object(AsyncSession, "__aexit__", new=tracked_aexit),
            patch.object(registry, "send_to_user", side_effect=checking_send_to_user),
        ):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert refresh_calls == 0
    assert push_observations == {
        "tracked_count": 1,
        "all_closed": True,
        "any_in_tx": False,
        "any_sync_tx": False,
    }
    assert events == ["commit", "close", "aexit", "send_to_user"]
    assert len(ws_b.sent_json) == 1
    assert ws_b.sent_json[0]["version_no"] == 2

    # Also verify error delivery (e.g., forbidden) closes the DB session before websocket.send_json
    err_events: list[str] = []

    class _OrderCheckingSocket(_RecordingSocket):
        async def send_json(self, data: dict) -> None:
            err_events.append("ws_send_json")
            await super().send_json(data)

    async def tracked_err_aexit(self: AsyncSession, exc_type, exc, tb):
        res = await orig_aexit(self, exc_type, exc, tb)
        err_events.append("aexit")
        return res

    ws_bob_sender = _OrderCheckingSocket()
    err_frame = ClientEditFrame(
        v=1,
        type="EDIT",
        message_id=str(msg.id),
        ctype=1,
        body=base64.b64encode(b"forbidden_session_close").decode("ascii"),
    )
    with patch.object(AsyncSession, "__aexit__", new=tracked_err_aexit):
        await handle_edit_frame(bob.user_id, ws_bob_sender, err_frame)  # type: ignore[arg-type]

    assert err_events == ["aexit", "ws_send_json"]
    assert ws_bob_sender.sent_json[0]["code"] == "forbidden"


async def test_edit_rollback_on_failure_and_no_blind_retry_of_unrelated_integrity_error(
    db_session: AsyncSession,
) -> None:
    """Non-version-conflict IntegrityError rolls back once without retrying or pushing."""
    alice = await _create_db_user(db_session, "alice_rb")
    bob = await _create_db_user(db_session, "bob_rb")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=alice.user_id)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]

    commit_calls = 0
    rollback_calls = 0
    orig_rollback = AsyncSession.rollback

    async def failing_commit(self):
        nonlocal commit_calls
        commit_calls += 1
        raise IntegrityError(
            "INSERT INTO message_versions ...",
            params={},
            orig=Exception("CHECK constraint failed: ck_message_versions_ctype_values"),
        )

    async def tracked_rollback(self):
        nonlocal rollback_calls
        rollback_calls += 1
        return await orig_rollback(self)

    try:
        frame = ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=base64.b64encode(b"should_rollback").decode("ascii"),
        )
        with (
            patch.object(AsyncSession, "commit", new=failing_commit),
            patch.object(AsyncSession, "rollback", new=tracked_rollback),
            pytest.raises(IntegrityError),
        ):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert commit_calls == 1
    assert rollback_calls == 1
    assert ws_b.sent_json == []

    # Also verify non-IntegrityError exception rolls back cleanly without pushing
    async def runtime_failing_commit(self):
        raise RuntimeError("transient db error")

    rollback_calls = 0
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        with (
            patch.object(AsyncSession, "commit", new=runtime_failing_commit),
            patch.object(AsyncSession, "rollback", new=tracked_rollback),
            pytest.raises(RuntimeError, match="transient db error"),
        ):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert rollback_calls == 1
    assert ws_b.sent_json == []

    # Also verify PostgreSQL-shaped unrelated IntegrityError (orig.__cause__) is NOT retried
    class _FakeAsyncpgError(Exception):
        def __init__(self, msg: str, *, sqlstate: str, constraint_name: str) -> None:
            super().__init__(msg)
            self.sqlstate = sqlstate
            self.constraint_name = constraint_name

    pg_unrelated_cause = _FakeAsyncpgError(
        "duplicate key on pk_message_versions",
        sqlstate="23505",
        constraint_name="pk_message_versions",
    )
    pg_unrelated_orig = Exception("duplicate key on pk_message_versions")
    pg_unrelated_orig.sqlstate = "23505"  # type: ignore[attr-defined]
    pg_unrelated_orig.pgcode = "23505"  # type: ignore[attr-defined]
    pg_unrelated_orig.constraint_name = None  # type: ignore[attr-defined]
    pg_unrelated_orig.__cause__ = pg_unrelated_cause

    commit_calls = 0
    rollback_calls = 0

    async def failing_pg_unrelated_commit(self):
        nonlocal commit_calls
        commit_calls += 1
        raise IntegrityError("INSERT INTO message_versions ...", params={}, orig=pg_unrelated_orig)

    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    try:
        with (
            patch.object(AsyncSession, "commit", new=failing_pg_unrelated_commit),
            patch.object(AsyncSession, "rollback", new=tracked_rollback),
            pytest.raises(IntegrityError),
        ):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert commit_calls == 1
    assert rollback_calls == 1
    assert ws_b.sent_json == []

    # Verify conflict classification edge cases including real asyncpg orig.__cause__ structure
    assert _is_version_uniqueness_conflict(IntegrityError("stmt", {}, None)) is False  # type: ignore[arg-type]
    asyncpg_match_cause = _FakeAsyncpgError(
        "duplicate key value violates unique constraint",
        sqlstate="23505",
        constraint_name="uq_message_versions_message_id_version_no",
    )
    asyncpg_match_orig = Exception("duplicate key value violates unique constraint")
    asyncpg_match_orig.sqlstate = "23505"  # type: ignore[attr-defined]
    asyncpg_match_orig.pgcode = "23505"  # type: ignore[attr-defined]
    asyncpg_match_orig.constraint_name = None  # type: ignore[attr-defined]
    asyncpg_match_orig.__cause__ = asyncpg_match_cause

    asyncpg_other_constraint_cause = _FakeAsyncpgError(
        "duplicate key on pk",
        sqlstate="23505",
        constraint_name="pk_message_versions",
    )
    asyncpg_other_constraint_orig = Exception("duplicate key on pk")
    asyncpg_other_constraint_orig.sqlstate = "23505"  # type: ignore[attr-defined]
    asyncpg_other_constraint_orig.constraint_name = None  # type: ignore[attr-defined]
    asyncpg_other_constraint_orig.__cause__ = asyncpg_other_constraint_cause

    asyncpg_fk_cause = _FakeAsyncpgError(
        "foreign key violation",
        sqlstate="23503",
        constraint_name="uq_message_versions_message_id_version_no",
    )
    asyncpg_fk_orig = Exception("foreign key violation")
    asyncpg_fk_orig.__cause__ = asyncpg_fk_cause

    assert _is_version_uniqueness_conflict(IntegrityError("stmt", {}, asyncpg_match_orig)) is True
    assert (
        _is_version_uniqueness_conflict(IntegrityError("stmt", {}, asyncpg_other_constraint_orig))
        is False
    )
    assert _is_version_uniqueness_conflict(IntegrityError("stmt", {}, asyncpg_fk_orig)) is False

    pg_direct = SimpleNamespace(
        sqlstate="23505", constraint_name="uq_message_versions_message_id_version_no"
    )
    assert _is_version_uniqueness_conflict(IntegrityError("stmt", {}, pg_direct)) is True  # type: ignore[arg-type]

    async with get_session_factory()() as verify_db:
        refreshed = (
            await verify_db.execute(select(Message).where(Message.id == msg.id))
        ).scalar_one()
        assert refreshed.current_version == 1


@pytest.mark.parametrize(
    ("scenario", "seeded_current_version", "seeded_versions"),
    [
        ("missing_create_version", 1, []),
        ("first_version_not_create", 1, [(1, VersionAction.EDIT)]),
        ("missing_version_one", 2, [(2, VersionAction.EDIT)]),
        ("version_gap", 3, [(1, VersionAction.CREATE), (3, VersionAction.EDIT)]),
        (
            "stale_current_version",
            1,
            [(1, VersionAction.CREATE), (2, VersionAction.EDIT)],
        ),
        (
            "ahead_current_version",
            4,
            [(1, VersionAction.CREATE), (2, VersionAction.EDIT)],
        ),
    ],
)
async def test_edit_inconsistent_version_state_rejected_without_silent_repair(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
    scenario: str,
    seeded_current_version: int,
    seeded_versions: list[tuple[int, VersionAction]],
) -> None:
    """Inconsistent version invariants emit internal_error without silent DB repair or push."""
    caplog.set_level(logging.ERROR)
    alice = await _create_db_user(db_session, "alice_inv")
    bob = await _create_db_user(db_session, "bob_inv")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)

    msg = Message(
        conversation_id=conv.id,
        sender_id=alice.user_id,
        client_msg_id=uuid.uuid4(),
        current_version=seeded_current_version,
        status=MessageStatus.SENT,
    )
    db_session.add(msg)
    await db_session.flush()
    for version_no, action in seeded_versions:
        db_session.add(
            MessageVersion(
                message_id=msg.id,
                version_no=version_no,
                ctype=1,
                ciphertext=b"corrupt_seed",
                action=action,
                actor_id=alice.user_id,
            )
        )
    await db_session.commit()

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]
    secret_body = base64.b64encode(b"should-never-be-stored-or-logged").decode("ascii")
    try:
        frame = ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=secret_body,
        )
        await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert ws_b.sent_json == []
    assert len(ws_a.sent_json) == 1
    assert ws_a.sent_json[0] == {
        "v": 1,
        "type": "ERROR",
        "code": "internal_error",
        "detail": "message version state inconsistent",
        "message_id": str(msg.id),
    }
    assert secret_body not in caplog.text
    assert "should-never-be-stored-or-logged" not in caplog.text
    assert str(msg.id) in caplog.text

    async with get_session_factory()() as verify_db:
        refreshed = (
            await verify_db.execute(select(Message).where(Message.id == msg.id))
        ).scalar_one()
        assert refreshed.current_version == seeded_current_version
        persisted = list(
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
        assert [(v.version_no, v.action) for v in persisted] == seeded_versions


async def test_edit_retry_success_on_version_uniqueness_conflict(
    db_session: AsyncSession,
) -> None:
    """A version uniqueness conflict rolls back, opens fresh session, recomputes, and succeeds."""
    alice = await _create_db_user(db_session, "alice_retry_ok")
    bob = await _create_db_user(db_session, "bob_retry_ok")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=alice.user_id)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]

    orig_commit = AsyncSession.commit
    orig_rollback = AsyncSession.rollback
    injected_race = False
    rollback_calls = 0
    seen_sessions: list[AsyncSession] = []

    async def racing_commit(self: AsyncSession):
        nonlocal injected_race
        seen_sessions.append(self)
        if not injected_race:
            injected_race = True
            # Commit a competing v2 edit in a separate session before this commit runs,
            # causing a real DB uniqueness conflict on (message_id, version_no=2).
            async with get_session_factory()() as competitor:
                comp_msg = (
                    await competitor.execute(select(Message).where(Message.id == msg.id))
                ).scalar_one()
                comp_msg.current_version = 2
                competitor.add(
                    MessageVersion(
                        message_id=msg.id,
                        version_no=2,
                        ctype=1,
                        ciphertext=b"competing_v2",
                        action=VersionAction.EDIT,
                        actor_id=alice.user_id,
                    )
                )
                await orig_commit(competitor)
        return await orig_commit(self)

    async def tracked_rollback(self: AsyncSession):
        nonlocal rollback_calls
        rollback_calls += 1
        return await orig_rollback(self)

    try:
        frame = ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=base64.b64encode(b"retried_edit_v3").decode("ascii"),
        )
        with (
            patch.object(AsyncSession, "commit", new=racing_commit),
            patch.object(AsyncSession, "rollback", new=tracked_rollback),
        ):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert rollback_calls == 1
    assert len(seen_sessions) >= 2
    assert seen_sessions[0] is not seen_sessions[1]
    assert len(ws_a.sent_json) == 0
    assert len(ws_b.sent_json) == 1
    assert ws_b.sent_json[0]["type"] == "EDIT"
    assert ws_b.sent_json[0]["version_no"] == 3

    async with get_session_factory()() as verify_db:
        refreshed = (
            await verify_db.execute(select(Message).where(Message.id == msg.id))
        ).scalar_one()
        assert refreshed.current_version == 3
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
        assert [v.version_no for v in vers] == [1, 2, 3]
        assert [v.ciphertext for v in vers] == [
            b"initial_cipher_v1",
            b"competing_v2",
            b"retried_edit_v3",
        ]


async def test_edit_retry_recomputes_lifecycle_rejects_concurrent_delete(
    db_session: AsyncSession,
) -> None:
    """If a competing DELETE commits during a version conflict, retry sees DELETE and rejects."""
    alice = await _create_db_user(db_session, "alice_retry_del")
    bob = await _create_db_user(db_session, "bob_retry_del")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=alice.user_id)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]

    orig_commit = AsyncSession.commit
    injected_delete = False

    async def racing_delete_commit(self: AsyncSession):
        nonlocal injected_delete
        if not injected_delete:
            injected_delete = True
            async with get_session_factory()() as competitor:
                comp_msg = (
                    await competitor.execute(select(Message).where(Message.id == msg.id))
                ).scalar_one()
                comp_msg.current_version = 2
                competitor.add(
                    MessageVersion(
                        message_id=msg.id,
                        version_no=2,
                        ctype=1,
                        ciphertext=b"",
                        action=VersionAction.DELETE,
                        actor_id=alice.user_id,
                        erased_at=datetime.now(UTC),
                    )
                )
                await orig_commit(competitor)
        return await orig_commit(self)

    try:
        frame = ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=base64.b64encode(b"should_be_rejected_on_retry").decode("ascii"),
        )
        with patch.object(AsyncSession, "commit", new=racing_delete_commit):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    assert ws_b.sent_json == []
    assert len(ws_a.sent_json) == 1
    assert ws_a.sent_json[0]["type"] == "ERROR"
    assert ws_a.sent_json[0]["code"] == "forbidden"
    assert ws_a.sent_json[0]["message_id"] == str(msg.id)

    async with get_session_factory()() as verify_db:
        refreshed = (
            await verify_db.execute(select(Message).where(Message.id == msg.id))
        ).scalar_one()
        assert refreshed.current_version == 2


async def test_edit_retry_exhaustion_after_max_retries(db_session: AsyncSession) -> None:
    """MAX_EDIT_RETRIES=3 gives 4 total attempts; exhaustion rolls back, emits ERROR, no push."""
    assert MAX_EDIT_RETRIES == 3

    alice = await _create_db_user(db_session, "alice_exhaust")
    bob = await _create_db_user(db_session, "bob_exhaust")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(db_session, conv_id=conv.id, sender_id=alice.user_id)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]

    seen_sessions: list[AsyncSession] = []
    rollback_calls = 0
    orig_rollback = AsyncSession.rollback

    async def always_conflict_commit(self: AsyncSession):
        seen_sessions.append(self)
        raise IntegrityError(
            "INSERT INTO message_versions ...",
            params={},
            orig=Exception(
                "UNIQUE constraint failed: message_versions.message_id, "
                "message_versions.version_no"
            ),
        )

    async def tracked_rollback(self: AsyncSession):
        nonlocal rollback_calls
        rollback_calls += 1
        return await orig_rollback(self)

    try:
        frame = ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=base64.b64encode(b"exhausted_edit").decode("ascii"),
        )
        with (
            patch.object(AsyncSession, "commit", new=always_conflict_commit),
            patch.object(AsyncSession, "rollback", new=tracked_rollback),
        ):
            await handle_edit_frame(alice.user_id, ws_a, frame)  # type: ignore[arg-type]
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    # MAX_EDIT_RETRIES=3 => 4 total attempts, each with a fresh AsyncSession
    assert len(seen_sessions) == 4
    assert len({id(s) for s in seen_sessions}) == 4
    assert rollback_calls == 4
    assert ws_b.sent_json == []
    assert len(ws_a.sent_json) == 1
    assert ws_a.sent_json[0] == {
        "v": 1,
        "type": "ERROR",
        "code": "internal_error",
        "detail": "concurrent edit conflict; please retry",
        "message_id": str(msg.id),
    }

    async with get_session_factory()() as verify_db:
        refreshed = (
            await verify_db.execute(select(Message).where(Message.id == msg.id))
        ).scalar_one()
        assert refreshed.current_version == 1


async def test_edit_rate_limited_returns_error_without_writes(
    db_session: AsyncSession,
) -> None:
    """Exceeding ws_message rate limit on EDIT emits ERROR rate_limited with message_id."""
    settings = get_settings()
    prev_enabled = settings.rate_limit_enabled
    prev_count = settings.rate_limit_ws_message_count
    limiter.clear()
    settings.rate_limit_enabled = True
    settings.rate_limit_ws_message_count = 1
    try:
        with TestClient(app) as client:
            uid_a, token_a, _ = _create_user_and_tokens(client, "alice_rl_ed")
            uid_b, token_b, _ = _create_user_and_tokens(client, "bob_rl_ed")
            conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

            with (
                client.websocket_connect("/ws") as ws_a,
                client.websocket_connect("/ws") as ws_b,
            ):
                ws_a.send_json({"type": "AUTH", "token": token_a})
                assert ws_a.receive_json()["type"] == "AUTH_OK"
                ws_b.send_json({"type": "AUTH", "token": token_b})
                assert ws_b.receive_json()["type"] == "AUTH_OK"

                # Consumes the single allowed ws_message hit
                msg_id = _send_initial_message(ws_a, ws_b, str(conv.id), b"rl_v1")

                ws_a.send_json(
                    {
                        "v": 1,
                        "type": "EDIT",
                        "message_id": msg_id,
                        "ctype": 1,
                        "body": base64.b64encode(b"rl_v2_blocked").decode("ascii"),
                    }
                )
                err = ws_a.receive_json()
                assert err["type"] == "ERROR"
                assert err["code"] == "rate_limited"
                assert err["message_id"] == msg_id

                ws_b.send_json({"type": "PING"})
                assert ws_b.receive_json() == {"type": "PONG"}

            async with get_session_factory()() as verify_db:
                msg = (
                    await verify_db.execute(select(Message).where(Message.id == uuid.UUID(msg_id)))
                ).scalar_one()
                assert msg.current_version == 1
    finally:
        limiter.clear()
        settings.rate_limit_ws_message_count = prev_count
        settings.rate_limit_enabled = prev_enabled


async def test_edit_logging_safety_and_hide_parameters(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Engine enforces hide_parameters=True and WS exception logs omit sensitive strings."""
    assert get_engine().sync_engine.hide_parameters is True

    caplog.set_level(logging.DEBUG)
    secret_ciphertext = b"super-secret-ciphertext-bytes-999"
    secret_b64 = base64.b64encode(secret_ciphertext).decode("ascii")
    secret_token_marker = "jwt-secret-token-marker-xyz"
    secret_param_marker = "bound-param-secret-marker-abc"

    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "alice_log")
        uid_b, token_b, _ = _create_user_and_tokens(client, "bob_log")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            msg_id = _send_initial_message(ws_a, ws_b, str(conv.id), b"log_v1")

            # Valid edit must not log ciphertext or token
            ws_a.send_json(
                {
                    "v": 1,
                    "type": "EDIT",
                    "message_id": msg_id,
                    "ctype": 1,
                    "body": secret_b64,
                }
            )
            assert ws_b.receive_json()["type"] == "EDIT"

        # Execute a real failing SQLAlchemy statement with synthetic sensitive bound parameters
        # to verify hide_parameters=True redacts them from the real SQLAlchemy exception string.
        synthetic_ciphertext_param = secret_param_marker.encode("utf-8")
        real_sa_exc: IntegrityError | None = None
        async with get_session_factory()() as err_db:
            err_db.add(
                MessageVersion(
                    message_id=uuid.UUID(msg_id),
                    version_no=99,
                    ctype=99,  # Violates CheckConstraint("ctype IN (1, 3)")
                    ciphertext=synthetic_ciphertext_param,
                    action=VersionAction.EDIT,
                    actor_id=uuid.UUID(uid_a),
                )
            )
            try:
                await err_db.commit()
            except IntegrityError as exc:
                await err_db.rollback()
                real_sa_exc = exc

        assert real_sa_exc is not None
        assert "hide_parameters=True" in str(real_sa_exc)
        assert secret_param_marker not in str(real_sa_exc)

        # Trigger unexpected SQLAlchemy IntegrityError in WS loop carrying sensitive params
        async def exploding_edit(*args, **kwargs):
            raise IntegrityError(
                "INSERT INTO message_versions ...",
                params={
                    "ciphertext": synthetic_ciphertext_param,
                    "secret_b64": secret_b64,
                    "token": secret_token_marker,
                },
                orig=real_sa_exc.orig,
            )

        with patch("app.api.ws.handle_edit_frame", side_effect=exploding_edit):
            with client.websocket_connect("/ws") as ws_err:
                ws_err.send_json({"type": "AUTH", "token": token_a})
                assert ws_err.receive_json()["type"] == "AUTH_OK"
                ws_err.send_json(
                    {
                        "v": 1,
                        "type": "EDIT",
                        "message_id": msg_id,
                        "ctype": 1,
                        "body": secret_b64,
                    }
                )
                # Connection closes with 1011 internal_error; wait for server cleanup
                try:
                    ws_err.receive_json()
                except Exception:
                    pass

    assert "IntegrityError" in caplog.text
    for sensitive in (
        secret_b64,
        "super-secret-ciphertext",
        secret_token_marker,
        secret_param_marker,
        token_a,
        token_b,
    ):
        assert sensitive not in caplog.text


# ============================================================================
# PostgreSQL Concurrent Edits (Deterministic Synchronization Barrier)
# ============================================================================


async def test_edit_postgres_concurrent_edits_deterministic_barrier(
    db_session: AsyncSession,
) -> None:
    """Concurrent edits forced onto the same version retry cleanly with zero lost edits."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("requires PostgreSQL")

    assert get_engine().dialect.name == "postgresql"

    alice = await _create_db_user(db_session, "alice_pg")
    bob = await _create_db_user(db_session, "bob_pg")
    conv = await _create_conversation(db_session, alice.user_id, bob.user_id)
    msg = await _seed_message(
        db_session,
        conv_id=conv.id,
        sender_id=alice.user_id,
        ciphertext=b"pg_initial_v1",
    )

    num_competitors = 4  # Succeeds within MAX_EDIT_RETRIES=3 (4 total attempts per edit)
    entered = 0
    barrier_lock = asyncio.Lock()
    release_event = asyncio.Event()
    orig_commit = AsyncSession.commit

    async def barrier_commit(self: AsyncSession):
        nonlocal entered
        async with barrier_lock:
            entered += 1
            wait_on_barrier = entered <= num_competitors
            if entered >= num_competitors:
                release_event.set()
        if wait_on_barrier:
            await asyncio.wait_for(release_event.wait(), timeout=10.0)
        return await orig_commit(self)

    ws_a = _RecordingSocket()
    ws_b = _RecordingSocket()
    registry.add(alice.user_id, ws_a)  # type: ignore[arg-type]
    registry.add(bob.user_id, ws_b)  # type: ignore[arg-type]

    payloads = [f"pg_concurrent_edit_{i}".encode("ascii") for i in range(num_competitors)]
    frames = [
        ClientEditFrame(
            v=1,
            type="EDIT",
            message_id=str(msg.id),
            ctype=1,
            body=base64.b64encode(p).decode("ascii"),
        )
        for p in payloads
    ]

    try:
        with patch.object(AsyncSession, "commit", new=barrier_commit):
            await asyncio.gather(
                *(
                    handle_edit_frame(alice.user_id, ws_a, f)  # type: ignore[arg-type]
                    for f in frames
                )
            )
    finally:
        registry.remove(alice.user_id, ws_a)  # type: ignore[arg-type]
        registry.remove(bob.user_id, ws_b)  # type: ignore[arg-type]

    # Conflicts forced retries beyond the initial 4 commits
    assert entered > num_competitors
    assert ws_a.sent_json == []
    assert len(ws_b.sent_json) == num_competitors
    assert sorted(f["version_no"] for f in ws_b.sent_json) == [2, 3, 4, 5]

    async with get_session_factory()() as verify_db:
        refreshed = (
            await verify_db.execute(select(Message).where(Message.id == msg.id))
        ).scalar_one()
        assert refreshed.current_version == 5

        versions = list(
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
        assert [v.version_no for v in versions] == [1, 2, 3, 4, 5]
        assert versions[0].action == VersionAction.CREATE
        assert versions[0].ciphertext == b"pg_initial_v1"
        assert all(v.action == VersionAction.EDIT for v in versions[1:])
        assert {v.ciphertext for v in versions[1:]} == set(payloads)
