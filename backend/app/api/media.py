"""Authenticated encrypted media upload and download endpoints (P6.2)."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import uuid
from contextlib import aclosing, suppress
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any, Self

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel
from python_multipart.multipart import parse_options_header
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from starlette.datastructures import FormData, UploadFile
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect
from starlette.requests import Request as StarletteRequest
from starlette.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from app.core.config import get_settings
from app.core.db import get_db, get_session_factory
from app.core.deps import get_current_user
from app.core.media_storage import (
    DEFAULT_IO_CHUNK_BYTES,
    MediaStorageError,
    UnsafeMediaPathError,
    close_and_unlink_owned_blob_sync,
    close_fd_sync,
    create_exclusive_blob_sync,
    fsync_and_close_sync,
    open_blob_for_read_sync,
    read_blob_chunk_sync,
    run_fs_uninterruptible,
    write_blob_chunk_sync,
)
from app.core.ratelimit import rate_limit
from app.models.conversation import Conversation
from app.models.media import Media
from app.models.user import User

router = APIRouter(prefix="/media", tags=["media"])
log = logging.getLogger("nullspace.media")

_MAX_UUID_COLLISION_ATTEMPTS = 3
_MAX_MULTIPART_TEXT_FIELD_BYTES = 1024
_ORIG_STARLETTE_FORM = StarletteRequest.form


class MediaUploadResponse(BaseModel):
    media_id: uuid.UUID


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _parse_canonical_uuid(raw: str) -> uuid.UUID:
    if len(raw) > 64:
        raise ValueError("uuid_too_long")
    parsed = uuid.UUID(raw)
    if raw.lower() != str(parsed):
        raise ValueError("non_canonical_uuid")
    return parsed


async def _reconcile_media_row_exists(
    session: AsyncSession,
    media_id: uuid.UUID,
) -> bool | None:
    """Probe a fresh database session to check whether a commit landed before failure/cancel."""
    bind = session.get_bind()
    if isinstance(bind, AsyncEngine):
        factory = async_sessionmaker(bind, expire_on_commit=False)
    else:
        factory = get_session_factory()

    async def _probe() -> bool:
        async with factory() as check_session:
            row = await check_session.scalar(select(Media.id).where(Media.id == media_id))
            return row is not None

    probe_task = asyncio.create_task(_probe())
    pending_cancel: asyncio.CancelledError | None = None
    while not probe_task.done():
        try:
            if pending_cancel is None:
                await asyncio.shield(probe_task)
            else:
                await asyncio.wait_for(asyncio.shield(probe_task), timeout=2.0)
        except asyncio.CancelledError as cancel_exc:
            if pending_cancel is None:
                pending_cancel = cancel_exc
        except TimeoutError:
            probe_task.cancel()
            with suppress(BaseException):
                await probe_task
            break
        except BaseException:
            break

    probe_exc = (
        probe_task.exception() if probe_task.done() and not probe_task.cancelled() else None
    )
    if pending_cancel is not None:
        raise pending_cancel
    if probe_exc is not None:
        return None
    return probe_task.result()


class _StrictMediaMultiPartParser(MultiPartParser):
    """MultiPartParser requiring a closing boundary and closing all temp files on any failure."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._ended = False

    def on_end(self) -> None:
        self._ended = True
        super().on_end()

    def _close_tracked_files(self, form: FormData | None = None) -> None:
        if form is not None:
            for _, value in form.multi_items():
                if isinstance(value, UploadFile):
                    with suppress(Exception):
                        value.file.close()
        for temp_file in self._files_to_close_on_error:
            with suppress(Exception):
                temp_file.close()

    async def parse(self) -> FormData:
        form: FormData | None = None
        try:
            form = await super().parse()
            if not self._ended:
                self._close_tracked_files(form)
                raise MultiPartException("Incomplete multipart data.")
            return form
        except BaseException:
            self._close_tracked_files(form)
            raise


async def _parse_media_form(request: Request) -> FormData:
    if type(request).form is not _ORIG_STARLETTE_FORM:
        return await request.form(
            max_files=1,
            max_fields=1,
            max_part_size=_MAX_MULTIPART_TEXT_FIELD_BYTES,
        )
    async with aclosing(request.stream()) as stream:
        parser = _StrictMediaMultiPartParser(
            request.headers,
            stream,
            max_files=1,
            max_fields=1,
            max_part_size=_MAX_MULTIPART_TEXT_FIELD_BYTES,
        )
        return await parser.parse()


class _MediaFileStream:
    """Bounded async chunk reader owning an open file descriptor with idempotent close."""

    def __init__(
        self,
        fd: int,
        total_size: int,
        media_id: uuid.UUID,
        chunk_size: int = DEFAULT_IO_CHUNK_BYTES,
    ) -> None:
        self._fd: int | None = fd
        self._remaining = total_size
        self._media_id = media_id
        self._chunk_size = chunk_size

    async def aclose(self) -> None:
        fd = self._fd
        if fd is not None:
            self._fd = None
            try:
                await run_fs_uninterruptible(close_fd_sync, fd)
            except OSError as exc:
                log.warning(
                    "media descriptor close failed: media_id=%s error_type=%s errno=%s",
                    self._media_id,
                    type(exc).__name__,
                    getattr(exc, "errno", None),
                )

    def __aiter__(self) -> Self:
        return self

    async def __anext__(self) -> bytes:
        if self._fd is None or self._remaining <= 0:
            await self.aclose()
            raise StopAsyncIteration

        to_read = min(self._chunk_size, self._remaining)
        try:
            chunk = await run_fs_uninterruptible(read_blob_chunk_sync, self._fd, to_read)
        except OSError as exc:
            await self.aclose()
            log.warning(
                "media stream read failed: media_id=%s error_type=%s errno=%s",
                self._media_id,
                type(exc).__name__,
                getattr(exc, "errno", None),
            )
            raise RuntimeError("media_read_failed") from None

        if not chunk:
            remaining = self._remaining
            await self.aclose()
            if remaining > 0:
                log.warning("media stream truncated unexpectedly: media_id=%s", self._media_id)
                raise RuntimeError("media_read_truncated")
            raise StopAsyncIteration

        self._remaining -= len(chunk)
        return chunk


class _MediaStreamingResponse(StreamingResponse):
    """StreamingResponse subclass that guarantees descriptor closure on disconnects/cancel."""

    def __init__(self, stream: _MediaFileStream, **kwargs: Any) -> None:
        super().__init__(stream, **kwargs)
        self._media_stream = stream

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._media_stream.aclose()


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    response_model=MediaUploadResponse,
    dependencies=[
        Depends(
            rate_limit(
                "media_upload",
                "rate_limit_media_upload_count",
                "rate_limit_media_upload_window",
                lambda _req, user: str(user.user_id),
            )
        )
    ],
)
async def upload_media(
    request: Request,
    current_user: Annotated[User, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> MediaUploadResponse:
    """Upload an opaque encrypted media blob for a conversation the caller belongs to."""
    settings = get_settings()
    user_id = current_user.user_id
    content_type_header = request.headers.get("content-type", "")
    content_type, _ = parse_options_header(content_type_header)
    if content_type.lower() != b"multipart/form-data":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="invalid_multipart",
        )

    form: FormData | None = None
    try:
        form = await _parse_media_form(request)
        items = form.multi_items()
        if (
            len(items) != 2
            or set(form.keys()) != {"conversation_id", "file"}
            or len(form.getlist("conversation_id")) != 1
            or len(form.getlist("file")) != 1
        ):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="invalid_multipart_fields",
            )

        raw_conv_id = form.get("conversation_id")
        raw_file = form.get("file")
        if not isinstance(raw_conv_id, str) or not isinstance(raw_file, UploadFile):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="invalid_multipart_fields",
            )

        try:
            conversation_id = _parse_canonical_uuid(raw_conv_id)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="invalid_conversation_id",
            ) from exc

        conv = (
            await session.execute(
                select(Conversation).where(Conversation.id == conversation_id)
            )
        ).scalar_one_or_none()
        if conv is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="conversation_not_found",
            )
        if user_id not in (conv.user_a_id, conv.user_b_id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="not_participant",
            )

        if raw_file.size is not None:
            if raw_file.size == 0:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="empty_media",
                )
            if raw_file.size > settings.max_media_bytes:
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail="media_too_large",
                )

        first_read_limit = min(DEFAULT_IO_CHUNK_BYTES, settings.max_media_bytes + 1)
        first_chunk = await raw_file.read(first_read_limit)
        if not first_chunk:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="empty_media",
            )

        total_bytes = len(first_chunk)
        if total_bytes > settings.max_media_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="media_too_large",
            )

        hasher = hashlib.sha256(first_chunk)

        created_box: list[tuple[Path, str]] = []
        identity_box: list[tuple[tuple[int, int], tuple[int, int]]] = []
        fd_box: list[int | None] = [None]
        media_id: uuid.UUID | None = None
        commit_attempted = False
        commit_succeeded = False
        rollback_confirmed = False

        try:
            for _attempt in range(_MAX_UUID_COLLISION_ATTEMPTS):
                candidate_id = uuid.uuid4()
                try:
                    await run_fs_uninterruptible(
                        create_exclusive_blob_sync,
                        settings.media_dir,
                        candidate_id,
                        first_chunk,
                        created_box,
                        fd_box,
                        identity_box,
                    )
                    media_id = candidate_id
                    break
                except FileExistsError:
                    log.warning(
                        "media uuid collision detected; retrying: candidate_id=%s",
                        candidate_id,
                    )
                    continue

            if media_id is None or not created_box or fd_box[0] is None:
                log.error(
                    "media upload failed due to repeated uuid collisions: user_id=%s",
                    user_id,
                )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="media_storage_error",
                )

            created_filename = created_box[0][1]
            while True:
                chunk = await raw_file.read(DEFAULT_IO_CHUNK_BYTES)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > settings.max_media_bytes:
                    raise HTTPException(
                        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                        detail="media_too_large",
                    )
                hasher.update(chunk)
                assert fd_box[0] is not None
                await run_fs_uninterruptible(write_blob_chunk_sync, fd_box[0], chunk)

            await run_fs_uninterruptible(fsync_and_close_sync, fd_box)

            now = datetime.now(UTC)
            expires_at = now + timedelta(hours=settings.media_ttl_hours)
            media_row = Media(
                id=media_id,
                conversation_id=conversation_id,
                message_id=None,
                uploader_id=user_id,
                storage_path=created_filename,
                mime_type="application/octet-stream",
                size_bytes=total_bytes,
                sha256=hasher.digest(),
                created_at=now,
                expires_at=expires_at,
            )
            session.add(media_row)

            commit_attempted = True
            try:
                await session.commit()
                commit_succeeded = True
            except BaseException as exc:
                rollback_succeeded = False
                pending_cancel: asyncio.CancelledError | None = (
                    exc if isinstance(exc, asyncio.CancelledError) else None
                )
                try:
                    await session.rollback()
                    rollback_succeeded = True
                except asyncio.CancelledError as cancel_exc:
                    if pending_cancel is None:
                        pending_cancel = cancel_exc
                except BaseException:
                    pass

                outcome: bool | None = None
                try:
                    outcome = await _reconcile_media_row_exists(session, media_id)
                except asyncio.CancelledError as cancel_exc:
                    if pending_cancel is None:
                        pending_cancel = cancel_exc

                if outcome is True:
                    commit_succeeded = True
                elif (
                    outcome is False
                    and rollback_succeeded
                    and not isinstance(exc, asyncio.CancelledError)
                    and pending_cancel is None
                ):
                    rollback_confirmed = True
                else:
                    log.warning(
                        "media commit outcome uncertain; preserving blob: "
                        "media_id=%s error_type=%s",
                        media_id,
                        type(pending_cancel or exc).__name__,
                    )

                if pending_cancel is not None:
                    raise pending_cancel from None
                raise

            log.info(
                "media uploaded: media_id=%s conversation_id=%s user_id=%s size_bytes=%s",
                media_id,
                conversation_id,
                user_id,
                total_bytes,
            )
            return MediaUploadResponse(media_id=media_id)

        except HTTPException:
            raise
        except asyncio.CancelledError:
            raise
        except (OSError, MediaStorageError) as exc:
            log.warning(
                "media storage error during upload: media_id=%s user_id=%s "
                "error_type=%s errno=%s",
                media_id,
                user_id,
                type(exc).__name__,
                getattr(exc, "errno", None),
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="media_storage_error",
            ) from None
        except SQLAlchemyError as exc:
            log.warning(
                "media database error during upload: media_id=%s user_id=%s error_type=%s",
                media_id,
                user_id,
                type(exc).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="media_storage_error",
            ) from None
        finally:
            box_dir: Path | None = None
            box_file: str | None = None
            box_fd: int | None = fd_box[0]
            box_identity = identity_box[0] if identity_box else None
            if created_box:
                box_dir, box_file = created_box[0]
            should_unlink = (
                box_file is not None
                and not commit_succeeded
                and (not commit_attempted or rollback_confirmed)
            )
            if should_unlink or box_fd is not None:
                try:
                    await run_fs_uninterruptible(
                        close_and_unlink_owned_blob_sync,
                        box_dir if should_unlink else None,
                        box_file if should_unlink else None,
                        box_fd,
                        box_identity if should_unlink else None,
                    )
                except (OSError, MediaStorageError) as exc:
                    log.warning(
                        "media cleanup after upload failure failed: media_id=%s "
                        "error_type=%s errno=%s",
                        media_id,
                        type(exc).__name__,
                        getattr(exc, "errno", None),
                    )

    except (ClientDisconnect, asyncio.CancelledError):
        raise
    except (StarletteHTTPException, MultiPartException) as exc:
        if isinstance(exc, HTTPException) and exc.status_code != status.HTTP_400_BAD_REQUEST:
            raise
        if isinstance(exc, HTTPException) and exc.detail in (
            "invalid_multipart",
            "invalid_multipart_fields",
            "invalid_conversation_id",
            "conversation_not_found",
            "not_participant",
            "empty_media",
            "media_too_large",
            "media_storage_error",
        ):
            raise
        log.warning(
            "invalid multipart upload rejected: user_id=%s error_type=%s",
            user_id,
            type(exc).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="invalid_multipart",
        ) from None
    finally:
        if form is not None:
            await form.close()


@router.get("/{id}", status_code=status.HTTP_200_OK)
async def download_media(
    id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> _MediaStreamingResponse:
    """Stream an encrypted media blob to an authorized conversation participant.

    Note: an already-authorized download whose descriptor has been opened may finish
    streaming bytes already read/transmitted if the blob expires or is unlinked concurrently.
    """
    settings = get_settings()
    row = (
        await session.execute(
            select(Media, Conversation)
            .join(Conversation, Conversation.id == Media.conversation_id)
            .where(Media.id == id)
        )
    ).one_or_none()

    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="media_not_found",
        )

    media, conv = row
    if current_user.user_id not in (conv.user_a_id, conv.user_b_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="not_participant",
        )

    now = datetime.now(UTC)
    if media.expires_at is not None and _ensure_utc(media.expires_at) <= now:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="media_not_found",
        )

    try:
        fd, actual_size = await run_fs_uninterruptible(
            open_blob_for_read_sync,
            settings.media_dir,
            media.id,
            media.storage_path,
            settings.max_media_bytes,
        )
    except (FileNotFoundError, UnsafeMediaPathError, OSError) as exc:
        log.warning(
            "media download unavailable: media_id=%s error_type=%s errno=%s",
            media.id,
            type(exc).__name__,
            getattr(exc, "errno", None),
        )
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="media_not_found",
        ) from None

    if actual_size != media.size_bytes:
        try:
            await run_fs_uninterruptible(close_fd_sync, fd)
        except OSError:
            pass
        log.warning(
            "media download size mismatch: media_id=%s expected=%s actual=%s",
            media.id,
            media.size_bytes,
            actual_size,
        )
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="media_not_found",
        )

    try:
        stream = _MediaFileStream(
            fd=fd,
            total_size=actual_size,
            media_id=media.id,
            chunk_size=DEFAULT_IO_CHUNK_BYTES,
        )
        return _MediaStreamingResponse(
            stream,
            status_code=status.HTTP_200_OK,
            media_type="application/octet-stream",
            headers={
                "Cache-Control": "no-store",
                "Content-Disposition": "attachment",
                "Content-Length": str(actual_size),
            },
        )
    except BaseException:
        try:
            await run_fs_uninterruptible(close_fd_sync, fd)
        except OSError:
            pass
        raise
