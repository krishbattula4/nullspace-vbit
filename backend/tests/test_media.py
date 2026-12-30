"""Comprehensive functional, security, concurrency, cleanup, and migration tests for P6.2."""
from __future__ import annotations

import asyncio
import errno
import hashlib
import logging
import os
import sqlite3
import subprocess
import sys
import threading
import uuid
from collections.abc import AsyncIterator, Iterator
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Self

import pytest
from httpx import AsyncClient
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.testclient import TestClient

import app.api.media as media_api
import app.core.media_storage as media_storage
import app.media_cleanup as media_cleanup
from app.core.config import Settings, get_settings
from app.core.db import get_session_factory
from app.core.ratelimit import limiter
from app.core.tokens import create_access_token, create_refresh_token
from app.main import app
from app.media_cleanup import delete_expired_media, media_cleanup_loop
from app.models.media import Media


@pytest.fixture(autouse=True)
def isolated_media_dir(tmp_path: Path) -> Iterator[Path]:
    """Give every test its own temporary media directory and restore Settings afterwards."""
    settings = get_settings()
    prev_dir = settings.media_dir
    media_root = tmp_path / "media_store"
    settings.media_dir = str(media_root)
    try:
        yield media_root
    finally:
        settings.media_dir = prev_dir


@pytest.fixture
def enable_media_rate_limit() -> Iterator[dict[str, Any]]:
    """Enable rate limiting with an injectable monotonic clock for media tests."""
    settings = get_settings()
    prev_enabled = settings.rate_limit_enabled
    prev_count = settings.rate_limit_media_upload_count
    prev_window = settings.rate_limit_media_upload_window
    prev_clock = limiter.clock
    clock_state = {"now": 50_000.0}

    def fake_clock() -> float:
        return clock_state["now"]

    def advance(seconds: float) -> None:
        clock_state["now"] += seconds

    limiter.clear()
    limiter.clock = fake_clock
    settings.rate_limit_enabled = True
    try:
        yield {"advance": advance, "settings": settings}
    finally:
        limiter.clear()
        limiter.clock = prev_clock
        settings.rate_limit_enabled = prev_enabled
        settings.rate_limit_media_upload_count = prev_count
        settings.rate_limit_media_upload_window = prev_window


async def _register_and_login(
    client: AsyncClient,
    prefix: str,
    password: str = "ValidPassword123!",
) -> tuple[str, str, dict[str, str]]:
    username = f"{prefix}_{uuid.uuid4().hex[:8]}"
    reg = await client.post(
        "/auth/register",
        json={"username": username, "password": password, "display_name": username},
    )
    assert reg.status_code == 201, reg.text
    user_id = reg.json()["user_id"]

    login = await client.post("/auth/login", json={"username": username, "password": password})
    assert login.status_code == 200, login.text
    token = login.json()["access_token"]
    return user_id, token, {"Authorization": f"Bearer {token}"}


async def _create_conversation(
    client: AsyncClient,
    headers: dict[str, str],
    peer_id: str,
) -> str:
    res = await client.post("/conversations", json={"peer_id": peer_id}, headers=headers)
    assert res.status_code in (200, 201), res.text
    return res.json()["id"]


async def _upload_sample(
    client: AsyncClient,
    headers: dict[str, str],
    conv_id: str,
    data: bytes,
    *,
    filename: str = "blob.bin",
    content_type: str = "application/octet-stream",
) -> str:
    res = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": (filename, data, content_type)},
        headers=headers,
    )
    assert res.status_code == 201, res.text
    body = res.json()
    assert set(body.keys()) == {"media_id"}
    parsed = uuid.UUID(body["media_id"])
    assert body["media_id"] == str(parsed)
    return body["media_id"]


async def _media_count(db_session: AsyncSession) -> int:
    return int((await db_session.execute(select(func.count(Media.id)))).scalar_one())


def _build_multipart_body(
    boundary: str,
    fields: list[tuple[str, bytes, str | None, str | None]],
) -> bytes:
    """Build a raw multipart/form-data payload for malformed/adversarial tests."""
    chunks: list[bytes] = []
    b_bytes = boundary.encode("ascii")
    for name, value, filename, ctype in fields:
        chunks.append(b"--" + b_bytes + b"\r\n")
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename is not None:
            disp += f'; filename="{filename}"'
        chunks.append(disp.encode() + b"\r\n")
        if ctype is not None:
            chunks.append(f"Content-Type: {ctype}\r\n".encode())
        chunks.append(b"\r\n" + value + b"\r\n")
    chunks.append(b"--" + b_bytes + b"--\r\n")
    return b"".join(chunks)


# ============================================================================
# Configuration validation
# ============================================================================


def test_media_configuration_defaults_and_validation() -> None:
    """Verify P6.2 configuration defaults and validation constraints."""
    defaults = Settings()
    assert defaults.media_ttl_hours == 168
    assert defaults.rate_limit_media_upload_count == 20
    assert defaults.rate_limit_media_upload_window == 60
    assert defaults.media_cleanup_interval_seconds == 3600
    assert defaults.max_media_bytes == 5 * 1024 * 1024 + 16 == 5242896
    assert defaults.max_body_media_bytes == 6 * 1024 * 1024 == 6291456

    # Explicit max DB bound and lower operational limits are accepted
    assert Settings(max_media_bytes=5242896).max_media_bytes == 5242896
    lower_cfg = Settings(max_media_bytes=1024, max_body_media_bytes=2048)
    assert lower_cfg.max_media_bytes == 1024
    assert lower_cfg.max_body_media_bytes == 2048

    # Above fixed DB maximum (5242897) rejected even if max_body_media_bytes is larger
    with pytest.raises(ValidationError):
        Settings(max_media_bytes=5242897)
    with pytest.raises(ValidationError):
        Settings(max_media_bytes=5242897, max_body_media_bytes=10_000_000)

    # Zero and negative bounds rejected
    for bad_val in (0, -1):
        with pytest.raises(ValidationError):
            Settings(max_media_bytes=bad_val)
        with pytest.raises(ValidationError):
            Settings(media_ttl_hours=bad_val)
        with pytest.raises(ValidationError):
            Settings(rate_limit_media_upload_count=bad_val)
        with pytest.raises(ValidationError):
            Settings(rate_limit_media_upload_window=bad_val)
        with pytest.raises(ValidationError):
            Settings(media_cleanup_interval_seconds=bad_val)

    with pytest.raises(ValidationError):
        Settings(media_dir="   ")
    # Transport limit must strictly exceed max_media_bytes to allow multipart overhead
    with pytest.raises(ValidationError):
        Settings(max_media_bytes=4096, max_body_media_bytes=4096)
    with pytest.raises(ValidationError):
        Settings(max_media_bytes=4096, max_body_media_bytes=4095)
    with pytest.raises(ValidationError):
        Settings(max_media_bytes=6291457, max_body_media_bytes=6291456)


# ============================================================================
# Mandatory functional tests (1-19)
# ============================================================================


async def test_round_trip_all_256_byte_values_and_metadata(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """1, 2, 11, 12, 13, 14: Exact 256-byte round trip, both participants, metadata & headers."""
    _, _, hdr_a = await _register_and_login(client, "rt_a")
    uid_b, _, hdr_b = await _register_and_login(client, "rt_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    # Include PNG magic bytes + all 256 byte values; upload with image/png Content-Type
    payload = b"\x89PNG\r\n\x1a\n" + bytes(range(256))
    before_upload = datetime.now(UTC)
    media_id = await _upload_sample(
        client,
        hdr_a,
        conv_id,
        payload,
        filename="photo.png",
        content_type="image/png",
    )
    after_upload = datetime.now(UTC)

    # Verify DB metadata
    row = (
        await db_session.execute(select(Media).where(Media.id == uuid.UUID(media_id)))
    ).scalar_one()
    assert row.conversation_id == uuid.UUID(conv_id)
    assert row.message_id is None
    assert row.storage_path == f"{media_id}.bin"
    assert row.mime_type == "application/octet-stream"
    assert row.size_bytes == len(payload)
    assert row.sha256 == hashlib.sha256(payload).digest()
    assert len(row.sha256) == 32
    assert (isolated_media_dir / f"{media_id}.bin").read_bytes() == payload

    created = row.created_at if row.created_at.tzinfo else row.created_at.replace(tzinfo=UTC)
    expires = row.expires_at if row.expires_at and row.expires_at.tzinfo else (
        row.expires_at.replace(tzinfo=UTC) if row.expires_at else None
    )
    assert expires is not None
    assert before_upload - timedelta(seconds=1) <= created <= after_upload + timedelta(seconds=1)
    assert expires - created == timedelta(hours=get_settings().media_ttl_hours)

    # Both participants can download exact bytes
    for hdrs in (hdr_a, hdr_b):
        dl = await client.get(f"/media/{media_id}", headers=hdrs)
        assert dl.status_code == 200
        assert dl.content == payload
        assert dl.headers["content-type"] == "application/octet-stream"
        assert dl.headers["cache-control"] == "no-store"
        assert dl.headers["content-disposition"] == "attachment"
        assert dl.headers["content-length"] == str(len(payload))
        assert dl.headers["x-content-type-options"] == "nosniff"
        assert dl.headers["x-frame-options"] == "DENY"

    # Participant B can also upload and Participant A can download
    media_id_b = await _upload_sample(client, hdr_b, conv_id, b"\x00\xff" * 64)
    dl_a = await client.get(f"/media/{media_id_b}", headers=hdr_a)
    assert dl_a.status_code == 200
    assert dl_a.content == b"\x00\xff" * 64


async def test_authorization_and_jwt_enforcement(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """3, 4, 5, 6, 7: Membership checks, unknown IDs, and JWT rejection on upload & download."""
    uid_a, _, hdr_a = await _register_and_login(client, "authz_a")
    uid_b, _, hdr_b = await _register_and_login(client, "authz_b")
    _, _, hdr_carol = await _register_and_login(client, "authz_carol")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    media_id = await _upload_sample(client, hdr_a, conv_id, b"encrypted-blob")

    # Non-member upload refused (403 not_participant) with no extra file/row
    base_count = await _media_count(db_session)
    res_up_carol = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("x.bin", b"secret", "application/octet-stream")},
        headers=hdr_carol,
    )
    assert res_up_carol.status_code == 403
    assert res_up_carol.json() == {"detail": "not_participant"}
    assert await _media_count(db_session) == base_count

    # Non-member download refused (403 not_participant)
    res_dl_carol = await client.get(f"/media/{media_id}", headers=hdr_carol)
    assert res_dl_carol.status_code == 403
    assert res_dl_carol.json() == {"detail": "not_participant"}

    # Unknown conversation -> 404 conversation_not_found
    res_unk_conv = await client.post(
        "/media",
        data={"conversation_id": str(uuid.uuid4())},
        files={"file": ("x.bin", b"secret", "application/octet-stream")},
        headers=hdr_a,
    )
    assert res_unk_conv.status_code == 404
    assert res_unk_conv.json() == {"detail": "conversation_not_found"}

    # Unknown media -> 404 media_not_found
    res_unk_media = await client.get(f"/media/{uuid.uuid4()}", headers=hdr_a)
    assert res_unk_media.status_code == 404
    assert res_unk_media.json() == {"detail": "media_not_found"}

    # Missing, invalid, expired, and refresh JWTs rejected on both endpoints
    expired_tok = create_access_token(uid_a, expires_delta=timedelta(seconds=-10))
    refresh_tok, _, _ = create_refresh_token(uid_a)
    bad_tokens = [
        (None, "not_authenticated"),
        ("not-a-jwt", "invalid_token"),
        (expired_tok, "token_expired"),
        (refresh_tok, "invalid_token"),
    ]
    for tok, expected_detail in bad_tokens:
        hdrs = {"Authorization": f"Bearer {tok}"} if tok is not None else {}
        up_r = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("x.bin", b"1234", "application/octet-stream")},
            headers=hdrs,
        )
        assert up_r.status_code == 401
        assert up_r.json() == {"detail": expected_detail}
        assert up_r.headers["www-authenticate"] == "Bearer"

        dl_r = await client.get(f"/media/{media_id}", headers=hdrs)
        assert dl_r.status_code == 401
        assert dl_r.json() == {"detail": expected_detail}
        assert dl_r.headers["www-authenticate"] == "Bearer"

    assert len(list(isolated_media_dir.iterdir())) == 1


async def test_exact_size_boundaries(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """8, 9: 5242896 bytes accepted, 5242897 rejected with 413 media_too_large, >6 MiB body 413."""
    _, _, hdr_a = await _register_and_login(client, "size_a")
    uid_b, _, _ = await _register_and_login(client, "size_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    exact_max = b"A" * 5242896
    media_id = await _upload_sample(client, hdr_a, conv_id, exact_max)
    dl = await client.get(f"/media/{media_id}", headers=hdr_a)
    assert dl.status_code == 200
    assert len(dl.content) == 5242896
    assert dl.content == exact_max
    assert dl.headers["content-length"] == "5242896"

    # 5242897 bytes -> 413 media_too_large, no file/row left
    over_one = b"B" * 5242897
    res_over = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("over.bin", over_one, "application/octet-stream")},
        headers=hdr_a,
    )
    assert res_over.status_code == 413
    assert res_over.json() == {"detail": "media_too_large"}
    assert await _media_count(db_session) == 1
    assert len(list(isolated_media_dir.iterdir())) == 1

    # > 6 MiB multipart body -> 413 payload_too_large from BodyLimitMiddleware
    over_body = b"C" * (6 * 1024 * 1024 + 100)
    res_body_limit = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("huge.bin", over_body, "application/octet-stream")},
        headers=hdr_a,
    )
    assert res_body_limit.status_code == 413
    assert res_body_limit.json() == {"detail": "payload_too_large"}


async def test_traversal_filenames_ignored_and_harmless(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """10: Traversal and Windows-style client filenames never escape media_dir."""
    _, _, hdr_a = await _register_and_login(client, "trav_a")
    uid_b, _, _ = await _register_and_login(client, "trav_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    weird_names = [
        "../../etc/passwd",
        "..\\..\\Windows\\System32\\cmd.exe",
        "C:\\Users\\victim\\evil.exe",
        "sub/dir/nested.png",
        "con",
    ]
    for idx, fname in enumerate(weird_names):
        data = f"payload-{idx}".encode()
        media_id = await _upload_sample(client, hdr_a, conv_id, data, filename=fname)
        row = (
            await db_session.execute(select(Media).where(Media.id == uuid.UUID(media_id)))
        ).scalar_one()
        assert row.storage_path == f"{media_id}.bin"
        assert (isolated_media_dir / f"{media_id}.bin").is_file()
        assert (await client.get(f"/media/{media_id}", headers=hdr_a)).content == data

    assert len(list(isolated_media_dir.iterdir())) == len(weird_names)


# ============================================================================
# Expiry cleanup & download refusal (15-18, 42-44)
# ============================================================================


async def test_expiry_download_refusal_and_cleanup_behavior(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """15, 16, 17, 18: Expired downloads refused immediately; cleanup removes expired & missing."""
    _, _, hdr_a = await _register_and_login(client, "exp_a")
    uid_b, _, _ = await _register_and_login(client, "exp_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    exp_id_1 = await _upload_sample(client, hdr_a, conv_id, b"expired-1")
    exp_id_missing = await _upload_sample(client, hdr_a, conv_id, b"expired-missing-file")
    live_id = await _upload_sample(client, hdr_a, conv_id, b"still-live")

    now = datetime.now(UTC)
    past = now - timedelta(minutes=5)
    future = now + timedelta(hours=24)

    for mid in (exp_id_1, exp_id_missing):
        row = (
            await db_session.execute(select(Media).where(Media.id == uuid.UUID(mid)))
        ).scalar_one()
        row.expires_at = past
    live_row = (
        await db_session.execute(select(Media).where(Media.id == uuid.UUID(live_id)))
    ).scalar_one()
    live_row.expires_at = future
    await db_session.commit()

    # Remove one expired file manually to test missing-file tolerance
    (isolated_media_dir / f"{exp_id_missing}.bin").unlink()

    # Expired download refused BEFORE cleanup runs
    dl_expired = await client.get(f"/media/{exp_id_1}", headers=hdr_a)
    assert dl_expired.status_code == 404
    assert dl_expired.json() == {"detail": "media_not_found"}

    # Cleanup removes expired rows/files, tolerates missing file, preserves unexpired
    deleted = await delete_expired_media(now=now, media_dir=isolated_media_dir)
    assert deleted == 2

    assert not (isolated_media_dir / f"{exp_id_1}.bin").exists()
    assert (isolated_media_dir / f"{live_id}.bin").is_file()
    assert await _media_count(db_session) == 1
    assert (await client.get(f"/media/{live_id}", headers=hdr_a)).status_code == 200


async def test_cleanup_retryable_and_permanent_failures_do_not_starve_or_loop(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """42, 43: Retryable failures retain rows; permanent failures terminate & don't starve."""
    _, _, hdr_a = await _register_and_login(client, "cln_a")
    uid_b, _, _ = await _register_and_login(client, "cln_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    ids = [await _upload_sample(client, hdr_a, conv_id, f"blob-{i}".encode()) for i in range(5)]
    ids_sorted = sorted(ids, key=lambda x: uuid.UUID(x))
    fail_perm_1 = uuid.UUID(ids_sorted[0])
    fail_perm_2 = uuid.UUID(ids_sorted[2])
    retry_id = uuid.UUID(ids_sorted[1])

    past = datetime.now(UTC) - timedelta(hours=1)
    rows = (await db_session.execute(select(Media))).scalars().all()
    for r in rows:
        r.expires_at = past
    await db_session.commit()

    real_delete = media_storage.delete_media_blob_sync
    retry_attempts = {"count": 0}

    def flaky_delete(media_dir: str | Path, media_id: uuid.UUID, storage_path: str) -> str:
        if media_id in (fail_perm_1, fail_perm_2):
            raise OSError(errno.EIO, "permanent I/O error")
        if media_id == retry_id and retry_attempts["count"] == 0:
            retry_attempts["count"] += 1
            raise PermissionError(errno.EACCES, "transient permission error")
        return real_delete(media_dir, media_id, storage_path)

    monkeypatch.setattr(media_cleanup, "delete_media_blob_sync", flaky_delete)

    # First run with batch_size=2: terminates, deletes 2 healthy rows, retains 2 perm + 1 retryable
    deleted_run_1 = await delete_expired_media(
        now=datetime.now(UTC),
        media_dir=isolated_media_dir,
        batch_size=2,
    )
    assert deleted_run_1 == 2
    assert await _media_count(db_session) == 3

    # Second run: transient row succeeds now, permanent rows still retained without infinite loop
    deleted_run_2 = await delete_expired_media(
        now=datetime.now(UTC),
        media_dir=isolated_media_dir,
        batch_size=2,
    )
    assert deleted_run_2 == 1
    assert await _media_count(db_session) == 2
    remaining_ids = {r.id for r in (await db_session.execute(select(Media))).scalars().all()}
    assert remaining_ids == {fail_perm_1, fail_perm_2}


async def test_scheduler_failure_recovery_and_cancellation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """44: Scheduler recovers from ordinary errors, never swallows CancelledError."""
    calls = 0
    second_run_done = asyncio.Event()

    async def fake_cleanup(**kwargs: Any) -> int:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("transient cleanup failure")
        second_run_done.set()
        return 0

    monkeypatch.setattr(media_cleanup, "delete_expired_media", fake_cleanup)

    task = asyncio.create_task(media_cleanup_loop(interval_seconds=0.01, run_immediately=True))
    await asyncio.wait_for(second_run_done.wait(), timeout=2.0)
    assert calls >= 2

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


def test_app_lifespan_starts_and_stops_cleanup_cleanly() -> None:
    """44: FastAPI lifespan cancels and awaits cleanup task before disposing DB engine."""
    settings = get_settings()
    prev_interval = settings.media_cleanup_interval_seconds
    settings.media_cleanup_interval_seconds = 1
    try:
        with TestClient(app) as sync_client:
            r = sync_client.get("/health")
            assert r.status_code == 200
    finally:
        settings.media_cleanup_interval_seconds = prev_interval


# ============================================================================
# Rate limiting (19)
# ============================================================================


async def test_media_upload_rate_limit_precedence_isolation_and_concurrency(
    client: AsyncClient,
    enable_media_rate_limit: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """19: Auth before limit, limit before multipart, invalid/oversized count, isolation."""
    settings: Settings = enable_media_rate_limit["settings"]
    advance = enable_media_rate_limit["advance"]
    settings.rate_limit_media_upload_count = 20
    settings.rate_limit_media_upload_window = 60

    _, _, hdr_a = await _register_and_login(client, "rl_a")
    uid_b, _, hdr_b = await _register_and_login(client, "rl_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    # Unauthenticated requests do NOT consume quota
    for _ in range(5):
        r = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("x.bin", b"1", "application/octet-stream")},
        )
        assert r.status_code == 401

    # 18 valid + 1 oversized (5242897) + 1 invalid (empty) = 20 attempts in window
    for i in range(18):
        ok = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("x.bin", f"p-{i}".encode(), "application/octet-stream")},
            headers=hdr_a,
        )
        assert ok.status_code == 201

    over = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("over.bin", b"X" * 5242897, "application/octet-stream")},
        headers=hdr_a,
    )
    assert over.status_code == 413
    assert over.json() == {"detail": "media_too_large"}

    empty = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("empty.bin", b"", "application/octet-stream")},
        headers=hdr_a,
    )
    assert empty.status_code == 422

    # 21st attempt -> 429 BEFORE multipart parsing runs
    from starlette.requests import Request

    def fail_if_form_parsed(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("request.form() must not execute when rate-limited")

    monkeypatch.setattr(Request, "form", fail_if_form_parsed)
    blocked = await client.post(
        "/media",
        content=b"not-even-parsed",
        headers={**hdr_a, "Content-Type": "multipart/form-data; boundary=abc"},
    )
    assert blocked.status_code == 429
    assert blocked.json() == {"detail": "rate_limited"}
    assert int(blocked.headers["Retry-After"]) >= 1
    assert blocked.headers["cache-control"] == "no-store"

    # Second user's bucket is independent and concurrent bursts cannot bypass the limit
    monkeypatch.undo()
    settings.rate_limit_media_upload_count = 5
    limiter.clear()

    async def burst_one(idx: int) -> int:
        resp = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("b.bin", f"b-{idx}".encode(), "application/octet-stream")},
            headers=hdr_b,
        )
        return resp.status_code

    statuses = await asyncio.gather(*(burst_one(i) for i in range(10)))
    assert statuses.count(201) == 5
    assert statuses.count(429) == 5

    advance(61.0)
    after_window = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("after.bin", b"ok", "application/octet-stream")},
        headers=hdr_b,
    )
    assert after_window.status_code == 201


# ============================================================================
# Multipart validation, dishonest Content-Length, streaming (20-27)
# ============================================================================


async def test_multipart_validation_and_empty_rejections_leave_no_artifacts(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """20, 21, 22, 23, 24, 27: Malformed/duplicate/extra/wrong-type/empty/bad-UUID rejections."""
    _, _, hdr_a = await _register_and_login(client, "mp_a")
    uid_b, _, _ = await _register_and_login(client, "mp_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    # Wrong Content-Type
    r_json = await client.post(
        "/media",
        json={"conversation_id": conv_id, "file": "abc"},
        headers=hdr_a,
    )
    assert r_json.status_code == 400
    assert r_json.json() == {"detail": "invalid_multipart"}

    r_urlenc = await client.post(
        "/media",
        data={"conversation_id": conv_id, "file": "abc"},
        headers=hdr_a,
    )
    assert r_urlenc.status_code == 400
    assert r_urlenc.json() == {"detail": "invalid_multipart"}

    # Missing boundary / truncated / garbage multipart body
    r_nobound = await client.post(
        "/media",
        content=b"--abc\r\nContent-Disposition: form-data; name=\"conversation_id\"\r\n\r\nx",
        headers={**hdr_a, "Content-Type": "multipart/form-data"},
    )
    assert r_nobound.status_code == 400
    assert r_nobound.json() == {"detail": "invalid_multipart"}

    r_trunc = await client.post(
        "/media",
        content=(
            b'--bound\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\nxy'
        ),
        headers={**hdr_a, "Content-Type": "multipart/form-data; boundary=bound"},
    )
    assert r_trunc.status_code in (400, 422)
    assert isinstance(r_trunc.json()["detail"], str)

    # Duplicate fields, unexpected fields, missing fields, wrong field types
    cases: list[tuple[list[tuple[str, bytes, str | None, str | None]], int]] = [
        # Duplicate conversation_id
        (
            [
                ("conversation_id", conv_id.encode(), None, None),
                ("conversation_id", conv_id.encode(), None, None),
                ("file", b"abc", "a.bin", "application/octet-stream"),
            ],
            400,
        ),
        # Duplicate file
        (
            [
                ("conversation_id", conv_id.encode(), None, None),
                ("file", b"abc", "a.bin", "application/octet-stream"),
                ("file", b"def", "b.bin", "application/octet-stream"),
            ],
            400,
        ),
        # Extra unexpected field
        (
            [
                ("conversation_id", conv_id.encode(), None, None),
                ("extra", b"evil", None, None),
                ("file", b"abc", "a.bin", "application/octet-stream"),
            ],
            400,
        ),
        # Missing file
        ([("conversation_id", conv_id.encode(), None, None)], 422),
        # Missing conversation_id
        ([("file", b"abc", "a.bin", "application/octet-stream")], 422),
        # Wrong field names
        (
            [
                ("conv_id", conv_id.encode(), None, None),
                ("blob", b"abc", "a.bin", "application/octet-stream"),
            ],
            422,
        ),
        # file sent as text field instead of file upload (exceeds max_fields=1)
        (
            [
                ("conversation_id", conv_id.encode(), None, None),
                ("file", b"not-an-upload-file", None, None),
            ],
            400,
        ),
        # conversation_id sent as file upload instead of text field (exceeds max_files=1)
        (
            [
                ("conversation_id", conv_id.encode(), "conv.txt", "text/plain"),
                ("file", b"abc", "a.bin", "application/octet-stream"),
            ],
            400,
        ),
        # Swapped field types: 1 file + 1 text field, both wrongly typed -> 422
        (
            [
                ("conversation_id", conv_id.encode(), "conv.txt", "text/plain"),
                ("file", b"not-an-upload-file", None, None),
            ],
            422,
        ),
    ]
    for parts, expected_status in cases:
        raw = _build_multipart_body("testbound123", parts)
        res = await client.post(
            "/media",
            content=raw,
            headers={**hdr_a, "Content-Type": "multipart/form-data; boundary=testbound123"},
        )
        assert res.status_code == expected_status, res.text
        assert isinstance(res.json()["detail"], str)

    # Malformed UUIDs
    for bad_uuid in ("not-a-uuid", conv_id.replace("-", ""), f"{{{conv_id}}}", f" {conv_id} "):
        r_bad_uid = await client.post(
            "/media",
            data={"conversation_id": bad_uuid},
            files={"file": ("a.bin", b"abc", "application/octet-stream")},
            headers=hdr_a,
        )
        assert r_bad_uid.status_code == 422
        assert r_bad_uid.json() == {"detail": "invalid_conversation_id"}

    # Empty file
    r_empty = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("empty.bin", b"", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_empty.status_code == 422
    assert r_empty.json() == {"detail": "empty_media"}

    assert await _media_count(db_session) == 0
    assert not isolated_media_dir.exists() or len(list(isolated_media_dir.iterdir())) == 0


async def test_streaming_and_dishonest_content_length(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """25, 26: Missing Content-Length streaming and dishonest Content-Length enforcement."""
    _, _, hdr_a = await _register_and_login(client, "cl_a")
    uid_b, _, _ = await _register_and_login(client, "cl_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    boundary = "streamBoundary99"

    async def stream_parts(payload_len: int, chunk_size: int = 131072) -> AsyncIterator[bytes]:
        prefix = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="conversation_id"\r\n\r\n'
            f"{conv_id}\r\n"
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="stream.bin"\r\n'
            f"Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        yield prefix
        remaining = payload_len
        while remaining > 0:
            take = min(chunk_size, remaining)
            yield b"S" * take
            remaining -= take
        yield f"\r\n--{boundary}--\r\n".encode()

    # 1. Valid streamed upload without Content-Length
    req_ok = client.build_request(
        "POST",
        "/media",
        content=stream_parts(1024),
        headers={**hdr_a, "Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert "content-length" not in req_ok.headers
    res_ok = await client.send(req_ok)
    assert res_ok.status_code == 201

    # 2. Streamed 5242897 bytes without Content-Length -> 413 media_too_large
    req_over_media = client.build_request(
        "POST",
        "/media",
        content=stream_parts(5242897),
        headers={**hdr_a, "Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    res_over_media = await client.send(req_over_media)
    assert res_over_media.status_code == 413
    assert res_over_media.json() == {"detail": "media_too_large"}

    # 3. Streamed > 6 MiB without Content-Length -> 413 payload_too_large
    req_over_body = client.build_request(
        "POST",
        "/media",
        content=stream_parts(6 * 1024 * 1024 + 50),
        headers={**hdr_a, "Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    res_over_body = await client.send(req_over_body)
    assert res_over_body.status_code == 413
    assert res_over_body.json() == {"detail": "payload_too_large"}

    # 4. Dishonest small Content-Length on 5242897-byte streamed body -> 413 media_too_large
    req_dishonest_small = client.build_request(
        "POST",
        "/media",
        content=stream_parts(5242897),
        headers={
            **hdr_a,
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Content-Length": "100",
        },
    )
    res_dishonest_small = await client.send(req_dishonest_small)
    assert res_dishonest_small.status_code == 413
    assert res_dishonest_small.json() == {"detail": "media_too_large"}

    # 5. Dishonest large Content-Length (> 6 MiB) -> 413 payload_too_large
    raw_small = _build_multipart_body(
        boundary,
        [
            ("conversation_id", conv_id.encode(), None, None),
            ("file", b"tiny", "tiny.bin", "application/octet-stream"),
        ],
    )
    res_dishonest_big = await client.post(
        "/media",
        content=raw_small,
        headers={
            **hdr_a,
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Content-Length": str(6 * 1024 * 1024 + 1),
        },
    )
    assert res_dishonest_big.status_code == 413
    assert res_dishonest_big.json() == {"detail": "payload_too_large"}
    assert await _media_count(db_session) == 1


# ============================================================================
# Exclusive creation, collision, symlinks, non-regular files (28-31)
# ============================================================================


async def test_exclusive_creation_collision_never_overwrites_or_deletes(
    client: AsyncClient,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """28, 29: UUID collision retries cleanly and pre-existing files are never touched."""
    _, _, hdr_a = await _register_and_login(client, "col_a")
    uid_b, _, _ = await _register_and_login(client, "col_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    isolated_media_dir.mkdir(parents=True, exist_ok=True)
    existing_uuid = uuid.uuid4()
    fresh_uuid = uuid.uuid4()
    existing_path = isolated_media_dir / f"{existing_uuid}.bin"
    existing_bytes = b"pre-existing-untouchable-ciphertext"
    existing_path.write_bytes(existing_bytes)

    # First call collides, second succeeds
    seq = iter([existing_uuid, fresh_uuid])
    monkeypatch.setattr(media_api.uuid, "uuid4", lambda: next(seq))
    res_ok = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("new.bin", b"new-upload", "application/octet-stream")},
        headers=hdr_a,
    )
    assert res_ok.status_code == 201
    assert res_ok.json()["media_id"] == str(fresh_uuid)
    assert existing_path.read_bytes() == existing_bytes
    assert (isolated_media_dir / f"{fresh_uuid}.bin").read_bytes() == b"new-upload"

    # Repeated collisions exhaust attempts and fail closed without touching pre-existing file
    monkeypatch.setattr(media_api.uuid, "uuid4", lambda: existing_uuid)
    res_fail = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("new2.bin", b"should-not-overwrite", "application/octet-stream")},
        headers=hdr_a,
    )
    assert res_fail.status_code == 500
    assert res_fail.json() == {"detail": "media_storage_error"}
    assert existing_path.read_bytes() == existing_bytes


async def test_unsafe_paths_symlinks_and_non_regular_files_rejected(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    tmp_path: Path,
) -> None:
    """30, 31: Unsafe storage_path, symlinks, and non-regular files rejected."""
    uid_a, _, hdr_a = await _register_and_login(client, "unsafe_a")
    uid_b, _, _ = await _register_and_login(client, "unsafe_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    isolated_media_dir.mkdir(parents=True, exist_ok=True)
    outside_secret = tmp_path / "outside_secret.bin"
    outside_secret.write_bytes(b"DO_NOT_SERVE_OR_DELETE")

    past = datetime.now(UTC) - timedelta(hours=1)
    future = datetime.now(UTC) + timedelta(hours=1)

    # 1. Row with traversal storage_path
    trav_id = uuid.uuid4()
    db_session.add(
        Media(
            id=trav_id,
            conversation_id=uuid.UUID(conv_id),
            uploader_id=uuid.UUID(uid_a),
            storage_path="../outside_secret.bin",
            mime_type="application/octet-stream",
            size_bytes=len(outside_secret.read_bytes()),
            sha256=b"\x01" * 32,
            created_at=past - timedelta(hours=2),
            expires_at=future,
        )
    )

    # 2. Row with directory instead of regular file
    dir_id = uuid.uuid4()
    (isolated_media_dir / f"{dir_id}.bin").mkdir()
    db_session.add(
        Media(
            id=dir_id,
            conversation_id=uuid.UUID(conv_id),
            uploader_id=uuid.UUID(uid_a),
            storage_path=f"{dir_id}.bin",
            mime_type="application/octet-stream",
            size_bytes=16,
            sha256=b"\x02" * 32,
            created_at=past - timedelta(hours=2),
            expires_at=future,
        )
    )

    # 3. Row with symlink pointing outside media_dir (if OS permits symlink creation)
    sym_id = uuid.uuid4()
    sym_path = isolated_media_dir / f"{sym_id}.bin"
    symlink_created = False
    try:
        os.symlink(outside_secret, sym_path)
        symlink_created = True
    except OSError:
        symlink_created = False

    if symlink_created:
        db_session.add(
            Media(
                id=sym_id,
                conversation_id=uuid.UUID(conv_id),
                uploader_id=uuid.UUID(uid_a),
                storage_path=f"{sym_id}.bin",
                mime_type="application/octet-stream",
                size_bytes=len(outside_secret.read_bytes()),
                sha256=b"\x03" * 32,
                created_at=past - timedelta(hours=2),
                expires_at=future,
            )
        )

    await db_session.commit()

    # All unsafe targets refused with 404 media_not_found
    assert (await client.get(f"/media/{trav_id}", headers=hdr_a)).status_code == 404
    assert (await client.get(f"/media/{dir_id}", headers=hdr_a)).status_code == 404
    if symlink_created:
        assert (await client.get(f"/media/{sym_id}", headers=hdr_a)).status_code == 404

    # Expire them and run cleanup -> outside_secret and directory must NOT be deleted
    for r in (await db_session.execute(select(Media))).scalars().all():
        r.expires_at = past
    await db_session.commit()

    deleted = await delete_expired_media(now=datetime.now(UTC), media_dir=isolated_media_dir)
    assert deleted == 0
    assert outside_secret.read_bytes() == b"DO_NOT_SERVE_OR_DELETE"
    assert (isolated_media_dir / f"{dir_id}.bin").is_dir()


# ============================================================================
# Partial write, disk error, DB failures, cancellation, logging (32-39, 45)
# ============================================================================


async def test_partial_writes_succeed_and_disk_full_cleans_up_without_leaking_paths(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """32, 45: Partial os.write completes cleanly; ENOSPC cleans up and never logs raw paths."""
    _, _, hdr_a = await _register_and_login(client, "pw_a")
    uid_b, _, _ = await _register_and_login(client, "pw_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    real_write = media_storage.os.write

    def partial_write(fd: int, data: Any) -> int:
        mv = memoryview(data)
        return real_write(fd, mv[: min(7, len(mv))])

    monkeypatch.setattr(media_storage.os, "write", partial_write)
    payload = b"PartialWriteVerificationPayload-0123456789"
    media_id = await _upload_sample(client, hdr_a, conv_id, payload)
    assert (await client.get(f"/media/{media_id}", headers=hdr_a)).content == payload

    # Now simulate ENOSPC with a secret path in exception text
    secret_path_marker = "/very/secret/disk/mount/path/leak_check"
    write_calls = {"n": 0}

    def enospc_write(fd: int, data: Any) -> int:
        write_calls["n"] += 1
        if write_calls["n"] >= 2:
            raise OSError(errno.ENOSPC, f"No space left on device: {secret_path_marker}")
        return real_write(fd, data)

    monkeypatch.setattr(media_storage.os, "write", enospc_write)
    caplog.set_level(logging.DEBUG)
    res_fail = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("secret-client-name.png", b"X" * (65536 + 1024), "image/png")},
        headers=hdr_a,
    )
    assert res_fail.status_code == 500
    assert res_fail.json() == {"detail": "media_storage_error"}
    assert await _media_count(db_session) == 1
    assert len(list(isolated_media_dir.iterdir())) == 1
    assert secret_path_marker not in res_fail.text
    assert secret_path_marker not in caplog.text
    assert "secret-client-name.png" not in caplog.text


async def test_database_rollback_and_uncertain_commit_handling(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """33, 34, 35, 36: Confirmed rollback deletes file; post-commit/uncertain commit preserves."""
    _, _, hdr_a = await _register_and_login(client, "tx_a")
    uid_b, _, _ = await _register_and_login(client, "tx_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    real_commit = AsyncSession.commit

    # 1. DB failure BEFORE commit -> rollback confirmed -> file removed
    async def fail_before_commit(self: AsyncSession) -> None:
        raise OperationalError("INSERT INTO media", {}, Exception("db down"))

    monkeypatch.setattr(AsyncSession, "commit", fail_before_commit)
    r1 = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("a.bin", b"rollback-me", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r1.status_code == 500
    assert r1.json() == {"detail": "media_storage_error"}
    assert await _media_count(db_session) == 0
    assert not isolated_media_dir.exists() or len(list(isolated_media_dir.iterdir())) == 0

    # 2. Simulated successful commit FOLLOWED by exception -> row exists -> blob PRESERVED
    async def commit_then_raise(self: AsyncSession) -> None:
        await real_commit(self)
        raise OperationalError("COMMIT", {}, Exception("lost ack after commit"))

    monkeypatch.setattr(AsyncSession, "commit", commit_then_raise)
    r2 = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("b.bin", b"keep-me-committed", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r2.status_code == 500
    assert await _media_count(db_session) == 1
    assert len(list(isolated_media_dir.iterdir())) == 1

    # 3. Uncertain commit outcome (reconciliation returns None) -> blob PRESERVED
    async def uncertain_reconcile(session: AsyncSession, media_id: uuid.UUID) -> bool | None:
        return None

    monkeypatch.setattr(AsyncSession, "commit", fail_before_commit)
    monkeypatch.setattr(media_api, "_reconcile_media_row_exists", uncertain_reconcile)
    r3 = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("c.bin", b"preserve-uncertain", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r3.status_code == 500
    assert await _media_count(db_session) == 1  # only r2 row committed
    assert len(list(isolated_media_dir.iterdir())) == 2  # both r2 and uncertain r3 preserved


async def test_upload_and_download_cancellation_and_concurrency(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """37, 38, 39: Cancellation waits for worker thread, closes descriptors, cleans partial."""
    _, _, hdr_a = await _register_and_login(client, "cnc_a")
    uid_b, _, hdr_b = await _register_and_login(client, "cnc_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    # 39. Concurrent uploads
    concurrent_payloads = [f"concurrent-{i}".encode() * 100 for i in range(6)]
    uploaded_ids = await asyncio.gather(
        *(
            _upload_sample(client, hdr_a if i % 2 == 0 else hdr_b, conv_id, p)
            for i, p in enumerate(concurrent_payloads)
        )
    )
    assert len(set(uploaded_ids)) == 6
    for mid, expected_bytes in zip(uploaded_ids, concurrent_payloads, strict=True):
        assert (await client.get(f"/media/{mid}", headers=hdr_b)).content == expected_bytes

    # 37. Upload cancellation mid-I/O
    write_entered = threading.Event()
    release_write = threading.Event()
    events_order: list[str] = []
    real_write_chunk = media_storage.write_all_sync
    real_cleanup = media_api.close_and_unlink_owned_blob_sync

    def blocking_write(fd: int, data: bytes) -> None:
        write_entered.set()
        release_write.wait(timeout=5.0)
        events_order.append("write_finished")
        real_write_chunk(fd, data)

    def tracked_cleanup(*args: Any, **kwargs: Any) -> None:
        events_order.append("cleanup_ran")
        real_cleanup(*args, **kwargs)

    monkeypatch.setattr(media_storage, "write_all_sync", blocking_write)
    monkeypatch.setattr(media_api, "close_and_unlink_owned_blob_sync", tracked_cleanup)

    # Exceeds single chunk (65536) so write_blob_chunk_sync is called on chunk 2
    multi_chunk_payload = b"M" * (65536 + 1024)
    upload_task = asyncio.create_task(
        client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("cancel.bin", multi_chunk_payload, "application/octet-stream")},
            headers=hdr_a,
        )
    )
    while not write_entered.is_set():
        await asyncio.sleep(0.005)
    upload_task.cancel()
    await asyncio.sleep(0.01)
    # Cleanup must NOT run until worker thread finishes blocking_write
    assert "cleanup_ran" not in events_order
    release_write.set()
    with pytest.raises(asyncio.CancelledError):
        await upload_task
    assert events_order == ["write_finished", "cleanup_ran"]
    assert len(list(isolated_media_dir.iterdir())) == 6

    monkeypatch.undo()

    # 38. Download cancellation closes file descriptor after active read completes
    big_id = await _upload_sample(client, hdr_a, conv_id, b"D" * (65536 * 2 + 123))
    read_entered = threading.Event()
    release_read = threading.Event()
    dl_order: list[str] = []
    real_read = media_api.read_blob_chunk_sync
    real_close = media_api.close_fd_sync

    def blocking_read(fd: int, size: int) -> bytes:
        read_entered.set()
        release_read.wait(timeout=5.0)
        dl_order.append("read_finished")
        return real_read(fd, size)

    def tracked_close(fd: int) -> None:
        dl_order.append("fd_closed")
        real_close(fd)

    monkeypatch.setattr(media_api, "read_blob_chunk_sync", blocking_read)
    monkeypatch.setattr(media_api, "close_fd_sync", tracked_close)

    async def stream_and_cancel() -> None:
        async with client.stream("GET", f"/media/{big_id}", headers=hdr_b) as resp:
            assert resp.status_code == 200
            await resp.aread()

    dl_task = asyncio.create_task(stream_and_cancel())
    while not read_entered.is_set():
        await asyncio.sleep(0.005)
    dl_task.cancel()
    await asyncio.sleep(0.01)
    assert "fd_closed" not in dl_order
    release_read.set()
    with suppress(asyncio.CancelledError):
        await dl_task
    assert "read_finished" in dl_order
    assert "fd_closed" in dl_order
    assert dl_order.index("read_finished") < dl_order.index("fd_closed")


async def test_concurrent_expiry_cleanup_and_download(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """40: Already-authorized download with open descriptor finishes during cleanup."""
    _, _, hdr_a = await _register_and_login(client, "cdl_a")
    uid_b, _, hdr_b = await _register_and_login(client, "cdl_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    payload = b"R" * 4096
    mid = await _upload_sample(client, hdr_a, conv_id, payload)
    row = (
        await db_session.execute(select(Media).where(Media.id == uuid.UUID(mid)))
    ).scalar_one()

    # Synchronize download right after fd is opened (before expiry), then expire & clean up
    fd_opened = asyncio.Event()
    proceed_read = asyncio.Event()
    real_read = media_api.read_blob_chunk_sync

    def gated_read(fd: int, size: int) -> bytes:
        fd_opened.set()
        # Wait synchronously in worker thread until cleanup completes
        import time

        deadline = time.monotonic() + 5.0
        while not proceed_read.is_set() and time.monotonic() < deadline:
            time.sleep(0.005)
        return real_read(fd, size)

    monkeypatch.setattr(media_api, "read_blob_chunk_sync", gated_read)

    dl_task = asyncio.create_task(client.get(f"/media/{mid}", headers=hdr_b))
    await asyncio.wait_for(fd_opened.wait(), timeout=5.0)

    # Now mark row expired and run cleanup while download's fd is open
    row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    await db_session.commit()
    deleted = await delete_expired_media(now=datetime.now(UTC), media_dir=isolated_media_dir)
    assert deleted == 1
    proceed_read.set()

    resp = await dl_task
    assert resp.status_code == 200
    assert resp.content == payload


async def test_concurrent_postgresql_cleanup_workers(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """41: Concurrent PostgreSQL cleanup workers use SKIP LOCKED without double-delete."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("PostgreSQL-only FOR UPDATE SKIP LOCKED concurrency test")

    _, _, hdr_a = await _register_and_login(client, "pg_cln_a")
    uid_b, _, _ = await _register_and_login(client, "pg_cln_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    for i in range(4):
        await _upload_sample(client, hdr_a, conv_id, f"pg-{i}".encode())

    past = datetime.now(UTC) - timedelta(hours=1)
    for r in (await db_session.execute(select(Media))).scalars().all():
        r.expires_at = past
    await db_session.commit()

    # Bypass in-process loop lock for the second worker so two independent worker loops run
    worker1_locked_batch = threading.Event()
    release_worker1 = threading.Event()
    real_delete = media_storage.delete_media_blob_sync
    seen_by_workers: list[uuid.UUID] = []
    first_call = {"done": False}

    def sync_delete(media_dir: str | Path, media_id: uuid.UUID, storage_path: str) -> str:
        seen_by_workers.append(media_id)
        if not first_call["done"]:
            first_call["done"] = True
            worker1_locked_batch.set()
            release_worker1.wait(timeout=5.0)
        return real_delete(media_dir, media_id, storage_path)

    monkeypatch.setattr(media_cleanup, "delete_media_blob_sync", sync_delete)

    async def worker_run_without_inproc_lock() -> int:
        # Independent worker lock simulates a second worker exercising PostgreSQL SKIP LOCKED
        factory = get_session_factory()
        return await delete_expired_media(
            now=datetime.now(UTC),
            session_factory=factory,
            media_dir=isolated_media_dir,
            batch_size=2,
            lock=asyncio.Lock(),
        )

    w1 = asyncio.create_task(
        delete_expired_media(
            now=datetime.now(UTC),
            media_dir=isolated_media_dir,
            batch_size=2,
        )
    )
    while not worker1_locked_batch.is_set():
        await asyncio.sleep(0.005)

    w2 = asyncio.create_task(worker_run_without_inproc_lock())
    # Worker 2 finishes batch 2 while worker 1 still holds FOR UPDATE locks on batch 1
    deleted_w2 = await asyncio.wait_for(w2, timeout=5.0)
    release_worker1.set()
    deleted_w1 = await asyncio.wait_for(w1, timeout=5.0)

    assert deleted_w1 == 2
    assert deleted_w2 == 2
    assert len(seen_by_workers) == 4
    assert len(set(seen_by_workers)) == 4
    assert await _media_count(db_session) == 0


async def test_no_sensitive_content_or_filenames_in_logs(
    client: AsyncClient,
    isolated_media_dir: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """45: Upload, download, and cleanup logs never record file contents, client names, or paths."""
    _, _, hdr_a = await _register_and_login(client, "log_a")
    uid_b, _, hdr_b = await _register_and_login(client, "log_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    secret_bytes = b"NS_SECRET_MEDIA_CONTENT_DO_NOT_LOG"
    secret_client_filename = "super-sensitive-passport-scan.png"

    caplog.set_level(logging.DEBUG)
    mid = await _upload_sample(
        client,
        hdr_a,
        conv_id,
        secret_bytes,
        filename=secret_client_filename,
        content_type="image/png",
    )
    dl = await client.get(f"/media/{mid}", headers=hdr_b)
    assert dl.status_code == 200

    assert secret_bytes.decode("ascii") not in caplog.text
    assert secret_client_filename not in caplog.text
    assert str(isolated_media_dir) not in caplog.text
    assert f"{mid}.bin" not in caplog.text


# ============================================================================
# Alembic migration backfill, refusal, and downgrade tests (46-50)
# ============================================================================


def _run_alembic(db_url: str, *args: str) -> subprocess.CompletedProcess[str]:
    backend_dir = Path(__file__).resolve().parent.parent
    env = os.environ.copy()
    env["DATABASE_URL"] = db_url
    env["APP_ENV"] = "test"
    return subprocess.run(
        [sys.executable, "-m", "alembic", *args],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )


def test_migration_backfill_and_downgrade_refusal_and_round_trip(tmp_path: Path) -> None:
    """46, 49, 50: Valid legacy media backfills conversation_id; oversized blocks downgrade."""
    db_file = tmp_path / "mig_backfill.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    assert _run_alembic(db_url, "upgrade", "0ad9f58808b1").returncode == 0

    u1, u2 = uuid.uuid4().hex, uuid.uuid4().hex
    ua, ub = sorted([u1, u2])
    conv_id, msg_id, med_id = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex

    conn = sqlite3.connect(db_file)
    try:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.executemany(
            "INSERT INTO users (user_id, username, password_hash, display_name) "
            "VALUES (?, ?, ?, ?)",
            [(u1, "mig_a", "h", "A"), (u2, "mig_b", "h", "B")],
        )
        conn.execute(
            "INSERT INTO conversations (id, user_a_id, user_b_id) VALUES (?, ?, ?)",
            (conv_id, ua, ub),
        )
        conn.execute(
            "INSERT INTO messages (id, conversation_id, sender_id, client_msg_id) "
            "VALUES (?, ?, ?, ?)",
            (msg_id, conv_id, u1, uuid.uuid4().hex),
        )
        conn.execute(
            "INSERT INTO media (id, message_id, uploader_id, storage_path, mime_type, "
            "size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (med_id, msg_id, u1, f"{med_id}.bin", "application/octet-stream", 1024, b"x" * 32),
        )
        conn.commit()
    finally:
        conn.close()

    # Upgrade to head backfills conversation_id from message
    up = _run_alembic(db_url, "upgrade", "head")
    assert up.returncode == 0, up.stderr

    conn = sqlite3.connect(db_file)
    try:
        row = conn.execute(
            "SELECT conversation_id FROM media WHERE id = ?", (med_id,)
        ).fetchone()
        assert row is not None and row[0] == conv_id
        # Insert exact new maximum (5242896, linked) -> accepted; 5242897 -> rejected by CHECK
        big_id = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO media (id, conversation_id, message_id, uploader_id, storage_path, "
            "mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                big_id,
                conv_id,
                msg_id,
                u1,
                f"{big_id}.bin",
                "application/octet-stream",
                5242896,
                b"y" * 32,
            ),
        )
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                "INSERT INTO media (id, conversation_id, message_id, uploader_id, storage_path, "
                "mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    uuid.uuid4().hex,
                    conv_id,
                    msg_id,
                    u1,
                    "over.bin",
                    "application/octet-stream",
                    5242897,
                    b"y" * 32,
                ),
            )
        conn.commit()
    finally:
        conn.close()

    down_refused = _run_alembic(db_url, "downgrade", "0ad9f58808b1")
    assert down_refused.returncode != 0
    assert "5242880" in down_refused.stderr

    # Replace oversized row with an unlinked row (message_id IS NULL, <= 5242880) -> also refused
    conn = sqlite3.connect(db_file)
    try:
        conn.execute("DELETE FROM media WHERE size_bytes > 5242880")
        unlinked_id = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO media (id, conversation_id, message_id, uploader_id, storage_path, "
            "mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                unlinked_id,
                conv_id,
                None,
                u1,
                f"{unlinked_id}.bin",
                "application/octet-stream",
                256,
                b"z" * 32,
            ),
        )
        conn.commit()
    finally:
        conn.close()

    down_unlinked = _run_alembic(db_url, "downgrade", "0ad9f58808b1")
    assert down_unlinked.returncode != 0
    assert "message_id" in down_unlinked.stderr

    # Remove unlinked row -> data preserved & schema intact, downgrade + re-upgrade succeeds
    conn = sqlite3.connect(db_file)
    try:
        assert conn.execute("SELECT COUNT(*) FROM media").fetchone()[0] == 2
        conn.execute("DELETE FROM media WHERE message_id IS NULL")
        conn.commit()
    finally:
        conn.close()

    assert _run_alembic(db_url, "downgrade", "0ad9f58808b1").returncode == 0
    assert _run_alembic(db_url, "upgrade", "head").returncode == 0


@pytest.mark.parametrize("case", ["unlinked", "missing_message", "bad_uploader"])
def test_migration_refuses_unlinked_or_invalid_uploader_rows(
    tmp_path: Path,
    case: str,
) -> None:
    """47, 48: Migration fails closed before DDL on unlinked, missing-msg, or bad-uploader rows."""
    db_file = tmp_path / f"mig_refuse_{case}.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    assert _run_alembic(db_url, "upgrade", "0ad9f58808b1").returncode == 0

    u1, u2, u3 = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex
    ua, ub = sorted([u1, u2])
    conv_id, msg_id, med_id = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex

    conn = sqlite3.connect(db_file)
    try:
        conn.executemany(
            "INSERT INTO users (user_id, username, password_hash, display_name) "
            "VALUES (?, ?, ?, ?)",
            [(u1, "m_a", "h", "A"), (u2, "m_b", "h", "B"), (u3, "m_c", "h", "C")],
        )
        conn.execute(
            "INSERT INTO conversations (id, user_a_id, user_b_id) VALUES (?, ?, ?)",
            (conv_id, ua, ub),
        )
        conn.execute(
            "INSERT INTO messages (id, conversation_id, sender_id, client_msg_id) "
            "VALUES (?, ?, ?, ?)",
            (msg_id, conv_id, u1, uuid.uuid4().hex),
        )
        if case == "unlinked":
            conn.execute(
                "INSERT INTO media (id, message_id, uploader_id, storage_path, mime_type, "
                "size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (med_id, None, u1, f"{med_id}.bin", "application/octet-stream", 100, b"z" * 32),
            )
        elif case == "missing_message":
            conn.execute(
                "INSERT INTO media (id, message_id, uploader_id, storage_path, mime_type, "
                "size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    med_id,
                    uuid.uuid4().hex,
                    u1,
                    f"{med_id}.bin",
                    "application/octet-stream",
                    100,
                    b"z" * 32,
                ),
            )
        else:
            # Uploader u3 is NOT a participant in (ua, ub)
            conn.execute(
                "INSERT INTO media (id, message_id, uploader_id, storage_path, mime_type, "
                "size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (med_id, msg_id, u3, f"{med_id}.bin", "application/octet-stream", 100, b"z" * 32),
            )
        conn.commit()
    finally:
        conn.close()

    res = _run_alembic(db_url, "upgrade", "head")
    assert res.returncode != 0

    # Preflight failed BEFORE DDL, so conversation_id was not left partially added
    conn = sqlite3.connect(db_file)
    try:
        cols = {c[1] for c in conn.execute("PRAGMA table_info(media)").fetchall()}
        assert "conversation_id" not in cols
    finally:
        conn.close()


# ============================================================================
# Independent security audit regression tests
# ============================================================================


async def test_deleted_user_jwt_caller_overrides_and_verification_flags_ignored(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """Deleted-user JWT rejected; caller metadata overrides rejected; P4.4 flags ignored."""
    uid_a, _, hdr_a = await _register_and_login(client, "aud_a")
    uid_b, _, hdr_b = await _register_and_login(client, "aud_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    # Deleted / nonexistent user JWT rejected with 401 invalid_token
    ghost_hdr = {"Authorization": f"Bearer {create_access_token(str(uuid.uuid4()))}"}
    r_ghost_up = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("x.bin", b"secret", "application/octet-stream")},
        headers=ghost_hdr,
    )
    assert r_ghost_up.status_code == 401
    assert r_ghost_up.json() == {"detail": "invalid_token"}

    mid = await _upload_sample(client, hdr_a, conv_id, b"p44-payload")
    r_ghost_dl = await client.get(f"/media/{mid}", headers=ghost_hdr)
    assert r_ghost_dl.status_code == 401
    assert r_ghost_dl.json() == {"detail": "invalid_token"}

    # Caller-supplied override fields are rejected and never alter server metadata
    for override_field in ("uploader_id", "media_id", "storage_path", "expires_at", "mime_type"):
        raw = _build_multipart_body(
            "ovbound",
            [
                ("conversation_id", conv_id.encode(), None, None),
                (override_field, b"attacker-override", None, None),
                ("file", b"abc", "evil.png", "image/png"),
            ],
        )
        res_ov = await client.post(
            "/media",
            content=raw,
            headers={**hdr_a, "Content-Type": "multipart/form-data; boundary=ovbound"},
        )
        assert res_ov.status_code in (400, 422)
        assert isinstance(res_ov.json()["detail"], str)

    # P4.4 verification flags (verified_a / verified_b) have no effect on upload/download
    from app.models.conversation import Conversation

    conv = (
        await db_session.execute(select(Conversation).where(Conversation.id == uuid.UUID(conv_id)))
    ).scalar_one()
    assert conv.verified_a is False and conv.verified_b is False
    conv.verified_a = True
    conv.verified_b = False
    await db_session.commit()

    mid2 = await _upload_sample(client, hdr_b, conv_id, b"verified-a-only")
    assert (await client.get(f"/media/{mid2}", headers=hdr_a)).content == b"verified-a-only"
    assert (await client.get(f"/media/{mid2}", headers=hdr_b)).content == b"verified-a-only"


async def test_operational_lower_max_media_bytes_and_empty_without_size(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Lower MAX_MEDIA_BYTES enforced on first_chunk; empty file without size attr rejected."""
    settings = get_settings()
    prev_max = settings.max_media_bytes
    settings.max_media_bytes = 64
    try:
        _, _, hdr_a = await _register_and_login(client, "lowmax_a")
        uid_b, _, _ = await _register_and_login(client, "lowmax_b")
        conv_id = await _create_conversation(client, hdr_a, uid_b)

        mid = await _upload_sample(client, hdr_a, conv_id, b"Z" * 64)
        assert (await client.get(f"/media/{mid}", headers=hdr_a)).content == b"Z" * 64

        res_over = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("over.bin", b"Z" * 65, "application/octet-stream")},
            headers=hdr_a,
        )
        assert res_over.status_code == 413
        assert res_over.json() == {"detail": "media_too_large"}
        assert len(list(isolated_media_dir.iterdir())) == 1

        # Simulate UploadFile.size being None on empty, first-chunk over-limit, and multi-chunk
        from starlette.datastructures import UploadFile

        orig_init = UploadFile.__init__

        def init_no_size(self: UploadFile, *args: Any, **kwargs: Any) -> None:
            kwargs["size"] = None
            orig_init(self, *args, **kwargs)

        monkeypatch.setattr(UploadFile, "__init__", init_no_size)
        res_empty = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("e.bin", b"", "application/octet-stream")},
            headers=hdr_a,
        )
        assert res_empty.status_code == 422
        assert res_empty.json() == {"detail": "empty_media"}

        res_first_over = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("f_over.bin", b"Z" * 65, "application/octet-stream")},
            headers=hdr_a,
        )
        assert res_first_over.status_code == 413
        assert res_first_over.json() == {"detail": "media_too_large"}

        settings.max_media_bytes = 66000
        res_stream_over = await client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("s_over.bin", b"Z" * 66001, "application/octet-stream")},
            headers=hdr_a,
        )
        assert res_stream_over.status_code == 413
        assert res_stream_over.json() == {"detail": "media_too_large"}
    finally:
        settings.max_media_bytes = prev_max


async def test_multipart_truncation_rejected_and_tempfiles_always_closed(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Truncated multipart rejected 400; SpooledTemporaryFile closes on all failure paths."""
    import starlette.formparsers as formparsers
    from starlette.requests import ClientDisconnect

    _, _, hdr_a = await _register_and_login(client, "mptf_a")
    uid_b, _, _ = await _register_and_login(client, "mptf_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    created_tempfiles: list[Any] = []
    real_spooled = formparsers.SpooledTemporaryFile

    def tracked_spooled(*args: Any, **kwargs: Any) -> Any:
        tf = real_spooled(*args, **kwargs)
        created_tempfiles.append(tf)
        return tf

    monkeypatch.setattr(formparsers, "SpooledTemporaryFile", tracked_spooled)
    caplog.set_level(logging.DEBUG)

    secret_marker = "SECRET_MULTIPART_BLOB_9911"
    secret_fname = "passport-secret-file.png"

    # 1. Valid upload closes temp file
    await _upload_sample(
        client,
        hdr_a,
        conv_id,
        secret_marker.encode(),
        filename=secret_fname,
        content_type="image/png",
    )
    assert len(created_tempfiles) == 1
    assert created_tempfiles[-1].closed

    # 2. Truncated multipart AFTER conversation_id + file (trailing unclosed boundary) -> 400
    trunc_after_file = (
        f'--b1\r\nContent-Disposition: form-data; name="conversation_id"\r\n\r\n{conv_id}\r\n'
        f'--b1\r\nContent-Disposition: form-data; name="file"; filename="{secret_fname}"\r\n\r\n'
        f'{secret_marker}\r\n--b1\r\nContent-Disposition: form-data; name="extra"'
    ).encode()
    r_trunc_after = await client.post(
        "/media",
        content=trunc_after_file,
        headers={**hdr_a, "Content-Type": "multipart/form-data; boundary=b1"},
    )
    assert r_trunc_after.status_code == 400
    assert r_trunc_after.json() == {"detail": "invalid_multipart"}
    assert all(tf.closed for tf in created_tempfiles)

    # 3. Truncated file part right after conversation_id (no closing boundary) -> 400, closes tf
    trunc_file = (
        f'--b2\r\nContent-Disposition: form-data; name="conversation_id"\r\n\r\n{conv_id}\r\n'
        f'--b2\r\nContent-Disposition: form-data; name="file"; filename="{secret_fname}"\r\n\r\n'
        f"{secret_marker}"
    ).encode()
    r_trunc_file = await client.post(
        "/media",
        content=trunc_file,
        headers={**hdr_a, "Content-Type": "multipart/form-data; boundary=b2"},
    )
    assert r_trunc_file.status_code == 400
    assert r_trunc_file.json() == {"detail": "invalid_multipart"}
    assert len(created_tempfiles) == 3
    assert all(tf.closed for tf in created_tempfiles)

    # 4. Parser limit exceptions (max_files, max_part_size), malformed headers, invalid boundary
    malformed_payloads = [
        # Malformed header (missing colon / invalid header char)
        (
            b"--b3\r\nBad Header Without Colon\r\n\r\nval\r\n--b3--\r\n",
            "multipart/form-data; boundary=b3",
        ),
        # Missing name in Content-Disposition
        (
            b'--b3\r\nContent-Disposition: form-data; filename="x.bin"\r\n\r\nval\r\n--b3--\r\n',
            "multipart/form-data; boundary=b3",
        ),
        # Exceed max_part_size (1024 bytes) on text field after file opened
        (
            (
                f'--b3\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\n'
                f"{secret_marker}\r\n"
                f'--b3\r\nContent-Disposition: form-data; name="conversation_id"\r\n\r\n'
            ).encode()
            + b"X" * 1500
            + b"\r\n--b3--\r\n",
            "multipart/form-data; boundary=b3",
        ),
        # Exceed max_files=1 after first file opened
        (
            _build_multipart_body(
                "b3",
                [
                    ("file", b"abc", "1.bin", "application/octet-stream"),
                    ("file", b"def", "2.bin", "application/octet-stream"),
                ],
            ),
            "multipart/form-data; boundary=b3",
        ),
        # Invalid boundary mismatch / garbage
        (
            b"--wrong\r\nContent-Disposition: form-data; name=\"x\"\r\n\r\n1\r\n--wrong--\r\n",
            "multipart/form-data; boundary=b3",
        ),
        # Truncated text part after file
        (
            f'--b3\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\n'
            f'{secret_marker}\r\n--b3\r\nContent-Disposition: form-data; name="conversation_id"'
            f"\r\n\r\n{conv_id[:8]}".encode(),
            "multipart/form-data; boundary=b3",
        ),
    ]
    for raw_body, ctype in malformed_payloads:
        res = await client.post(
            "/media",
            content=raw_body,
            headers={**hdr_a, "Content-Type": ctype},
        )
        assert res.status_code == 400
        assert res.json() == {"detail": "invalid_multipart"}
        assert all(tf.closed for tf in created_tempfiles)

    # 5. ClientDisconnect, CancelledError, and unexpected exception during stream() close tempfiles
    from starlette.requests import Request as StarletteRequest

    for exc_factory in (
        lambda: ClientDisconnect(),
        lambda: asyncio.CancelledError(),
        lambda: RuntimeError("unexpected stream boom"),
    ):
        async def broken_stream(_self: StarletteRequest, mk: Any = exc_factory) -> Any:
            yield (
                b'--b4\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\n'
                b"partial-data"
            )
            raise mk()

        monkeypatch.setattr(StarletteRequest, "stream", broken_stream)
        with pytest.raises((ClientDisconnect, asyncio.CancelledError, RuntimeError)):
            await client.post(
                "/media",
                content=b"ignored",
                headers={**hdr_a, "Content-Type": "multipart/form-data; boundary=b4"},
            )
        assert all(tf.closed for tf in created_tempfiles)

    assert secret_marker not in caplog.text
    assert secret_fname not in caplog.text
    assert await _media_count(db_session) == 1


async def test_filesystem_hardening_fifo_symlinks_writes_and_ownership(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Validate path checks, FIFO non-blocking refusal, short writes, and ownership checks."""
    uid_a, _, hdr_a = await _register_and_login(client, "fs_a")
    uid_b, _, _ = await _register_and_login(client, "fs_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    mid = uuid.uuid4()
    for bad in (
        f"../{mid}.bin",
        f"..\\{mid}.bin",
        f"/{mid}.bin",
        f"sub/{mid}.bin",
        f"{mid}.bin\x00.png",
        f"{str(mid).upper()}.bin",
        f"{mid.hex}.bin",
    ):
        with pytest.raises(media_storage.UnsafeMediaPathError):
            media_storage.validate_storage_path(mid, bad)

    with pytest.raises(media_storage.UnsafeMediaPathError):
        media_storage.resolve_safe_media_dir("   ")

    # Non-directory media_dir rejected
    not_a_dir = tmp_path / "regular_file"
    not_a_dir.write_bytes(b"not a dir")
    with pytest.raises(media_storage.UnsafeMediaPathError):
        media_storage.resolve_safe_media_dir(not_a_dir)

    # Symlinked media_dir (including trailing slash) rejected; symlinked parent accepted
    real_sub = tmp_path / "real_parent" / "media"
    real_sub.mkdir(parents=True)
    parent_sym = tmp_path / "parent_sym"
    dir_sym = tmp_path / "dir_sym"
    try:
        os.symlink(tmp_path / "real_parent", parent_sym, target_is_directory=True)
        os.symlink(real_sub, dir_sym, target_is_directory=True)
        sym_created = True
    except OSError:
        sym_created = False

    if sym_created:
        with pytest.raises(media_storage.UnsafeMediaPathError):
            media_storage.resolve_safe_media_dir(dir_sym)
        with pytest.raises(media_storage.UnsafeMediaPathError):
            media_storage.resolve_safe_media_dir(f"{dir_sym}/")
        resolved_parent = media_storage.resolve_safe_media_dir(parent_sym / "media")
        assert resolved_parent == real_sub.resolve(strict=True)

    # POSIX FIFO / named pipe must fail immediately without blocking on open()
    isolated_media_dir.mkdir(parents=True, exist_ok=True)
    if hasattr(os, "mkfifo"):
        fifo_id = uuid.uuid4()
        fifo_path = isolated_media_dir / f"{fifo_id}.bin"
        os.mkfifo(fifo_path)
        db_session.add(
            Media(
                id=fifo_id,
                conversation_id=uuid.UUID(conv_id),
                uploader_id=uuid.UUID(uid_a),
                storage_path=f"{fifo_id}.bin",
                mime_type="application/octet-stream",
                size_bytes=16,
                sha256=b"\x04" * 32,
                created_at=datetime.now(UTC) - timedelta(minutes=5),
                expires_at=datetime.now(UTC) + timedelta(hours=1),
            )
        )
        await db_session.commit()

        dl_fifo = await asyncio.wait_for(
            client.get(f"/media/{fifo_id}", headers=hdr_a),
            timeout=2.0,
        )
        assert dl_fifo.status_code == 404
        assert dl_fifo.json() == {"detail": "media_not_found"}

        # Cleanup refuses to unlink FIFO
        row = (
            await db_session.execute(select(Media).where(Media.id == fifo_id))
        ).scalar_one()
        row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
        await db_session.commit()
        assert await delete_expired_media(now=datetime.now(UTC), media_dir=isolated_media_dir) == 0
        assert fifo_path.exists()
        await db_session.delete(row)
        await db_session.commit()
        fifo_path.unlink()

    # Ownership identity check prevents unlinking a replacement file
    target_id = uuid.uuid4()
    resolved_dir, fname, fd = media_storage.create_exclusive_blob_sync(
        isolated_media_dir, target_id, b"owner-1"
    )
    media_storage.fsync_and_close_sync(fd)
    with pytest.raises(media_storage.UnsafeMediaPathError):
        media_storage.close_and_unlink_owned_blob_sync(
            resolved_dir,
            fname,
            None,
            expected_identity=((0, 0), (0, 0)),
        )
    assert (resolved_dir / fname).read_bytes() == b"owner-1"
    (resolved_dir / fname).unlink()

    # Zero-byte os.write return cleans up blob and returns 500 media_storage_error
    monkeypatch.setattr(media_storage.os, "write", lambda _fd, _data: 0)
    r_zero_w = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("z.bin", b"abc", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_zero_w.status_code == 500
    assert r_zero_w.json() == {"detail": "media_storage_error"}
    assert len(list(isolated_media_dir.iterdir())) == 0


async def test_transaction_commit_rollback_and_cancellation_matrix(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Test commit/rollback/flush/reconciliation & cancellation scenarios 1-12."""
    _, _, hdr_a = await _register_and_login(client, "txm_a")
    uid_b, _, _ = await _register_and_login(client, "txm_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    real_commit = AsyncSession.commit
    real_reconcile = media_api._reconcile_media_row_exists

    # Scenario: fsync failure cleans up blob and returns 500 media_storage_error
    def fail_fsync(_fd: int) -> None:
        raise OSError(errno.EIO, "fsync fail")

    monkeypatch.setattr(media_storage.os, "fsync", fail_fsync)
    r_fsync = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("fsync.bin", b"data", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_fsync.status_code == 500
    assert r_fsync.json() == {"detail": "media_storage_error"}
    assert len(list(isolated_media_dir.iterdir())) == 0
    monkeypatch.undo()

    # Scenario: EACCES on create cleans nothing pre-existing, returns 500
    monkeypatch.setattr(
        media_api,
        "create_exclusive_blob_sync",
        lambda *a, **kw: (_ for _ in ()).throw(PermissionError(errno.EACCES, "denied")),
    )
    r_eacces = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("acc.bin", b"data", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_eacces.status_code == 500
    assert r_eacces.json() == {"detail": "media_storage_error"}
    monkeypatch.undo()

    # Scenario: DB flush fails during commit + rollback succeeds -> blob unlinked
    async def flush_fail_commit(self: AsyncSession) -> None:
        raise OperationalError("FLUSH", {}, Exception("flush failed"))

    monkeypatch.setattr(AsyncSession, "commit", flush_fail_commit)
    r_flush = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("flush.bin", b"data", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_flush.status_code == 500
    assert len(list(isolated_media_dir.iterdir())) == 0

    # Scenario: commit fails AND rollback fails, reconcile returns False -> blob PRESERVED
    async def broken_rollback(self: AsyncSession) -> None:
        raise OperationalError("ROLLBACK", {}, Exception("conn lost"))

    monkeypatch.setattr(AsyncSession, "rollback", broken_rollback)
    r_unk_rb = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("unk_rb.bin", b"keep-uncertain-rb", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_unk_rb.status_code == 500
    assert len(list(isolated_media_dir.iterdir())) == 1
    monkeypatch.undo()

    # Scenario: Cancellation during commit -> blob PRESERVED, CancelledError propagated
    commit_started = asyncio.Event()
    release_commit = asyncio.Event()

    async def gated_commit(self: AsyncSession) -> None:
        if any(isinstance(obj, Media) for obj in self.new):
            commit_started.set()
            await release_commit.wait()
        await real_commit(self)

    monkeypatch.setattr(AsyncSession, "commit", gated_commit)
    t_cancel_commit = asyncio.create_task(
        client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("cc.bin", b"cancel-commit", "application/octet-stream")},
            headers=hdr_a,
        )
    )
    await asyncio.wait_for(commit_started.wait(), timeout=2.0)
    t_cancel_commit.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t_cancel_commit
    assert len(list(isolated_media_dir.iterdir())) == 2
    monkeypatch.undo()

    # Scenario: Cancellation during rollback -> blob PRESERVED, CancelledError propagated
    rb_started = asyncio.Event()

    async def fail_commit_for_rb(self: AsyncSession) -> None:
        if any(isinstance(obj, Media) for obj in self.new):
            raise OperationalError("COMMIT", {}, Exception("fail"))
        await real_commit(self)

    async def gated_rollback(self: AsyncSession) -> None:
        rb_started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(AsyncSession, "commit", fail_commit_for_rb)
    monkeypatch.setattr(AsyncSession, "rollback", gated_rollback)
    t_cancel_rb = asyncio.create_task(
        client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("crb.bin", b"cancel-rb", "application/octet-stream")},
            headers=hdr_a,
        )
    )
    await asyncio.wait_for(rb_started.wait(), timeout=2.0)
    t_cancel_rb.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t_cancel_rb
    assert len(list(isolated_media_dir.iterdir())) == 3
    monkeypatch.undo()

    # Scenario: Cancellation during reconciliation -> probe finishes cleanly, blob PRESERVED
    rec_started = asyncio.Event()
    rec_done = asyncio.Event()

    async def gated_reconcile(session: AsyncSession, mid_val: uuid.UUID) -> bool | None:
        rec_started.set()
        try:
            await asyncio.Event().wait()
        finally:
            rec_done.set()
        return await real_reconcile(session, mid_val)

    monkeypatch.setattr(AsyncSession, "commit", fail_commit_for_rb)
    monkeypatch.setattr(media_api, "_reconcile_media_row_exists", gated_reconcile)
    t_cancel_rec = asyncio.create_task(
        client.post(
            "/media",
            data={"conversation_id": conv_id},
            files={"file": ("crec.bin", b"cancel-rec", "application/octet-stream")},
            headers=hdr_a,
        )
    )
    await asyncio.wait_for(rec_started.wait(), timeout=2.0)
    t_cancel_rec.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t_cancel_rec
    assert rec_done.is_set()
    assert len(list(isolated_media_dir.iterdir())) == 4
    monkeypatch.undo()


async def test_run_fs_uninterruptible_repeated_cancel_and_worker_exception() -> None:
    """Repeated cancellation + worker exception waits for thread and avoids unhandled task error."""
    entered = threading.Event()
    release = threading.Event()

    def failing_worker() -> None:
        entered.set()
        release.wait(timeout=5.0)
        raise OSError(errno.EIO, "worker failed after cancel")

    task = asyncio.create_task(media_storage.run_fs_uninterruptible(failing_worker))
    while not entered.is_set():
        await asyncio.sleep(0.005)
    task.cancel()
    await asyncio.sleep(0.005)
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task


async def test_download_stream_error_paths_and_descriptor_cleanup(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Verify descriptor closure and sanitized error behavior on download failures."""
    _, _, hdr_a = await _register_and_login(client, "dlerr_a")
    uid_b, _, _ = await _register_and_login(client, "dlerr_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    payload = b"S" * (65536 + 100)
    mid = await _upload_sample(client, hdr_a, conv_id, payload)
    blob_path = isolated_media_dir / f"{mid}.bin"

    # 1. Pre-open size mismatch (truncated on disk after DB insert) -> 404, no fd leak
    closed_fds: list[int] = []
    real_close = media_api.close_fd_sync

    def track_close(fd: int) -> None:
        closed_fds.append(fd)
        real_close(fd)

    monkeypatch.setattr(media_api, "close_fd_sync", track_close)
    blob_path.write_bytes(b"short")
    r_mismatch = await client.get(f"/media/{mid}", headers=hdr_a)
    assert r_mismatch.status_code == 404
    assert r_mismatch.json() == {"detail": "media_not_found"}
    assert len(closed_fds) == 1

    # Restore exact bytes for streaming ASGI response tests
    blob_path.write_bytes(payload)

    # 2. ASGI send failure on http.response.start and on body closes descriptor
    fd_opened, size_opened = media_storage.open_blob_for_read_sync(
        isolated_media_dir, uuid.UUID(mid), f"{mid}.bin", 5242896
    )
    stream1 = media_api._MediaFileStream(fd_opened, size_opened, uuid.UUID(mid))
    resp1 = media_api._MediaStreamingResponse(stream1, status_code=200)

    async def fail_start_send(msg: dict[str, Any]) -> None:
        raise RuntimeError("response start send failed")

    async def idle_receive() -> dict[str, Any]:
        await asyncio.sleep(10)
        return {"type": "http.disconnect"}

    with pytest.raises((RuntimeError, ExceptionGroup)):
        await resp1(
            {"type": "http", "asgi": {"spec_version": "2.3"}},
            idle_receive,
            fail_start_send,
        )
    assert len(closed_fds) == 2

    fd_opened2, size_opened2 = media_storage.open_blob_for_read_sync(
        isolated_media_dir, uuid.UUID(mid), f"{mid}.bin", 5242896
    )
    stream2 = media_api._MediaFileStream(fd_opened2, size_opened2, uuid.UUID(mid))
    resp2 = media_api._MediaStreamingResponse(stream2, status_code=200)

    async def fail_body_send(msg: dict[str, Any]) -> None:
        if msg["type"] == "http.response.body":
            raise RuntimeError("body send failed")

    with pytest.raises((RuntimeError, ExceptionGroup)):
        await resp2({"type": "http", "asgi": {"spec_version": "2.3"}}, idle_receive, fail_body_send)
    assert len(closed_fds) == 3

    # 3. Client disconnect during streaming closes descriptor cleanly
    fd_opened3, size_opened3 = media_storage.open_blob_for_read_sync(
        isolated_media_dir, uuid.UUID(mid), f"{mid}.bin", 5242896
    )
    stream3 = media_api._MediaFileStream(fd_opened3, size_opened3, uuid.UUID(mid))
    resp3 = media_api._MediaStreamingResponse(stream3, status_code=200)

    async def disconnect_receive() -> dict[str, Any]:
        return {"type": "http.disconnect"}

    async def slow_send(msg: dict[str, Any]) -> None:
        await asyncio.sleep(0.05)

    await resp3({"type": "http", "asgi": {"spec_version": "2.3"}}, disconnect_receive, slow_send)
    assert len(closed_fds) == 4

    # 4. Read OSError closes fd and never leaks secret path; mid-read truncation closes fd
    caplog.set_level(logging.WARNING)
    fd_opened4, size_opened4 = media_storage.open_blob_for_read_sync(
        isolated_media_dir, uuid.UUID(mid), f"{mid}.bin", 5242896
    )
    stream4 = media_api._MediaFileStream(fd_opened4, size_opened4, uuid.UUID(mid))
    secret_err_path = "/secret/blob/disk/path"
    monkeypatch.setattr(
        media_api,
        "read_blob_chunk_sync",
        lambda _fd, _sz: (_ for _ in ()).throw(OSError(errno.EIO, f"fail {secret_err_path}")),
    )
    with pytest.raises(RuntimeError, match="media_read_failed"):
        await stream4.__anext__()
    assert len(closed_fds) == 5
    assert secret_err_path not in caplog.text

    fd_opened5, size_opened5 = media_storage.open_blob_for_read_sync(
        isolated_media_dir, uuid.UUID(mid), f"{mid}.bin", 5242896
    )
    stream5 = media_api._MediaFileStream(fd_opened5, size_opened5, uuid.UUID(mid))
    monkeypatch.setattr(media_api, "read_blob_chunk_sync", lambda _fd, _sz: b"")
    with pytest.raises(RuntimeError, match="media_read_truncated"):
        await stream5.__anext__()
    assert len(closed_fds) == 6


async def test_postgresql_cleanup_skips_externally_locked_row_and_cleans_later(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
) -> None:
    """Deterministic PG test: external FOR UPDATE lock causes cleanup to skip row, then clean."""
    if not get_settings().sqlalchemy_url.startswith("postgresql"):
        pytest.skip("PostgreSQL-only external FOR UPDATE SKIP LOCKED test")

    _, _, hdr_a = await _register_and_login(client, "pglk_a")
    uid_b, _, _ = await _register_and_login(client, "pglk_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    ids = [
        uuid.UUID(await _upload_sample(client, hdr_a, conv_id, f"lk-{i}".encode()))
        for i in range(3)
    ]
    ids.sort()
    locked_id = ids[1]
    unlocked_ids = {ids[0], ids[2]}

    past = datetime.now(UTC) - timedelta(hours=1)
    for r in (await db_session.execute(select(Media))).scalars().all():
        r.expires_at = past
    await db_session.commit()

    # External session holds a genuine PostgreSQL row-level FOR UPDATE lock on locked_id
    factory = get_session_factory()
    async with factory() as ext_session:
        locked_row = (
            await ext_session.execute(
                select(Media).where(Media.id == locked_id).with_for_update()
            )
        ).scalar_one()
        assert locked_row.id == locked_id

        # Cleanup skips locked_id and deletes the 2 unlocked rows
        deleted_1 = await delete_expired_media(
            now=datetime.now(UTC),
            media_dir=isolated_media_dir,
            batch_size=2,
        )
        assert deleted_1 == 2
        for uid in unlocked_ids:
            assert not (isolated_media_dir / f"{uid}.bin").exists()
        assert (isolated_media_dir / f"{locked_id}.bin").is_file()

        await ext_session.commit()

    # Lock released: subsequent cleanup run deletes the previously locked row & file
    deleted_2 = await delete_expired_media(
        now=datetime.now(UTC),
        media_dir=isolated_media_dir,
        batch_size=2,
    )
    assert deleted_2 == 1
    assert not (isolated_media_dir / f"{locked_id}.bin").exists()
    assert await _media_count(db_session) == 0


async def test_cleanup_boundaries_db_rollback_retry_and_loop_errors(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Test exact expires_at boundary, null expiry, lock skip, DB rollback retry, and loop."""
    with pytest.raises(ValueError):
        await delete_expired_media(batch_size=0)

    _, _, hdr_a = await _register_and_login(client, "cb_a")
    uid_b, _, _ = await _register_and_login(client, "cb_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    exact_id = uuid.UUID(await _upload_sample(client, hdr_a, conv_id, b"exact"))
    null_exp_id = uuid.UUID(await _upload_sample(client, hdr_a, conv_id, b"null-exp"))
    future_id = uuid.UUID(await _upload_sample(client, hdr_a, conv_id, b"future"))

    now = datetime.now(UTC)
    for mid, exp in (
        (exact_id, now),
        (null_exp_id, None),
        (future_id, now + timedelta(seconds=1)),
    ):
        row = (await db_session.execute(select(Media).where(Media.id == mid))).scalar_one()
        row.expires_at = exp
    await db_session.commit()

    # Held in-process lock returns 0 immediately
    held = asyncio.Lock()
    await held.acquire()
    assert await delete_expired_media(now=now, media_dir=isolated_media_dir, lock=held) == 0
    held.release()

    # Simulate DB commit failure AFTER file unlink -> row remains retry-safe for next run
    real_commit = AsyncSession.commit
    fail_once = {"flag": True}

    async def fail_first_commit(self: AsyncSession) -> None:
        if fail_once["flag"]:
            fail_once["flag"] = False
            raise OperationalError("COMMIT", {}, Exception("transient commit fail"))
        await real_commit(self)

    monkeypatch.setattr(AsyncSession, "commit", fail_first_commit)
    assert await delete_expired_media(now=now, media_dir=isolated_media_dir) == 0
    assert not (isolated_media_dir / f"{exact_id}.bin").exists()
    assert await _media_count(db_session) == 3  # exact_id DB row still present
    monkeypatch.undo()

    # Subsequent cleanup run deletes exact_id DB row safely via missing-file tolerance
    assert await delete_expired_media(now=now, media_dir=isolated_media_dir) == 1
    remaining = {r.id for r in (await db_session.execute(select(Media))).scalars().all()}
    assert remaining == {null_exp_id, future_id}

    # Loop recovers from error after sleep & propagates CancelledError on immediate run
    async def cancel_immediate(**kwargs: Any) -> int:
        raise asyncio.CancelledError()

    monkeypatch.setattr(media_cleanup, "delete_expired_media", cancel_immediate)
    with pytest.raises(asyncio.CancelledError):
        await media_cleanup_loop(interval_seconds=0.01, run_immediately=True)

    calls = 0
    recovered = asyncio.Event()

    async def fail_then_ok(**kwargs: Any) -> int:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("periodic boom")
        recovered.set()
        return 0

    monkeypatch.setattr(media_cleanup, "delete_expired_media", fail_then_ok)
    loop_task = asyncio.create_task(
        media_cleanup_loop(interval_seconds=0.01, run_immediately=False)
    )
    await asyncio.wait_for(recovered.wait(), timeout=2.0)
    loop_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await loop_task


async def test_additional_security_error_and_cancellation_edge_cases(
    client: AsyncClient,
    db_session: AsyncSession,
    isolated_media_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cover remaining security-critical storage, reconciliation, stream, and cleanup paths."""
    _, _, hdr_a = await _register_and_login(client, "edge_a")
    uid_b, _, _ = await _register_and_login(client, "edge_b")
    conv_id = await _create_conversation(client, hdr_a, uid_b)

    # 1. Overlong (>64 chars) conversation_id rejected cleanly
    r_long_uuid = await client.post(
        "/media",
        data={"conversation_id": "a" * 65},
        files={"file": ("a.bin", b"abc", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_long_uuid.status_code == 422
    assert r_long_uuid.json() == {"detail": "invalid_conversation_id"}

    # 2. Request.form compatibility fallback when Request.form is wrapped
    from starlette.requests import Request as StarletteRequest

    orig_form = StarletteRequest.form
    wrapped_called = {"flag": False}

    async def wrapped_form(self: StarletteRequest, **kwargs: Any) -> Any:
        wrapped_called["flag"] = True
        return await orig_form(self, **kwargs)

    monkeypatch.setattr(StarletteRequest, "form", wrapped_form)
    mid_wrap = await _upload_sample(client, hdr_a, conv_id, b"wrapped-form-ok")
    assert wrapped_called["flag"] is True
    monkeypatch.undo()

    # 3. Real _reconcile_media_row_exists cancellation & probe exception handling
    probe_started = asyncio.Event()
    probe_release = asyncio.Event()
    probe_finished = asyncio.Event()

    class HangingSession:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: Any) -> None:
            probe_finished.set()

        async def scalar(self, *args: Any) -> Any:
            probe_started.set()
            await probe_release.wait()
            return None

    class FailingSession:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: Any) -> None:
            pass

        async def scalar(self, *args: Any) -> Any:
            raise OperationalError("SELECT", {}, Exception("probe down"))

    monkeypatch.setattr(media_api, "get_session_factory", lambda: lambda: FailingSession())
    assert await media_api._reconcile_media_row_exists(db_session, uuid.uuid4()) is None

    monkeypatch.setattr(media_api, "get_session_factory", lambda: lambda: HangingSession())
    rec_task = asyncio.create_task(
        media_api._reconcile_media_row_exists(db_session, uuid.uuid4())
    )
    await asyncio.wait_for(probe_started.wait(), timeout=2.0)
    rec_task.cancel()
    await asyncio.sleep(0.01)
    assert not probe_finished.is_set()
    probe_release.set()
    with pytest.raises(asyncio.CancelledError):
        await rec_task
    assert probe_finished.is_set()
    monkeypatch.undo()

    # 4. create_exclusive_blob_sync cleans up newly created file if first-chunk write fails
    fail_id = uuid.uuid4()
    monkeypatch.setattr(
        media_storage,
        "write_all_sync",
        lambda _fd, _data: (_ for _ in ()).throw(OSError(errno.ENOSPC, "disk full")),
    )
    with pytest.raises(OSError):
        media_storage.create_exclusive_blob_sync(isolated_media_dir, fail_id, b"abc")
    assert not (isolated_media_dir / f"{fail_id}.bin").exists()
    monkeypatch.undo()

    # 5. fsync_and_close_sync([None]) no-op & delete_media_blob_sync on missing dir
    media_storage.fsync_and_close_sync([None])
    assert (
        media_storage.delete_media_blob_sync(tmp_path / "does_not_exist", fail_id, f"{fail_id}.bin")
        == "missing"
    )

    # 6. Directory replacement vs file replacement detected by close_and_unlink_owned_blob_sync
    own_id = uuid.uuid4()
    c_box: list[tuple[Path, str]] = []
    f_box: list[int | None] = [None]
    id_box: list[tuple[tuple[int, int], tuple[int, int]]] = []
    rdir, rname, _ = media_storage.create_exclusive_blob_sync(
        isolated_media_dir, own_id, b"owned", c_box, f_box, id_box
    )
    media_storage.fsync_and_close_sync(f_box)
    real_dir_id, _real_file_id = id_box[0]
    with pytest.raises(media_storage.UnsafeMediaPathError, match="media_blob_replaced"):
        media_storage.close_and_unlink_owned_blob_sync(
            rdir, rname, None, expected_identity=(real_dir_id, (0, 0))
        )
    with pytest.raises(media_storage.UnsafeMediaPathError, match="media_dir_replaced"):
        media_storage.close_and_unlink_owned_blob_sync(
            rdir, rname, None, expected_identity=((0, 0), _real_file_id)
        )
    media_storage.close_and_unlink_owned_blob_sync(rdir, rname, None, expected_identity=id_box[0])
    assert not (rdir / rname).exists()

    # 7. Upload cleanup OSError in finally & download response creation failure closes fd
    def fail_unlink_cleanup(*args: Any, **kwargs: Any) -> None:
        raise OSError(errno.EIO, "cleanup failed")

    monkeypatch.setattr(media_api, "close_and_unlink_owned_blob_sync", fail_unlink_cleanup)
    monkeypatch.setattr(
        media_storage.os,
        "fsync",
        lambda _fd: (_ for _ in ()).throw(OSError(errno.EIO, "fsync boom")),
    )
    r_clean_err = await client.post(
        "/media",
        data={"conversation_id": conv_id},
        files={"file": ("c.bin", b"cleanup-fail", "application/octet-stream")},
        headers=hdr_a,
    )
    assert r_clean_err.status_code == 500
    monkeypatch.undo()

    # _MediaFileStream.aclose OSError tolerated & download constructor failure closes fd
    closed_fds: list[int] = []
    real_close = media_api.close_fd_sync

    def fail_close(fd: int) -> None:
        closed_fds.append(fd)
        real_close(fd)
        raise OSError(errno.EIO, "close fail")

    fd_a, sz_a = media_storage.open_blob_for_read_sync(
        isolated_media_dir, uuid.UUID(mid_wrap), f"{mid_wrap}.bin", 5242896
    )
    monkeypatch.setattr(media_api, "close_fd_sync", fail_close)
    st = media_api._MediaFileStream(fd_a, sz_a, uuid.UUID(mid_wrap))
    await st.aclose()
    assert closed_fds == [fd_a]
    monkeypatch.undo()

    monkeypatch.setattr(
        media_api,
        "_MediaStreamingResponse",
        lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("resp init fail")),
    )
    with pytest.raises(RuntimeError, match="resp init fail"):
        await client.get(f"/media/{mid_wrap}", headers=hdr_a)
    monkeypatch.undo()

    # 8. Open blob size == 0 on disk rejected as invalid_media_file_size -> 404
    (isolated_media_dir / f"{mid_wrap}.bin").write_bytes(b"")
    assert (await client.get(f"/media/{mid_wrap}", headers=hdr_a)).status_code == 404

    # 9. Exercise fallback containment path (_SUPPORTS_DIR_FD=False) cleanly
    monkeypatch.setattr(media_storage, "_SUPPORTS_DIR_FD", False)
    fb_id = uuid.uuid4()
    fb_dir, fb_name, fb_wfd = media_storage.create_exclusive_blob_sync(
        isolated_media_dir, fb_id, b"fallback-bytes"
    )
    media_storage.fsync_and_close_sync(fb_wfd)
    fb_fd, fb_sz = media_storage.open_blob_for_read_sync(
        isolated_media_dir, fb_id, fb_name, 5242896
    )
    assert fb_sz == 14
    media_storage.close_fd_sync(fb_fd)
    assert media_storage.delete_media_blob_sync(isolated_media_dir, fb_id, fb_name) == "deleted"
    monkeypatch.undo()

    # 10. Helper UTC normalization & delete_expired_media clock + cancellation rollback
    naive = datetime(2026, 1, 1, 12, 0, 0)
    assert media_api._ensure_utc(naive).tzinfo == UTC
    assert media_cleanup._ensure_utc(naive).tzinfo == UTC

    assert (
        await delete_expired_media(
            clock=lambda: datetime.now(UTC) - timedelta(days=1),
            media_dir=isolated_media_dir,
        )
        == 0
    )

    row = (
        await db_session.execute(select(Media).where(Media.id == uuid.UUID(mid_wrap)))
    ).scalar_one()
    row.expires_at = datetime.now(UTC) - timedelta(minutes=1)
    await db_session.commit()

    monkeypatch.setattr(
        media_cleanup,
        "delete_media_blob_sync",
        lambda *a, **kw: (_ for _ in ()).throw(asyncio.CancelledError()),
    )
    with pytest.raises(asyncio.CancelledError):
        await delete_expired_media(now=datetime.now(UTC), media_dir=isolated_media_dir)


@pytest.mark.parametrize("case", ["missing_message", "conv_mismatch", "bad_uploader"])
def test_migration_downgrade_refuses_inconsistent_rows_without_data_or_schema_loss(
    tmp_path: Path,
    case: str,
) -> None:
    """Downgrade fails closed before DDL on missing msg, conv mismatch, or invalid uploader."""
    db_file = tmp_path / f"mig_down_refuse_{case}.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    assert _run_alembic(db_url, "upgrade", "b7c4e91f2a30").returncode == 0

    u1, u2, u3 = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex
    ua12, ub12 = sorted([u1, u2])
    ua23, ub23 = sorted([u2, u3])
    conv12, conv23 = uuid.uuid4().hex, uuid.uuid4().hex
    msg_conv12, msg_conv23 = uuid.uuid4().hex, uuid.uuid4().hex
    valid_med, bad_med = uuid.uuid4().hex, uuid.uuid4().hex

    conn = sqlite3.connect(db_file)
    try:
        conn.executemany(
            "INSERT INTO users (user_id, username, password_hash, display_name) "
            "VALUES (?, ?, ?, ?)",
            [(u1, "dr_a", "h", "A"), (u2, "dr_b", "h", "B"), (u3, "dr_c", "h", "C")],
        )
        conn.executemany(
            "INSERT INTO conversations (id, user_a_id, user_b_id) VALUES (?, ?, ?)",
            [(conv12, ua12, ub12), (conv23, ua23, ub23)],
        )
        conn.executemany(
            "INSERT INTO messages (id, conversation_id, sender_id, client_msg_id) "
            "VALUES (?, ?, ?, ?)",
            [
                (msg_conv12, conv12, u1, uuid.uuid4().hex),
                (msg_conv23, conv23, u2, uuid.uuid4().hex),
            ],
        )
        # Keep one valid linked row to prove failed downgrade preserves existing data
        conn.execute(
            "INSERT INTO media (id, conversation_id, message_id, uploader_id, storage_path, "
            "mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                valid_med,
                conv12,
                msg_conv12,
                u1,
                f"{valid_med}.bin",
                "application/octet-stream",
                512,
                b"v" * 32,
            ),
        )
        if case == "missing_message":
            conn.execute(
                "INSERT INTO media (id, conversation_id, message_id, uploader_id, storage_path, "
                "mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    bad_med,
                    conv12,
                    uuid.uuid4().hex,
                    u1,
                    f"{bad_med}.bin",
                    "application/octet-stream",
                    256,
                    b"m" * 32,
                ),
            )
            expected_msg = "missing message"
        elif case == "conv_mismatch":
            conn.execute(
                "INSERT INTO media (id, conversation_id, message_id, uploader_id, storage_path, "
                "mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    bad_med,
                    conv12,
                    msg_conv23,
                    u2,
                    f"{bad_med}.bin",
                    "application/octet-stream",
                    256,
                    b"c" * 32,
                ),
            )
            expected_msg = "differing from their linked message"
        else:
            # u3 is NOT a participant in conv12 / msg_conv12
            conn.execute(
                "INSERT INTO media (id, conversation_id, message_id, uploader_id, storage_path, "
                "mime_type, size_bytes, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    bad_med,
                    conv12,
                    msg_conv12,
                    u3,
                    f"{bad_med}.bin",
                    "application/octet-stream",
                    256,
                    b"u" * 32,
                ),
            )
            expected_msg = "not a participant"
        conn.commit()
    finally:
        conn.close()

    res_down = _run_alembic(db_url, "downgrade", "0ad9f58808b1")
    assert res_down.returncode != 0
    assert expected_msg in res_down.stderr
    assert bad_med not in res_down.stderr
    assert valid_med not in res_down.stderr

    # Verify schema and all rows remain completely unchanged after refused downgrade
    conn = sqlite3.connect(db_file)
    try:
        cols = {c[1] for c in conn.execute("PRAGMA table_info(media)").fetchall()}
        assert "conversation_id" in cols
        idxs = {r[1] for r in conn.execute("PRAGMA index_list(media)").fetchall()}
        assert {"ix_media_conversation_id", "ix_media_expires_at"}.issubset(idxs)
        rows = conn.execute("SELECT id, conversation_id FROM media ORDER BY id").fetchall()
        assert len(rows) == 2
        assert {r[0] for r in rows} == {valid_med, bad_med}
        # Remove only the inconsistent row -> valid linked media downgrades & re-upgrades cleanly
        conn.execute("DELETE FROM media WHERE id = ?", (bad_med,))
        conn.commit()
    finally:
        conn.close()

    assert _run_alembic(db_url, "downgrade", "0ad9f58808b1").returncode == 0
    up_again = _run_alembic(db_url, "upgrade", "head")
    assert up_again.returncode == 0, up_again.stderr
    conn = sqlite3.connect(db_file)
    try:
        row = conn.execute(
            "SELECT conversation_id FROM media WHERE id = ?", (valid_med,)
        ).fetchone()
        assert row is not None and row[0] == conv12
    finally:
        conn.close()
