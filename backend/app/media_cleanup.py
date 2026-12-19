"""Scheduled expired-media cleanup worker (P6.2).

Operational notes:
- In-process concurrency is guarded by an event-loop-scoped ``asyncio.Lock`` so overlapping
  runs in the same worker process skip immediately.
- Multi-worker / multi-replica deployments sharing a PostgreSQL database use ``FOR UPDATE SKIP
  LOCKED`` so concurrent workers process disjoint rows, and MUST share the same underlying
  ``MEDIA_DIR`` volume/filesystem.
- Uses deterministic keyset pagination ordered by ``Media.id ASC`` so rows experiencing
  permanent or retryable filesystem failures are deferred to the next scheduled run rather
  than creating an infinite loop or starving subsequent expired rows.
"""
from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import Callable
from contextlib import suppress
from datetime import UTC, datetime
from pathlib import Path
from weakref import WeakKeyDictionary

from sqlalchemy import delete, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import get_settings
from app.core.db import get_session_factory
from app.core.media_storage import (
    UnsafeMediaPathError,
    delete_media_blob_sync,
    run_fs_uninterruptible,
)
from app.models.media import Media

log = logging.getLogger("nullspace.media_cleanup")

DEFAULT_CLEANUP_BATCH_SIZE = 100

_LOOP_LOCKS: WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock] = WeakKeyDictionary()


def _get_loop_lock() -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    lock = _LOOP_LOCKS.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _LOOP_LOCKS[loop] = lock
    return lock


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


async def delete_expired_media(
    *,
    now: datetime | None = None,
    clock: Callable[[], datetime] | None = None,
    session_factory: async_sessionmaker[AsyncSession] | None = None,
    media_dir: str | Path | None = None,
    batch_size: int = DEFAULT_CLEANUP_BATCH_SIZE,
    lock: asyncio.Lock | None = None,
) -> int:
    """Delete expired media blobs and their database rows in bounded keyset-paginated batches."""
    if batch_size < 1:
        raise ValueError("batch_size must be >= 1")

    active_lock = lock if lock is not None else _get_loop_lock()
    if active_lock.locked():
        return 0

    async with active_lock:
        if now is not None:
            current_now = _ensure_utc(now)
        elif clock is not None:
            current_now = _ensure_utc(clock())
        else:
            current_now = datetime.now(UTC)

        factory = session_factory if session_factory is not None else get_session_factory()
        target_media_dir = media_dir if media_dir is not None else get_settings().media_dir

        deleted_total = 0
        last_id: uuid.UUID | None = None

        while True:
            async with factory() as session:
                try:
                    stmt = (
                        select(Media)
                        .where(
                            Media.expires_at.is_not(None),
                            Media.expires_at <= current_now,
                        )
                        .order_by(Media.id.asc())
                        .limit(batch_size)
                    )
                    if last_id is not None:
                        stmt = stmt.where(Media.id > last_id)

                    bind = session.get_bind()
                    if getattr(getattr(bind, "dialect", None), "name", None) == "postgresql":
                        stmt = stmt.with_for_update(skip_locked=True)

                    rows = list((await session.execute(stmt)).scalars().all())
                    if not rows:
                        await session.rollback()
                        break

                    last_id = rows[-1].id
                    deletable_ids: list[uuid.UUID] = []

                    for row in rows:
                        if row.expires_at is None or _ensure_utc(row.expires_at) > current_now:
                            continue
                        try:
                            outcome = await run_fs_uninterruptible(
                                delete_media_blob_sync,
                                target_media_dir,
                                row.id,
                                row.storage_path,
                            )
                            if outcome in ("deleted", "missing"):
                                deletable_ids.append(row.id)
                        except UnsafeMediaPathError as exc:
                            log.warning(
                                "cleanup skipped unsafe media entry: media_id=%s error_type=%s",
                                row.id,
                                type(exc).__name__,
                            )
                        except OSError as exc:
                            log.warning(
                                "cleanup deferred media row after filesystem error: "
                                "media_id=%s error_type=%s errno=%s",
                                row.id,
                                type(exc).__name__,
                                getattr(exc, "errno", None),
                            )

                    if deletable_ids:
                        await session.execute(
                            delete(Media).where(Media.id.in_(deletable_ids))
                        )
                        await session.commit()
                        deleted_total += len(deletable_ids)
                    else:
                        await session.rollback()

                except asyncio.CancelledError:
                    with suppress(BaseException):
                        await session.rollback()
                    raise
                except SQLAlchemyError as exc:
                    with suppress(BaseException):
                        await session.rollback()
                    log.warning(
                        "cleanup batch aborted on database error: error_type=%s",
                        type(exc).__name__,
                    )
                    break

        if deleted_total > 0:
            log.info("expired media cleanup completed: deleted_rows=%s", deleted_total)
        return deleted_total


async def media_cleanup_loop(
    interval_seconds: float | None = None,
    *,
    clock: Callable[[], datetime] | None = None,
    session_factory: async_sessionmaker[AsyncSession] | None = None,
    media_dir: str | Path | None = None,
    run_immediately: bool = False,
) -> None:
    """Periodic cleanup loop; recovers from ordinary errors and never swallows CancelledError."""
    interval = (
        interval_seconds
        if interval_seconds is not None
        else float(get_settings().media_cleanup_interval_seconds)
    )

    if run_immediately:
        try:
            await delete_expired_media(
                clock=clock,
                session_factory=session_factory,
                media_dir=media_dir,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("scheduled media cleanup failed: error_type=%s", type(exc).__name__)

    while True:
        await asyncio.sleep(interval)
        try:
            await delete_expired_media(
                clock=clock,
                session_factory=session_factory,
                media_dir=media_dir,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("scheduled media cleanup failed: error_type=%s", type(exc).__name__)
