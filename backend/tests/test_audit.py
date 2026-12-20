"""Tests for GET /me/audit transparency endpoint."""
import base64
import uuid
from datetime import UTC, datetime, timedelta

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.ratelimit import limiter
from app.core.tokens import create_access_token, decode_token
from app.models.conversation import Conversation
from app.models.media import Media
from app.models.message import Message, MessageStatus
from app.models.message_version import MessageVersion, VersionAction
from app.models.user import User


async def _register(
    client: AsyncClient,
    username: str,
    password: str = "ValidPassword123!",
    display_name: str | None = None,
) -> dict:
    payload: dict[str, str] = {"username": username, "password": password}
    if display_name is not None:
        payload["display_name"] = display_name
    res = await client.post("/auth/register", json=payload)
    assert res.status_code == 201, res.text
    return res.json()


async def _login(
    client: AsyncClient,
    username: str,
    password: str = "ValidPassword123!",
) -> dict:
    res = await client.post("/auth/login", json={"username": username, "password": password})
    assert res.status_code == 200, res.text
    return res.json()


def _make_bundle(user_id: str, one_time_ids: list[int], signed_key_id: int = 1) -> dict:
    return {
        "userId": user_id,
        "registrationId": 4321,
        "identityKey": base64.b64encode(b"\x05" + b"\x11" * 32).decode("ascii"),
        "signedPreKey": {
            "keyId": signed_key_id,
            "publicKey": base64.b64encode(b"\x05" + b"\x22" * 32).decode("ascii"),
            "signature": base64.b64encode(b"\x33" * 64).decode("ascii"),
        },
        "oneTimePreKeys": [
            {
                "keyId": kid,
                "publicKey": base64.b64encode(b"\x05" + bytes([kid % 256]) * 32).decode("ascii"),
            }
            for kid in one_time_ids
        ],
        "createdAt": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def _collect_object_keys(obj: object) -> set[str]:
    keys: set[str] = set()
    if isinstance(obj, dict):
        for k, v in obj.items():
            keys.add(str(k))
            keys |= _collect_object_keys(v)
    elif isinstance(obj, list):
        for item in obj:
            keys |= _collect_object_keys(item)
    return keys


async def test_audit_requires_authentication(client: AsyncClient) -> None:
    """GET /me/audit returns 401 without token, with invalid token, and with expired token."""
    no_auth = await client.get("/me/audit")
    assert no_auth.status_code == 401
    assert no_auth.json()["detail"] == "not_authenticated"

    bad_auth = await client.get("/me/audit", headers={"Authorization": "Bearer not-a-jwt"})
    assert bad_auth.status_code == 401
    assert bad_auth.json()["detail"] == "invalid_token"

    expired = create_access_token(uuid.uuid4(), expires_delta=timedelta(seconds=-10))
    exp_auth = await client.get("/me/audit", headers={"Authorization": f"Bearer {expired}"})
    assert exp_auth.status_code == 401
    assert exp_auth.json()["detail"] == "token_expired"


async def test_audit_empty_account(client: AsyncClient) -> None:
    """Newly registered user sees empty lists, zero counts, null sample and signed_prekey_id."""
    user = await _register(client, "audit_empty", display_name="Audit Empty")
    tokens = await _login(client, "audit_empty")

    res = await client.get(
        "/me/audit", headers={"Authorization": f"Bearer {tokens['access_token']}"}
    )
    assert res.status_code == 200, res.text
    body = res.json()

    assert set(body.keys()) == {
        "user",
        "identity",
        "prekeys",
        "conversations",
        "messages",
        "ciphertext_sample",
        "media",
        "sessions",
        "fields_that_do_not_exist",
        "generated_at",
    }
    assert set(body["user"].keys()) == {"user_id", "username", "display_name", "created_at"}
    assert body["user"]["user_id"] == user["user_id"]
    assert body["user"]["username"] == "audit_empty"
    assert body["user"]["display_name"] == "Audit Empty"

    assert body["identity"] == {"identity_key": None, "registration_id": None}
    assert body["prekeys"] == {
        "unused_one_time_count": 0,
        "signed_prekey_id": None,
        "signed_prekey_created_at": None,
    }
    assert body["conversations"] == []
    assert body["messages"] == []
    assert body["ciphertext_sample"] is None
    assert body["media"] == {"media_count": 0, "total_encrypted_bytes": 0}
    assert body["sessions"] == {"active_sign_ins": 1}
    assert body["fields_that_do_not_exist"] == [
        "plaintext",
        "private_keys",
        "file_keys",
        "plaintext_passwords",
    ]


async def test_audit_schema_isolation_and_no_secrets(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Cross-user chats never leak across callers and no secret values or keys appear."""
    alice = await _register(client, "audit_alice")
    bob = await _register(client, "audit_bob")
    carol = await _register(client, "audit_carol")

    alice_login = await _login(client, "audit_alice")
    bob_login = await _login(client, "audit_bob")
    carol_login = await _login(client, "audit_carol")

    alice_headers = {"Authorization": f"Bearer {alice_login['access_token']}"}
    bob_headers = {"Authorization": f"Bearer {bob_login['access_token']}"}
    carol_headers = {"Authorization": f"Bearer {carol_login['access_token']}"}

    # Create A-B and C-B conversations
    conv_ab = (
        await client.post("/conversations", json={"peer_id": bob["user_id"]}, headers=alice_headers)
    ).json()
    conv_cb = (
        await client.post("/conversations", json={"peer_id": bob["user_id"]}, headers=carol_headers)
    ).json()

    now = datetime.now(UTC)
    msg_ab_id = uuid.uuid4()
    msg_cb_id = uuid.uuid4()

    ab_bytes = bytes(range(100))
    cb_bytes = b"\xaa\xbb\xcc\xdd" * 10

    db_session.add_all(
        [
            Message(
                id=msg_ab_id,
                conversation_id=uuid.UUID(conv_ab["id"]),
                sender_id=uuid.UUID(alice["user_id"]),
                client_msg_id=uuid.uuid4(),
                current_version=1,
                status=MessageStatus.DELIVERED,
                created_at=now - timedelta(seconds=5),
                delivered_at=now - timedelta(seconds=4),
            ),
            Message(
                id=msg_cb_id,
                conversation_id=uuid.UUID(conv_cb["id"]),
                sender_id=uuid.UUID(carol["user_id"]),
                client_msg_id=uuid.uuid4(),
                current_version=1,
                status=MessageStatus.SENT,
                created_at=now,
            ),
        ]
    )
    await db_session.flush()
    db_session.add_all(
        [
            MessageVersion(
                id=uuid.uuid4(),
                message_id=msg_ab_id,
                version_no=1,
                ctype=3,
                ciphertext=ab_bytes,
                action=VersionAction.CREATE,
                actor_id=uuid.UUID(alice["user_id"]),
            ),
            MessageVersion(
                id=uuid.uuid4(),
                message_id=msg_cb_id,
                version_no=1,
                ctype=3,
                ciphertext=cb_bytes,
                action=VersionAction.CREATE,
                actor_id=uuid.UUID(carol["user_id"]),
            ),
        ]
    )
    await db_session.commit()

    # Alice's audit must exclude Carol completely
    res_a = await client.get("/me/audit", headers=alice_headers)
    assert res_a.status_code == 200
    body_a = res_a.json()
    text_a = res_a.text

    assert [c["id"] for c in body_a["conversations"]] == [conv_ab["id"]]
    assert body_a["conversations"][0]["peer_username"] == "audit_bob"
    assert [m["id"] for m in body_a["messages"]] == [str(msg_ab_id)]
    assert set(body_a["messages"][0].keys()) == {
        "id",
        "conversation_id",
        "created_at",
        "status",
        "delivered_at",
        "read_at",
        "version_count",
        "ciphertext_bytes",
        "sender_is_me",
    }
    assert body_a["messages"][0]["sender_is_me"] is True
    assert set(body_a["ciphertext_sample"].keys()) == {
        "message_id",
        "version_no",
        "ctype",
        "hex",
        "total_bytes",
    }
    assert body_a["ciphertext_sample"]["message_id"] == str(msg_ab_id)
    assert body_a["ciphertext_sample"]["hex"] == ab_bytes[:64].hex()
    assert body_a["ciphertext_sample"]["total_bytes"] == 100

    assert carol["user_id"] not in text_a
    assert "audit_carol" not in text_a
    assert conv_cb["id"] not in text_a
    assert str(msg_cb_id) not in text_a

    # Carol's audit must exclude Alice completely
    res_c = await client.get("/me/audit", headers=carol_headers)
    assert res_c.status_code == 200
    body_c = res_c.json()
    text_c = res_c.text

    assert [c["id"] for c in body_c["conversations"]] == [conv_cb["id"]]
    assert [m["id"] for m in body_c["messages"]] == [str(msg_cb_id)]
    assert alice["user_id"] not in text_c
    assert "audit_alice" not in text_c
    assert conv_ab["id"] not in text_c
    assert str(msg_ab_id) not in text_c

    # Bob sees both conversations and both messages (sender_is_me=False)
    res_b = await client.get("/me/audit", headers=bob_headers)
    assert res_b.status_code == 200
    body_b = res_b.json()
    assert len(body_b["conversations"]) == 2
    assert len(body_b["messages"]) == 2
    assert all(m["sender_is_me"] is False for m in body_b["messages"])

    # No secret values or forbidden field keys anywhere in Alice's response
    alice_user_row = (
        await db_session.execute(select(User).where(User.user_id == uuid.UUID(alice["user_id"])))
    ).scalar_one()
    refresh_claims = decode_token(alice_login["refresh_token"], expected_type="refresh")

    assert alice_user_row.password_hash not in text_a
    assert alice_login["refresh_token"] not in text_a
    assert alice_login["access_token"] not in text_a
    assert refresh_claims["jti"] not in text_a

    all_keys = _collect_object_keys(body_a)
    for forbidden in ("password_hash", "refresh", "jti", "private"):
        assert not any(forbidden in k.lower() for k in all_keys), f"Forbidden key found: {all_keys}"


async def test_audit_sizes_counts_sample_and_erased_messages(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Verify counts, version_count after edit, short sample hex, media, and erased exclusion."""
    alice = await _register(client, "audit_metrics_a")
    bob = await _register(client, "audit_metrics_b")
    alice_login = await _login(client, "audit_metrics_a")
    bob_login = await _login(client, "audit_metrics_b")

    alice_headers = {"Authorization": f"Bearer {alice_login['access_token']}"}
    bob_headers = {"Authorization": f"Bearer {bob_login['access_token']}"}

    # Upload 3 one-time prekeys for Alice, then Bob fetches bundle (consumes 1)
    put_res = await client.put(
        "/keys/bundle",
        json=_make_bundle(alice["user_id"], [1, 2, 3], signed_key_id=7),
        headers=alice_headers,
    )
    assert put_res.status_code == 200

    fetch_res = await client.get(f"/keys/bundle/{alice['user_id']}", headers=bob_headers)
    assert fetch_res.status_code == 200

    keys_count = (await client.get("/keys/count", headers=alice_headers)).json()
    assert keys_count["one_time_prekeys"] == 2

    conv = (
        await client.post("/conversations", json={"peer_id": bob["user_id"]}, headers=alice_headers)
    ).json()
    conv_id = uuid.UUID(conv["id"])
    alice_id = uuid.UUID(alice["user_id"])
    bob_id = uuid.UUID(bob["user_id"])

    now = datetime.now(UTC)
    # Message 1: edited (version 1 + version 2, 17 bytes short ciphertext)
    m1_id = uuid.uuid4()
    m1_v2_bytes = b"\x01\x02\x03" * 5 + b"\xfe\xff"  # 17 bytes < 64
    # Message 2: newer, erased/deleted (must NOT leak in ciphertext_sample or ciphertext_bytes)
    m2_id = uuid.uuid4()
    m2_secret_bytes = b"\xde\xad\xbe\xef" * 12

    db_session.add_all(
        [
            Message(
                id=m1_id,
                conversation_id=conv_id,
                sender_id=alice_id,
                client_msg_id=uuid.uuid4(),
                current_version=2,
                status=MessageStatus.DELIVERED,
                created_at=now - timedelta(seconds=10),
            ),
            Message(
                id=m2_id,
                conversation_id=conv_id,
                sender_id=bob_id,
                client_msg_id=uuid.uuid4(),
                current_version=2,
                status=MessageStatus.SENT,
                created_at=now,
            ),
        ]
    )
    await db_session.flush()
    db_session.add_all(
        [
            MessageVersion(
                id=uuid.uuid4(),
                message_id=m1_id,
                version_no=1,
                ctype=3,
                ciphertext=b"\x99" * 40,
                action=VersionAction.CREATE,
                actor_id=alice_id,
            ),
            MessageVersion(
                id=uuid.uuid4(),
                message_id=m1_id,
                version_no=2,
                ctype=1,
                ciphertext=m1_v2_bytes,
                action=VersionAction.EDIT,
                actor_id=alice_id,
            ),
            MessageVersion(
                id=uuid.uuid4(),
                message_id=m2_id,
                version_no=1,
                ctype=1,
                ciphertext=b"",
                action=VersionAction.CREATE,
                actor_id=bob_id,
                erased_at=now,
            ),
            MessageVersion(
                id=uuid.uuid4(),
                message_id=m2_id,
                version_no=2,
                ctype=1,
                ciphertext=m2_secret_bytes,
                action=VersionAction.DELETE,
                actor_id=bob_id,
                erased_at=now,
            ),
            Media(
                id=uuid.uuid4(),
                conversation_id=conv_id,
                message_id=m1_id,
                uploader_id=alice_id,
                storage_path="media/a1.bin",
                mime_type="application/octet-stream",
                size_bytes=1024,
                sha256=b"\x01" * 32,
            ),
            Media(
                id=uuid.uuid4(),
                conversation_id=conv_id,
                message_id=None,
                uploader_id=alice_id,
                storage_path="media/a2.bin",
                mime_type="application/octet-stream",
                size_bytes=512,
                sha256=b"\x02" * 32,
            ),
            Media(
                id=uuid.uuid4(),
                conversation_id=conv_id,
                message_id=None,
                uploader_id=bob_id,
                storage_path="media/b1.bin",
                mime_type="application/octet-stream",
                size_bytes=2048,
                sha256=b"\x03" * 32,
            ),
        ]
    )
    await db_session.commit()

    res = await client.get("/me/audit", headers=alice_headers)
    assert res.status_code == 200, res.text
    body = res.json()

    assert body["identity"]["registration_id"] == 4321
    assert body["identity"]["identity_key"] == base64.b64encode(b"\x05" + b"\x11" * 32).decode(
        "ascii"
    )
    assert body["prekeys"]["unused_one_time_count"] == keys_count["one_time_prekeys"] == 2
    assert body["prekeys"]["signed_prekey_id"] == 7
    assert body["prekeys"]["signed_prekey_created_at"] is not None

    assert len(body["conversations"]) == 1
    assert body["conversations"][0]["message_count"] == 2
    assert body["conversations"][0]["last_message_at"] is not None

    # Messages newest first: m2 (erased -> 0 bytes), then m1 (edited -> version_count=2, 17 bytes)
    assert [m["id"] for m in body["messages"]] == [str(m2_id), str(m1_id)]
    assert body["messages"][0]["ciphertext_bytes"] == 0
    assert body["messages"][0]["version_count"] == 2
    assert body["messages"][1]["ciphertext_bytes"] == len(m1_v2_bytes) == 17
    assert body["messages"][1]["version_count"] == 2

    # Erased m2 must be skipped; sample must come from non-erased m1 with shorter hex (17 bytes)
    assert body["ciphertext_sample"] == {
        "message_id": str(m1_id),
        "version_no": 2,
        "ctype": 1,
        "hex": m1_v2_bytes.hex(),
        "total_bytes": 17,
    }
    assert m2_secret_bytes.hex() not in res.text

    # Media reflects only Alice's uploads
    assert body["media"] == {"media_count": 2, "total_encrypted_bytes": 1536}

    # Now erase m1 as well and confirm sample becomes null
    m1_v2_row = (
        await db_session.execute(
            select(MessageVersion).where(
                MessageVersion.message_id == m1_id,
                MessageVersion.version_no == 2,
            )
        )
    ).scalar_one()
    m1_v2_row.erased_at = now
    await db_session.commit()

    res_after_erase = await client.get("/me/audit", headers=alice_headers)
    assert res_after_erase.status_code == 200
    body_after_erase = res_after_erase.json()
    assert body_after_erase["ciphertext_sample"] is None
    assert all(m["ciphertext_bytes"] == 0 for m in body_after_erase["messages"])

    # Also validate Conversation row lookup matches expected count
    conv_row = (
        await db_session.execute(select(Conversation).where(Conversation.id == conv_id))
    ).scalar_one()
    assert conv_row.id == conv_id


async def test_audit_active_sign_ins_tracks_login_and_logout(client: AsyncClient) -> None:
    """active_sign_ins increases on second login and drops on logout."""
    await _register(client, "audit_sessions")
    login1 = await _login(client, "audit_sessions")
    headers = {"Authorization": f"Bearer {login1['access_token']}"}

    r1 = await client.get("/me/audit", headers=headers)
    assert r1.status_code == 200
    assert r1.json()["sessions"]["active_sign_ins"] == 1

    login2 = await _login(client, "audit_sessions")
    r2 = await client.get("/me/audit", headers=headers)
    assert r2.status_code == 200
    assert r2.json()["sessions"]["active_sign_ins"] == 2

    logout_res = await client.post("/auth/logout", json={"refresh_token": login2["refresh_token"]})
    assert logout_res.status_code == 204

    r3 = await client.get("/me/audit", headers=headers)
    assert r3.status_code == 200
    assert r3.json()["sessions"]["active_sign_ins"] == 1


async def test_audit_rate_limit(client: AsyncClient) -> None:
    """GET /me/audit enforces rate_limit_audit_count and returns 429 with Retry-After."""
    settings = get_settings()
    prev_enabled = settings.rate_limit_enabled
    prev_count = settings.rate_limit_audit_count
    limiter.clear()
    settings.rate_limit_enabled = True
    settings.rate_limit_audit_count = 3
    try:
        await _register(client, "audit_rl_a")
        await _register(client, "audit_rl_b")
        tok_a = (await _login(client, "audit_rl_a"))["access_token"]
        tok_b = (await _login(client, "audit_rl_b"))["access_token"]

        for _ in range(3):
            ok_res = await client.get("/me/audit", headers={"Authorization": f"Bearer {tok_a}"})
            assert ok_res.status_code == 200

        blocked = await client.get("/me/audit", headers={"Authorization": f"Bearer {tok_a}"})
        assert blocked.status_code == 429
        assert blocked.json() == {"detail": "rate_limited"}
        assert "Retry-After" in blocked.headers
        assert int(blocked.headers["Retry-After"]) >= 1

        # Second user has an independent bucket
        other_res = await client.get("/me/audit", headers={"Authorization": f"Bearer {tok_b}"})
        assert other_res.status_code == 200
    finally:
        limiter.clear()
        settings.rate_limit_audit_count = prev_count
        settings.rate_limit_enabled = prev_enabled
