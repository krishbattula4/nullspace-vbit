"""Tests for P8.7 security hardening (rate limits, CORS, headers, sizes, WS checks)."""
import base64
import logging
import uuid
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta

import pytest
from httpx import AsyncClient
from pydantic import ValidationError
from sqlalchemy import func, select
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import app.api.ws as ws_module
from app.core.config import Settings, get_settings
from app.core.db import get_session_factory
from app.core.ratelimit import limiter
from app.core.tokens import create_access_token
from app.models.message import Message
from app.ws.registry import ConnectionRegistry, registry
from tests.helpers import wait_until


@pytest.fixture
def enable_rate_limits() -> Iterator[dict]:
    """Enable rate limiting with an injectable fake monotonic clock and restore afterwards."""
    settings = get_settings()
    prev_enabled = settings.rate_limit_enabled
    prev_clock = limiter.clock
    clock_state = {"now": 10_000.0}

    def fake_clock() -> float:
        return clock_state["now"]

    def advance(seconds: float) -> None:
        clock_state["now"] += seconds

    limiter.clear()
    limiter.clock = fake_clock
    settings.rate_limit_enabled = True
    try:
        yield {"advance": advance, "now": fake_clock, "settings": settings}
    finally:
        limiter.clear()
        limiter.clock = prev_clock
        settings.rate_limit_enabled = prev_enabled


async def _register(client: AsyncClient, username: str, password: str = "ValidPass123!") -> str:
    res = await client.post(
        "/auth/register",
        json={"username": username, "password": password, "display_name": username},
    )
    assert res.status_code == 201, res.text
    return res.json()["user_id"]


async def _login(client: AsyncClient, username: str, password: str = "ValidPass123!") -> dict:
    res = await client.post("/auth/login", json={"username": username, "password": password})
    assert res.status_code == 200, res.text
    return res.json()


async def test_login_ip_and_username_lockout_and_enumeration_parity(
    client: AsyncClient,
    enable_rate_limits: dict,
) -> None:
    """b. Login IP limit, per-username failed-login lockout, reset on success, no enumeration."""
    settings: Settings = enable_rate_limits["settings"]
    advance = enable_rate_limits["advance"]
    prev_proxy = settings.trusted_proxy_count
    settings.trusted_proxy_count = 1
    try:
        await _register(client, "victim_user", "CorrectPass123!")
        await _register(client, "other_user", "OtherPass123!")

        # 1. Per-IP limit (10 per 60s): 10 attempts pass/401, 11th from same IP -> 429
        for i in range(10):
            r = await client.post(
                "/auth/login",
                json={"username": f"ip_probe_{i}", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "198.51.100.1"},
            )
            assert r.status_code == 401
            assert r.json() == {"detail": "invalid_credentials"}

        blocked_ip = await client.post(
            "/auth/login",
            json={"username": "victim_user", "password": "CorrectPass123!"},
            headers={"X-Forwarded-For": "198.51.100.1"},
        )
        assert blocked_ip.status_code == 429
        assert blocked_ip.json() == {"detail": "rate_limited"}
        assert int(blocked_ip.headers["Retry-After"]) >= 1

        # Another IP is unaffected
        ok_other_ip = await client.post(
            "/auth/login",
            json={"username": "other_user", "password": "OtherPass123!"},
            headers={"X-Forwarded-For": "198.51.100.2"},
        )
        assert ok_other_ip.status_code == 200

        # 2. Per-username failed-login lockout (10 failures across distinct IPs)
        unknown_401_body: bytes | None = None
        real_401_body: bytes | None = None
        for i in range(10):
            r_real = await client.post(
                "/auth/login",
                json={"username": "victim_user", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": f"203.0.113.{10 + i}"},
            )
            assert r_real.status_code == 401
            real_401_body = r_real.content

            r_unk = await client.post(
                "/auth/login",
                json={"username": "no_such_account", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": f"203.0.113.{30 + i}"},
            )
            assert r_unk.status_code == 401
            unknown_401_body = r_unk.content

        assert real_401_body == unknown_401_body == b'{"detail":"invalid_credentials"}'

        # 11th attempt on victim_user is 429 EVEN with the right password
        locked_real = await client.post(
            "/auth/login",
            json={"username": "victim_user", "password": "CorrectPass123!"},
            headers={"X-Forwarded-For": "203.0.113.99"},
        )
        locked_unknown = await client.post(
            "/auth/login",
            json={"username": "no_such_account", "password": "CorrectPass123!"},
            headers={"X-Forwarded-For": "203.0.113.100"},
        )
        assert locked_real.status_code == 429
        assert locked_unknown.status_code == 429
        assert locked_real.content == locked_unknown.content == b'{"detail":"rate_limited"}'
        assert int(locked_real.headers["Retry-After"]) >= 1

        # Other username still works
        other_ok = await client.post(
            "/auth/login",
            json={"username": "other_user", "password": "OtherPass123!"},
            headers={"X-Forwarded-For": "203.0.113.101"},
        )
        assert other_ok.status_code == 200

        # 3. Successful login resets failure count
        for i in range(5):
            r = await client.post(
                "/auth/login",
                json={"username": "other_user", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": f"203.0.113.{110 + i}"},
            )
            assert r.status_code == 401
        assert (
            await client.post(
                "/auth/login",
                json={"username": "other_user", "password": "OtherPass123!"},
                headers={"X-Forwarded-For": "203.0.113.120"},
            )
        ).status_code == 200
        # Can fail 10 more times before lockout because success cleared the 5 prior failures
        for i in range(10):
            r = await client.post(
                "/auth/login",
                json={"username": "other_user", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": f"203.0.113.{130 + i}"},
            )
            assert r.status_code == 401
        assert (
            await client.post(
                "/auth/login",
                json={"username": "other_user", "password": "OtherPass123!"},
                headers={"X-Forwarded-For": "203.0.113.150"},
            )
        ).status_code == 429

        # Advancing clock past 900s unlocks victim_user
        advance(901.0)
        unlocked = await client.post(
            "/auth/login",
            json={"username": "victim_user", "password": "CorrectPass123!"},
            headers={"X-Forwarded-For": "203.0.113.99"},
        )
        assert unlocked.status_code == 200
    finally:
        settings.trusted_proxy_count = prev_proxy


async def test_register_and_refresh_limits_configurable(
    client: AsyncClient,
    enable_rate_limits: dict,
) -> None:
    """c. 21st registration in an hour gets 429; refresh limit works; both configurable."""
    settings: Settings = enable_rate_limits["settings"]
    advance = enable_rate_limits["advance"]
    prev_reg_count = settings.rate_limit_register_count
    prev_ref_count = settings.rate_limit_refresh_count
    try:
        # 20 registrations succeed, 21st returns 429
        for i in range(20):
            res = await client.post(
                "/auth/register",
                json={"username": f"reg_lim_{i}", "password": "ValidPassword123!"},
            )
            assert res.status_code == 201
        blocked_reg = await client.post(
            "/auth/register",
            json={"username": "reg_lim_20", "password": "ValidPassword123!"},
        )
        assert blocked_reg.status_code == 429
        assert blocked_reg.json() == {"detail": "rate_limited"}
        assert int(blocked_reg.headers["Retry-After"]) >= 1

        # Changing register limit through settings takes effect immediately
        settings.rate_limit_register_count = 21
        allowed_after_bump = await client.post(
            "/auth/register",
            json={"username": "reg_lim_20", "password": "ValidPassword123!"},
        )
        assert allowed_after_bump.status_code == 201

        # Configure refresh limit to 3 to test refresh rate limiting cleanly
        settings.rate_limit_refresh_count = 3
        tokens = await _login(client, "reg_lim_0", "ValidPassword123!")
        refresh_tok = tokens["refresh_token"]
        for _ in range(3):
            r = await client.post("/auth/refresh", json={"refresh_token": refresh_tok})
            assert r.status_code == 200
            refresh_tok = r.json()["refresh_token"]

        blocked_ref = await client.post("/auth/refresh", json={"refresh_token": refresh_tok})
        assert blocked_ref.status_code == 429
        assert blocked_ref.json() == {"detail": "rate_limited"}
        assert int(blocked_ref.headers["Retry-After"]) >= 1

        advance(61.0)
        ok_ref = await client.post("/auth/refresh", json={"refresh_token": refresh_tok})
        assert ok_ref.status_code == 200
    finally:
        settings.rate_limit_register_count = prev_reg_count
        settings.rate_limit_refresh_count = prev_ref_count


async def test_users_search_and_bundle_limits(
    client: AsyncClient,
    enable_rate_limits: dict,
) -> None:
    """d. /users/search per-user limit; /keys/bundle per-target & per-user limits."""
    settings: Settings = enable_rate_limits["settings"]
    prev_search_count = settings.rate_limit_search_count
    try:
        u1 = await _register(client, "search_u1")
        u2 = await _register(client, "search_u2")
        target_a = await _register(client, "bundle_target_a")
        target_b = await _register(client, "bundle_target_b")

        tok1 = (await _login(client, "search_u1"))["access_token"]
        tok2 = (await _login(client, "search_u2"))["access_token"]
        assert u1 != u2

        # Upload bundles for both targets so /keys/bundle returns 200
        for uid, uname in ((target_a, "bundle_target_a"), (target_b, "bundle_target_b")):
            t_tok = (await _login(client, uname))["access_token"]
            bundle_payload = {
                "userId": uid,
                "registrationId": 1234,
                "identityKey": base64.b64encode(b"\x05" + b"\x01" * 32).decode("ascii"),
                "signedPreKey": {
                    "keyId": 1,
                    "publicKey": base64.b64encode(b"\x05" + b"\x02" * 32).decode("ascii"),
                    "signature": base64.b64encode(b"\x03" * 64).decode("ascii"),
                },
                "oneTimePreKeys": [],
                "createdAt": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            put_res = await client.put(
                "/keys/bundle",
                json=bundle_payload,
                headers={"Authorization": f"Bearer {t_tok}"},
            )
            assert put_res.status_code == 200

        # /users/search per-user limit (test with configured limit=5)
        settings.rate_limit_search_count = 5
        for _ in range(5):
            r = await client.get(
                "/users/search?q=bundle",
                headers={"Authorization": f"Bearer {tok1}"},
            )
            assert r.status_code == 200
        assert (
            await client.get(
                "/users/search?q=bundle",
                headers={"Authorization": f"Bearer {tok1}"},
            )
        ).status_code == 429
        # Second user unaffected
        assert (
            await client.get(
                "/users/search?q=bundle",
                headers={"Authorization": f"Bearer {tok2}"},
            )
        ).status_code == 200

        # /keys/bundle/{user_id}: 10 per target per 3600s
        for _ in range(10):
            r = await client.get(
                f"/keys/bundle/{target_a}",
                headers={"Authorization": f"Bearer {tok1}"},
            )
            assert r.status_code == 200
        # 11th fetch of target_a -> 429
        blocked_target = await client.get(
            f"/keys/bundle/{target_a}",
            headers={"Authorization": f"Bearer {tok1}"},
        )
        assert blocked_target.status_code == 429
        assert blocked_target.json() == {"detail": "rate_limited"}

        # Fetching target_b as u1 still works
        assert (
            await client.get(
                f"/keys/bundle/{target_b}",
                headers={"Authorization": f"Bearer {tok1}"},
            )
        ).status_code == 200

        # Fetching target_a as u2 still works
        assert (
            await client.get(
                f"/keys/bundle/{target_a}",
                headers={"Authorization": f"Bearer {tok2}"},
            )
        ).status_code == 200
    finally:
        settings.rate_limit_search_count = prev_search_count


def test_websocket_message_rate_limit(enable_rate_limits: dict) -> None:
    """e. 31st MESSAGE in 10s gets ERROR rate_limited, stores nothing, keeps socket open."""
    advance = enable_rate_limits["advance"]
    from app.main import app

    with TestClient(app) as sync_client:
        reg_a = sync_client.post(
            "/auth/register",
            json={"username": "ws_rl_alice", "password": "ValidPassword123!"},
        )
        reg_b = sync_client.post(
            "/auth/register",
            json={"username": "ws_rl_bob", "password": "ValidPassword123!"},
        )
        assert reg_a.status_code == 201 and reg_b.status_code == 201
        bob_id = reg_b.json()["user_id"]

        tok_a = sync_client.post(
            "/auth/login",
            json={"username": "ws_rl_alice", "password": "ValidPassword123!"},
        ).json()["access_token"]

        conv_res = sync_client.post(
            "/conversations",
            json={"peer_id": bob_id},
            headers={"Authorization": f"Bearer {tok_a}"},
        )
        assert conv_res.status_code == 201
        conv_id = conv_res.json()["id"]

        body_b64 = base64.b64encode(b"ciphertext-payload").decode("ascii")

        with sync_client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": tok_a})
            assert ws.receive_json()["type"] == "AUTH_OK"

            for _ in range(30):
                cmsg_id = str(uuid.uuid4())
                ws.send_json(
                    {
                        "v": 1,
                        "type": "MESSAGE",
                        "client_msg_id": cmsg_id,
                        "conversation_id": conv_id,
                        "ctype": 1,
                        "body": body_b64,
                    }
                )
                ack = ws.receive_json()
                assert ack["type"] == "ACK"
                assert ack["client_msg_id"] == cmsg_id

            # 31st MESSAGE within 10s -> ERROR rate_limited with matching client_msg_id
            blocked_id = str(uuid.uuid4())
            ws.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "client_msg_id": blocked_id,
                    "conversation_id": conv_id,
                    "ctype": 1,
                    "body": body_b64,
                }
            )
            err = ws.receive_json()
            assert err["type"] == "ERROR"
            assert err["code"] == "rate_limited"
            assert err["client_msg_id"] == blocked_id

            # Socket stays open and still answers PING
            ws.send_json({"type": "PING"})
            assert ws.receive_json() == {"type": "PONG"}

            # Advance past 10s window -> MESSAGE succeeds again
            advance(11.0)
            ok_id = str(uuid.uuid4())
            ws.send_json(
                {
                    "v": 1,
                    "type": "MESSAGE",
                    "client_msg_id": ok_id,
                    "conversation_id": conv_id,
                    "ctype": 1,
                    "body": body_b64,
                }
            )
            ack2 = ws.receive_json()
            assert ack2["type"] == "ACK"
            assert ack2["client_msg_id"] == ok_id

        # Verify exactly 31 messages were stored (the rate-limited 31st frame stored nothing)
        import asyncio

        async def _count_msgs() -> int:
            async with get_session_factory()() as db:
                return int(
                    (await db.execute(select(func.count()).select_from(Message))).scalar_one()
                )

        assert asyncio.run(_count_msgs()) == 31


async def test_disabled_rate_limit_allows_all_requests(client: AsyncClient) -> None:
    """f. With rate_limit_enabled=False, more than limit attempts never return 429."""
    assert get_settings().rate_limit_enabled is False
    for i in range(15):
        r = await client.post(
            "/auth/login",
            json={"username": f"disabled_rl_{i}", "password": "WrongPassword1!"},
        )
        assert r.status_code == 401


async def test_cors_preflight_and_wildcard_validator(client: AsyncClient) -> None:
    """g. CORS preflight rules and Settings refusing '*' outside development/test."""
    allowed_origin = get_settings().cors_origin_list[0]
    pre_ok = await client.options(
        "/auth/login",
        headers={
            "Origin": allowed_origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Authorization, Content-Type",
        },
    )
    assert pre_ok.status_code == 200
    assert pre_ok.headers["access-control-allow-origin"] == allowed_origin
    methods = {m.strip() for m in pre_ok.headers["access-control-allow-methods"].split(",")}
    assert {"GET", "POST", "PUT", "DELETE", "OPTIONS"}.issubset(methods)
    allow_headers = {
        h.strip().lower() for h in pre_ok.headers["access-control-allow-headers"].split(",")
    }
    assert {"authorization", "content-type"}.issubset(allow_headers)
    assert "access-control-allow-credentials" not in pre_ok.headers

    pre_bad = await client.options(
        "/auth/login",
        headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert "access-control-allow-origin" not in pre_bad.headers

    with pytest.raises(ValidationError, match="cors_origins must not contain '\\*'"):
        Settings(app_env="production", jwt_secret="a" * 32, cors_origins="*")
    with pytest.raises(ValidationError, match="cors_origins must not contain '\\*'"):
        Settings(
            app_env="staging",
            jwt_secret="a" * 32,
            cors_origins="https://app.example,*",
        )
    # Allowed in development and test
    assert Settings(app_env="development", cors_origins="*").cors_origin_list == ["*"]
    assert Settings(app_env="test", cors_origins="*").cors_origin_list == ["*"]


async def test_security_headers_and_conditional_csp_hsts(client: AsyncClient) -> None:
    """h. Security headers on 200/404/401, path-scoped no-store, HSTS & /docs CSP."""
    settings = get_settings()
    prev_hsts = settings.enable_hsts
    prev_env = settings.app_env
    try:
        # 1. Normal 200 (/health) -> headers present, no no-store, no HSTS when disabled
        res_200 = await client.get("/health")
        assert res_200.status_code == 200
        for res in (res_200, await client.get("/does-not-exist"), await client.get("/auth/me")):
            assert res.headers["x-content-type-options"] == "nosniff"
            assert res.headers["x-frame-options"] == "DENY"
            assert res.headers["referrer-policy"] == "no-referrer"
            assert res.headers["permissions-policy"] == "camera=(), microphone=(), geolocation=()"
            assert res.headers["cross-origin-resource-policy"] == "same-site"
            assert res.headers["content-security-policy"] == (
                "default-src 'none'; frame-ancestors 'none'"
            )
            assert "strict-transport-security" not in res.headers

        assert "cache-control" not in res_200.headers

        # 2. Cache-Control: no-store on /auth/*, /keys/*, /conversations/*, /users/*
        await _register(client, "hdr_user")
        tok = (await _login(client, "hdr_user"))["access_token"]
        auth_hdr = {"Authorization": f"Bearer {tok}"}
        for path in ("/auth/me", "/keys/count", "/conversations", "/users/search?q=hdr"):
            r = await client.get(path, headers=auth_hdr)
            assert r.headers.get("cache-control") == "no-store", path

        # 3. HSTS only when enabled
        settings.enable_hsts = True
        res_hsts = await client.get("/health")
        assert (
            res_hsts.headers["strict-transport-security"]
            == "max-age=31536000; includeSubDomains"
        )

        # 4. CSP absent on /docs, /redoc, /openapi.json ONLY when app_env == development
        settings.app_env = "test"
        assert "content-security-policy" in (await client.get("/docs")).headers

        settings.app_env = "development"
        for doc_path in ("/docs", "/redoc", "/openapi.json"):
            doc_res = await client.get(doc_path)
            assert "content-security-policy" not in doc_res.headers
        assert "content-security-policy" in (await client.get("/health")).headers
    finally:
        settings.enable_hsts = prev_hsts
        settings.app_env = prev_env


async def test_request_body_size_limits(client: AsyncClient) -> None:
    """i. Content-Length > limit and streaming > limit return 413; 200-OTPK bundle passes."""
    # 1. 17 KiB body to /auth/login -> 413 before parsing
    oversized = b'{"username":"a","password":"' + (b"x" * (17 * 1024)) + b'"}'
    res_cl = await client.post(
        "/auth/login",
        content=oversized,
        headers={"Content-Type": "application/json"},
    )
    assert res_cl.status_code == 413
    assert res_cl.json() == {"detail": "payload_too_large"}

    # 2. Streaming body without Content-Length exceeding 16 KiB -> 413
    async def stream_chunks() -> AsyncIterator[bytes]:
        yield b'{"username":"a","password":"'
        for _ in range(18):
            yield b"y" * 1024
        yield b'"}'

    req = client.build_request(
        "POST",
        "/auth/login",
        content=stream_chunks(),
        headers={"Content-Type": "application/json"},
    )
    assert "content-length" not in req.headers
    res_stream = await client.send(req)
    assert res_stream.status_code == 413
    assert res_stream.json() == {"detail": "payload_too_large"}

    # 3. Normal body passes
    uid = await _register(client, "body_lim_user")
    tok = (await _login(client, "body_lim_user"))["access_token"]

    # 4. Legitimate 200-prekey bundle fits under /keys/* 256 KiB limit
    otpk_pub = base64.b64encode(b"\x05" + b"\x04" * 32).decode("ascii")
    bundle_200 = {
        "userId": uid,
        "registrationId": 4321,
        "identityKey": base64.b64encode(b"\x05" + b"\x01" * 32).decode("ascii"),
        "signedPreKey": {
            "keyId": 1,
            "publicKey": base64.b64encode(b"\x05" + b"\x02" * 32).decode("ascii"),
            "signature": base64.b64encode(b"\x03" * 64).decode("ascii"),
        },
        "oneTimePreKeys": [{"keyId": i + 1, "publicKey": otpk_pub} for i in range(200)],
        "createdAt": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    res_keys = await client.put(
        "/keys/bundle",
        json=bundle_200,
        headers={"Authorization": f"Bearer {tok}"},
    )
    assert res_keys.status_code == 200, res_keys.text

    # Oversized /keys/bundle (> 256 KiB) -> 413
    res_keys_big = await client.put(
        "/keys/bundle",
        content=b"x" * (257 * 1024),
        headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"},
    )
    assert res_keys_big.status_code == 413
    assert res_keys_big.json() == {"detail": "payload_too_large"}


def test_websocket_origin_enforcement() -> None:
    """j. Disallowed Origin is refused before accept; allowed and missing Origins connect."""
    from app.main import app

    allowed_origin = get_settings().cors_origin_list[0]
    with TestClient(app) as sync_client:
        reg = sync_client.post(
            "/auth/register",
            json={"username": "ws_origin_user", "password": "ValidPassword123!"},
        )
        assert reg.status_code == 201
        tok = sync_client.post(
            "/auth/login",
            json={"username": "ws_origin_user", "password": "ValidPassword123!"},
        ).json()["access_token"]

        # Disallowed Origin refused before accept
        with pytest.raises(WebSocketDisconnect):
            with sync_client.websocket_connect(
                "/ws", headers={"Origin": "https://evil.example"}
            ):
                pass

        # Allowed Origin connects
        with sync_client.websocket_connect("/ws", headers={"Origin": allowed_origin}) as ws:
            ws.send_json({"type": "AUTH", "token": tok})
            assert ws.receive_json()["type"] == "AUTH_OK"

        # Missing Origin connects
        with sync_client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "AUTH", "token": tok})
            assert ws.receive_json()["type"] == "AUTH_OK"


def test_websocket_token_expiry_enforcement(monkeypatch: pytest.MonkeyPatch) -> None:
    """k. Open WS stays alive within grace, closes with 4401 token_expired past grace."""
    from app.main import app

    settings = get_settings()
    prev_enforce = settings.ws_enforce_token_expiry
    prev_grace = settings.ws_token_grace_seconds

    base_now = datetime.now(UTC).timestamp()
    clock_now = [base_now]
    monkeypatch.setattr(ws_module, "current_time", lambda: clock_now[0])
    monkeypatch.setattr(ws_module, "HEARTBEAT_INTERVAL_SECONDS", 0.03)

    try:
        with TestClient(app) as sync_client:
            reg = sync_client.post(
                "/auth/register",
                json={"username": "ws_exp_user", "password": "ValidPassword123!"},
            )
            assert reg.status_code == 201
            uid = reg.json()["user_id"]

            # 1. Token expiring in 120s with 60s grace
            token_exp_120 = create_access_token(uid, expires_delta=timedelta(seconds=120))
            with sync_client.websocket_connect("/ws") as ws:
                ws.send_json({"type": "AUTH", "token": token_exp_120})
                assert ws.receive_json()["type"] == "AUTH_OK"

                # Within grace (exp + 30s): stays open and answers PING
                clock_now[0] = base_now + 150
                ws.send_json({"type": "PING"})
                assert ws.receive_json() == {"type": "PONG"}

                # Past grace (exp + 61s): heartbeat closes with 4401 token_expired
                clock_now[0] = base_now + 181
                with pytest.raises(WebSocketDisconnect) as exc_info:
                    while True:
                        msg = ws.receive_json()
                        if msg.get("type") == "PING":
                            ws.send_json({"type": "PONG"})
                assert exc_info.value.code == 4401
                assert exc_info.value.reason == "token_expired"

            assert wait_until(lambda: len(registry.get(uid)) == 0)

            # 2. With ws_enforce_token_expiry=False, socket stays open past exp + grace
            settings.ws_enforce_token_expiry = False
            clock_now[0] = base_now
            token_exp_30 = create_access_token(uid, expires_delta=timedelta(seconds=30))
            with sync_client.websocket_connect("/ws") as ws:
                ws.send_json({"type": "AUTH", "token": token_exp_30})
                assert ws.receive_json()["type"] == "AUTH_OK"

                clock_now[0] = base_now + 500
                ws.send_json({"type": "PING"})
                assert ws.receive_json() == {"type": "PONG"}

            # 3. Also test frame-receive path directly (long heartbeat interval)
            settings.ws_enforce_token_expiry = True
            monkeypatch.setattr(ws_module, "HEARTBEAT_INTERVAL_SECONDS", 60.0)
            clock_now[0] = base_now
            token_exp_30b = create_access_token(uid, expires_delta=timedelta(seconds=30))
            with sync_client.websocket_connect("/ws") as ws:
                ws.send_json({"type": "AUTH", "token": token_exp_30b})
                assert ws.receive_json()["type"] == "AUTH_OK"

                clock_now[0] = base_now + 91
                ws.send_json({"type": "PING"})
                with pytest.raises(WebSocketDisconnect) as exc_frame:
                    ws.receive_json()
                assert exc_frame.value.code == 4401
                assert exc_frame.value.reason == "token_expired"
            assert wait_until(lambda: len(registry.get(uid)) == 0)
    finally:
        settings.ws_enforce_token_expiry = prev_enforce
        settings.ws_token_grace_seconds = prev_grace


def test_refresh_reuse_closes_user_sockets_only() -> None:
    """l. Refresh reuse closes victim's open sockets (4401 session_revoked), leaves others open."""
    from app.main import app

    assert get_settings().refresh_reuse_grace_seconds == 0

    with TestClient(app) as sync_client:
        u1 = sync_client.post(
            "/auth/register",
            json={"username": "reuse_ws_u1", "password": "ValidPassword123!"},
        ).json()["user_id"]
        sync_client.post(
            "/auth/register",
            json={"username": "reuse_ws_u2", "password": "ValidPassword123!"},
        )

        login1 = sync_client.post(
            "/auth/login",
            json={"username": "reuse_ws_u1", "password": "ValidPassword123!"},
        ).json()
        login2 = sync_client.post(
            "/auth/login",
            json={"username": "reuse_ws_u2", "password": "ValidPassword123!"},
        ).json()

        with (
            sync_client.websocket_connect("/ws") as ws1,
            sync_client.websocket_connect("/ws") as ws2,
        ):
            ws1.send_json({"type": "AUTH", "token": login1["access_token"]})
            assert ws1.receive_json()["type"] == "AUTH_OK"

            ws2.send_json({"type": "AUTH", "token": login2["access_token"]})
            assert ws2.receive_json()["type"] == "AUTH_OK"

            # Rotate u1's refresh token, then replay the old one (reuse detected)
            rot = sync_client.post("/auth/refresh", json={"refresh_token": login1["refresh_token"]})
            assert rot.status_code == 200
            reuse = sync_client.post(
                "/auth/refresh", json={"refresh_token": login1["refresh_token"]}
            )
            assert reuse.status_code == 401
            assert reuse.json() == {"detail": "refresh_reuse_detected"}

            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws1.receive_json()
            assert exc_info.value.code == 4401
            assert exc_info.value.reason == "session_revoked"
            assert wait_until(lambda: len(registry.get(u1)) == 0)

            # Second user's socket remains open and responsive
            ws2.send_json({"type": "PING"})
            assert ws2.receive_json() == {"type": "PONG"}


async def test_registry_close_user_tolerates_closed_and_unknown() -> None:
    """m. registry.close_user tolerates already-closed sockets and unknown users."""
    reg = ConnectionRegistry()
    uid = uuid.uuid4()

    class _AlreadyClosedSocket:
        async def close(self, code: int = 1000, reason: str = "") -> None:
            raise RuntimeError("socket already closed")

    bad_ws = _AlreadyClosedSocket()
    reg.add(uid, bad_ws)  # type: ignore[arg-type]

    closed = await reg.close_user(uid, code=4401, reason="session_revoked")
    assert closed == 0
    assert reg.get(uid) == []

    # Unknown user and invalid UUID string never raise
    assert await reg.close_user(uuid.uuid4(), 4401, "session_revoked") == 0
    assert await reg.close_user("not-a-uuid", 4401, "session_revoked") == 0


async def test_hardening_logs_never_leak_tokens_or_passwords(
    client: AsyncClient,
    enable_rate_limits: dict,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """n. No log line produced across hardening paths contains a token or password."""
    caplog.set_level(logging.DEBUG)
    password = "SuperSecretHardeningPassword99!"
    await _register(client, "log_audit_user", password)
    tokens = await _login(client, "log_audit_user", password)
    acc = tokens["access_token"]
    ref = tokens["refresh_token"]

    # Trigger failed login lockout
    for _ in range(11):
        await client.post(
            "/auth/login",
            json={"username": "log_audit_user", "password": password + "wrong"},
        )

    # Trigger 413 body limit
    await client.post(
        "/auth/login",
        content=b'{"username":"x","password":"' + b"z" * (17 * 1024) + b'"}',
        headers={"Content-Type": "application/json"},
    )

    # Trigger refresh reuse revocation (closing user sockets path)
    r_ok = await client.post("/auth/refresh", json={"refresh_token": ref})
    assert r_ok.status_code == 200
    ref2 = r_ok.json()["refresh_token"]
    await client.post("/auth/refresh", json={"refresh_token": ref})

    for secret in (password, acc, ref, ref2):
        for rec in caplog.records:
            assert secret not in rec.message
        assert secret not in caplog.text


async def test_429_retry_after_is_readable_by_the_browser_app(
    client: AsyncClient, enable_rate_limits: dict
) -> None:
    """Without Access-Control-Expose-Headers a page on another origin reads Retry-After as null."""
    origin = get_settings().cors_origin_list[0]
    body = {"username": "nobody_here", "password": "wrong-password-1"}
    for _ in range(get_settings().rate_limit_login_ip_count + 1):
        response = await client.post("/auth/login", json=body, headers={"Origin": origin})

    assert response.status_code == 429
    assert int(response.headers["retry-after"]) >= 1
    assert response.headers["access-control-allow-origin"] == origin
    exposed = response.headers.get("access-control-expose-headers", "")
    assert "retry-after" in exposed.lower()
