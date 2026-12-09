"""Protocol refinements: ACK carries the server created_at, DELETE and RETRACT carry `at`,
and ERROR can name the message it concerns."""
import base64
import re
import uuid
from datetime import datetime

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.testclient import TestClient

from app.main import app
from app.models.conversation import Conversation
from app.models.message import Message
from app.ws.envelope import (
    EnvelopeError,
    ack_frame,
    delete_frame,
    error_frame,
    retract_frame,
)
from tests.test_ws_router import _create_conversation, _create_user_and_tokens

ISO_Z = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$")
U1 = "11111111-1111-4111-8111-111111111111"
U2 = "22222222-2222-4222-8222-222222222222"
TS = "2026-11-19T10:00:00.123456Z"


def _message_frame(conv: Conversation, client_msg_id: str) -> dict:
    return {
        "v": 1,
        "type": "MESSAGE",
        "conversation_id": str(conv.id),
        "client_msg_id": client_msg_id,
        "ctype": 1,
        "body": base64.b64encode(b"ciphertext-bytes").decode("ascii"),
    }


async def test_ack_created_at_is_the_same_instant_the_recipient_sees(
    db_session: AsyncSession,
) -> None:
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "ack_a")
        uid_b, token_b, _ = _create_user_and_tokens(client, "ack_b")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))

        with client.websocket_connect("/ws") as ws_a, client.websocket_connect("/ws") as ws_b:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"
            ws_b.send_json({"type": "AUTH", "token": token_b})
            assert ws_b.receive_json()["type"] == "AUTH_OK"

            ws_a.send_json(_message_frame(conv, str(uuid.uuid4())))
            ack = ws_a.receive_json()
            delivered = ws_b.receive_json()

        assert ack["type"] == "ACK"
        assert ISO_Z.match(ack["created_at"]), ack["created_at"]
        # the whole point: sender and recipient order this message by the SAME timestamp
        assert ack["created_at"] == delivered["created_at"]

        stmt = select(Message).where(Message.id == uuid.UUID(ack["message_id"]))
        row = (await db_session.execute(stmt)).scalar_one()
        stored = row.created_at.replace(tzinfo=None)
        announced = datetime.fromisoformat(ack["created_at"].replace("Z", "+00:00"))
        # microsecond-exact: the frame carries the stored creation time, not a new "now"
        assert announced.replace(tzinfo=None) == stored


async def test_queued_ack_and_duplicate_send_keep_the_same_created_at(
    db_session: AsyncSession,
) -> None:
    with TestClient(app) as client:
        uid_a, token_a, _ = _create_user_and_tokens(client, "dup_a")
        uid_b, _token_b, _ = _create_user_and_tokens(client, "dup_b")
        conv = await _create_conversation(db_session, uuid.UUID(uid_a), uuid.UUID(uid_b))
        client_msg_id = str(uuid.uuid4())

        with client.websocket_connect("/ws") as ws_a:
            ws_a.send_json({"type": "AUTH", "token": token_a})
            assert ws_a.receive_json()["type"] == "AUTH_OK"

            ws_a.send_json(_message_frame(conv, client_msg_id))
            first = ws_a.receive_json()
            # the recipient is offline: still acknowledged, with a timestamp
            assert first["status"] == "QUEUED"
            assert ISO_Z.match(first["created_at"])

            # a retransmission (lost ACK) must return the ORIGINAL timestamp, not a new one
            ws_a.send_json(_message_frame(conv, client_msg_id))
            second = ws_a.receive_json()
            assert second["message_id"] == first["message_id"]
            assert second["created_at"] == first["created_at"]


def test_builders_require_a_valid_server_timestamp() -> None:
    assert ack_frame(U1, U2, "SENT", TS)["created_at"] == TS
    assert delete_frame(U1, TS) == {"v": 1, "type": "DELETE", "message_id": U1, "at": TS}
    assert retract_frame(U1, TS) == {"v": 1, "type": "RETRACT", "message_id": U1, "at": TS}

    for bad in ("", "yesterday", "2026-11-19 10:00:00", "2026-11-19T10:00:00+05:30"):
        with pytest.raises(EnvelopeError):
            ack_frame(U1, U2, "SENT", bad)
        with pytest.raises(EnvelopeError):
            delete_frame(U1, bad)
        with pytest.raises(EnvelopeError):
            retract_frame(U1, bad)


def test_error_frame_can_name_the_message_it_concerns() -> None:
    err = EnvelopeError("forbidden", "only the sender may edit")

    named = error_frame(err, message_id=U1)
    assert named["message_id"] == U1
    assert "client_msg_id" not in named

    both = error_frame(err, client_msg_id=U2, message_id=U1)
    assert both["client_msg_id"] == U2 and both["message_id"] == U1

    plain = error_frame(err)
    assert "message_id" not in plain and "client_msg_id" not in plain

    with pytest.raises(EnvelopeError):
        error_frame(err, message_id="NOT-A-UUID")
    with pytest.raises(EnvelopeError):
        error_frame(err, message_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".upper())
