"""Safe, non-blocking filesystem helpers for encrypted media blob storage.

Platform notes:
- On POSIX/Linux (target production and Docker runtime), operations enforce directory-descriptor
  confinement (``dir_fd``) and kernel ``O_NOFOLLOW`` when opening directories and files.
- On Windows (local development), ``os.O_NOFOLLOW`` and ``dir_fd`` are unsupported by the OS
  runtime; containment is enforced via strict canonical ``<uuid>.bin`` filename validation,
  ``os.lstat`` symlink rejection, resolved parent equality checks, and ``os.fstat`` regular-file
  checks on the opened descriptor.
"""
from __future__ import annotations

import asyncio
import os
import stat
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any, TypeVar

T = TypeVar("T")

DEFAULT_IO_CHUNK_BYTES = 65536

_SUPPORTS_DIR_FD = os.open in os.supports_dir_fd and os.unlink in os.supports_dir_fd
_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
_O_BINARY = getattr(os, "O_BINARY", 0)


class MediaStorageError(Exception):
    """Base sanitized exception for media storage operations (never contains raw paths)."""


class UnsafeMediaPathError(MediaStorageError):
    """Raised when a storage path, symlink, or file type fails safety validation."""


async def run_fs_uninterruptible(func: Callable[..., T], *args: Any) -> T:
    """Execute blocking filesystem I/O in a worker thread without racing on cancellation.

    If the awaiting coroutine is cancelled while the worker thread is still running, this
    waits for the worker thread to complete before re-raising ``CancelledError`` so caller
    cleanup never closes or unlinks a file concurrently with active thread I/O.
    """
    task = asyncio.create_task(asyncio.to_thread(func, *args))
    pending_exc: BaseException | None = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except BaseException as exc:
            if pending_exc is None:
                pending_exc = exc
    if task.done() and not task.cancelled():
        # Retrieve any worker-thread exception so repeated cancellation never leaves it unhandled.
        task.exception()
    if pending_exc is not None:
        raise pending_exc
    return task.result()


def expected_storage_filename(media_id: uuid.UUID) -> str:
    """Return the canonical relative filename derived solely from the server UUID."""
    return f"{media_id}.bin"


def validate_storage_path(media_id: uuid.UUID, storage_path: str) -> str:
    """Validate that storage_path matches the exact canonical ``<uuid>.bin`` filename."""
    expected = expected_storage_filename(media_id)
    if (
        not isinstance(storage_path, str)
        or "/" in storage_path
        or "\\" in storage_path
        or "\x00" in storage_path
        or storage_path != expected
    ):
        raise UnsafeMediaPathError("invalid_storage_path")
    return expected


def resolve_safe_media_dir(media_dir: str | Path, *, create: bool = False) -> Path:
    """Validate and resolve the configured media directory, rejecting symlinks/non-dirs."""
    raw = str(media_dir) if isinstance(media_dir, Path) else media_dir
    if not isinstance(raw, str) or not raw.strip():
        raise UnsafeMediaPathError("invalid_media_dir")

    dir_path = Path(raw)
    if create:
        os.makedirs(dir_path, mode=0o700, exist_ok=True)

    st = os.lstat(dir_path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise UnsafeMediaPathError("unsafe_media_dir")

    return dir_path.resolve(strict=True)


def _open_dir_fd_sync(resolved_dir: Path) -> int | None:
    """Open a directory file descriptor on POSIX platforms supporting dir_fd."""
    if not _SUPPORTS_DIR_FD:
        return None
    flags = os.O_RDONLY | _O_DIRECTORY | _O_NOFOLLOW
    dir_fd = os.open(resolved_dir, flags)
    try:
        st = os.fstat(dir_fd)
        if not stat.S_ISDIR(st.st_mode):
            raise UnsafeMediaPathError("unsafe_media_dir")
    except BaseException:
        os.close(dir_fd)
        raise
    return dir_fd


def write_all_sync(fd: int, data: bytes) -> None:
    """Write all bytes to ``fd``, looping cleanly on partial writes."""
    view = memoryview(data)
    written = 0
    total = len(data)
    while written < total:
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError("short write on media blob")
        written += n


def _unlink_in_dir_sync(
    resolved_dir: Path,
    filename: str,
    dir_fd: int | None = None,
    *,
    expected_dir_id: tuple[int, int] | None = None,
    expected_file_id: tuple[int, int] | None = None,
) -> None:
    """Unlink ``filename`` strictly inside ``resolved_dir`` without raising on missing."""
    try:
        if dir_fd is not None and os.unlink in os.supports_dir_fd:
            if expected_dir_id is not None:
                dst = os.fstat(dir_fd)
                if (dst.st_dev, dst.st_ino) != expected_dir_id:
                    raise UnsafeMediaPathError("media_dir_replaced")
            if expected_file_id is not None:
                fst = os.lstat(filename, dir_fd=dir_fd)
                if (fst.st_dev, fst.st_ino) != expected_file_id:
                    raise UnsafeMediaPathError("media_blob_replaced")
            os.unlink(filename, dir_fd=dir_fd)
        elif _SUPPORTS_DIR_FD:
            opened_dir_fd = _open_dir_fd_sync(resolved_dir)
            try:
                assert opened_dir_fd is not None
                if expected_dir_id is not None:
                    dst = os.fstat(opened_dir_fd)
                    if (dst.st_dev, dst.st_ino) != expected_dir_id:
                        raise UnsafeMediaPathError("media_dir_replaced")
                if expected_file_id is not None:
                    fst = os.lstat(filename, dir_fd=opened_dir_fd)
                    if (fst.st_dev, fst.st_ino) != expected_file_id:
                        raise UnsafeMediaPathError("media_blob_replaced")
                os.unlink(filename, dir_fd=opened_dir_fd)
            finally:
                if opened_dir_fd is not None:
                    os.close(opened_dir_fd)
        else:
            target = resolved_dir / filename
            if target.resolve(strict=False).parent != resolved_dir:
                raise UnsafeMediaPathError("path_escapes_media_dir")
            if expected_dir_id is not None:
                dst = os.stat(resolved_dir)
                if (dst.st_dev, dst.st_ino) != expected_dir_id:
                    raise UnsafeMediaPathError("media_dir_replaced")
            if expected_file_id is not None:
                fst = os.lstat(target)
                if (fst.st_dev, fst.st_ino) != expected_file_id:
                    raise UnsafeMediaPathError("media_blob_replaced")
            os.unlink(target)
    except FileNotFoundError:
        pass


def create_exclusive_blob_sync(
    media_dir: str | Path,
    media_id: uuid.UUID,
    first_chunk: bytes,
    created_box: list[tuple[Path, str]] | None = None,
    fd_box: list[int | None] | None = None,
    identity_box: list[tuple[tuple[int, int], tuple[int, int]]] | None = None,
) -> tuple[Path, str, int]:
    """Exclusively create ``<media_id>.bin`` and write ``first_chunk``.

    Never overwrites or unlinks a pre-existing file if ``O_CREAT | O_EXCL`` raises
    ``FileExistsError``. If writing ``first_chunk`` fails after exclusive creation, closes
    and unlinks only the newly created file before re-raising.
    If ``created_box`` and ``fd_box`` are provided, records ``(resolved_dir, filename)``
    and ``fd_box[0] = fd`` once opened and written so callers can clean up safely on cancel.
    """
    resolved_dir = resolve_safe_media_dir(media_dir, create=True)
    filename = expected_storage_filename(media_id)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | _O_NOFOLLOW | _O_BINARY

    dir_fd = _open_dir_fd_sync(resolved_dir)
    fd: int | None = None
    created = False
    try:
        if dir_fd is not None:
            dir_st = os.fstat(dir_fd)
            fd = os.open(filename, flags, 0o600, dir_fd=dir_fd)
        else:
            dir_st = os.stat(resolved_dir)
            target = resolved_dir / filename
            if target.resolve(strict=False).parent != resolved_dir:
                raise UnsafeMediaPathError("path_escapes_media_dir")
            fd = os.open(target, flags, 0o600)
        created = True

        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeMediaPathError("non_regular_media_file")

        write_all_sync(fd, first_chunk)
        if fd_box is not None:
            fd_box[0] = fd
        if created_box is not None:
            created_box.append((resolved_dir, filename))
        if identity_box is not None:
            identity_box.append(((dir_st.st_dev, dir_st.st_ino), (st.st_dev, st.st_ino)))
        return resolved_dir, filename, fd
    except BaseException:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if created:
            try:
                _unlink_in_dir_sync(resolved_dir, filename, dir_fd=dir_fd)
            except OSError:
                pass
        raise
    finally:
        if dir_fd is not None:
            try:
                os.close(dir_fd)
            except OSError:
                pass


def write_blob_chunk_sync(fd: int, chunk: bytes) -> None:
    """Write a bounded chunk to an exclusively owned media descriptor."""
    write_all_sync(fd, chunk)


def fsync_and_close_sync(fd_or_box: int | list[int | None]) -> None:
    """Flush file contents to disk and always close the descriptor."""
    if isinstance(fd_or_box, list):
        fd = fd_or_box[0]
        if fd is None:
            return
        try:
            os.fsync(fd)
        finally:
            fd_or_box[0] = None
            os.close(fd)
    else:
        try:
            os.fsync(fd_or_box)
        finally:
            os.close(fd_or_box)


def close_and_unlink_owned_blob_sync(
    resolved_dir: Path | None,
    filename: str | None,
    fd: int | None,
    expected_identity: tuple[tuple[int, int], tuple[int, int]] | None = None,
) -> None:
    """Close any open descriptor and unlink a blob created and owned by the current operation."""
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
    if resolved_dir is not None and filename is not None:
        expected_dir_id, expected_file_id = (
            expected_identity if expected_identity is not None else (None, None)
        )
        _unlink_in_dir_sync(
            resolved_dir,
            filename,
            expected_dir_id=expected_dir_id,
            expected_file_id=expected_file_id,
        )


def open_blob_for_read_sync(
    media_dir: str | Path,
    media_id: uuid.UUID,
    storage_path: str,
    max_media_bytes: int,
) -> tuple[int, int]:
    """Safely open and validate a stored media blob descriptor for streaming download.

    Returns ``(fd, actual_size_bytes)``. Rejects unsafe filenames, symlinks, non-regular
    files, and empty/oversized files before returning.
    """
    filename = validate_storage_path(media_id, storage_path)
    resolved_dir = resolve_safe_media_dir(media_dir, create=False)
    # O_NONBLOCK prevents open() from blocking indefinitely on a FIFO/device before fstat runs.
    flags = os.O_RDONLY | _O_NOFOLLOW | _O_NONBLOCK | _O_BINARY

    dir_fd = _open_dir_fd_sync(resolved_dir)
    fd: int | None = None
    try:
        if dir_fd is not None:
            fd = os.open(filename, flags, dir_fd=dir_fd)
        else:
            target = resolved_dir / filename
            lst = os.lstat(target)
            if stat.S_ISLNK(lst.st_mode):
                raise UnsafeMediaPathError("symlink_rejected")
            if target.resolve(strict=False).parent != resolved_dir:
                raise UnsafeMediaPathError("path_escapes_media_dir")
            fd = os.open(target, flags)

        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeMediaPathError("non_regular_media_file")

        actual_size = int(st.st_size)
        if actual_size <= 0 or actual_size > max_media_bytes:
            raise UnsafeMediaPathError("invalid_media_file_size")

        return fd, actual_size
    except BaseException:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        raise
    finally:
        if dir_fd is not None:
            try:
                os.close(dir_fd)
            except OSError:
                pass


def read_blob_chunk_sync(fd: int, size: int) -> bytes:
    """Read up to ``size`` bytes from an open media descriptor."""
    return os.read(fd, size)


def close_fd_sync(fd: int) -> None:
    """Close an open media file descriptor."""
    os.close(fd)


def delete_media_blob_sync(
    media_dir: str | Path,
    media_id: uuid.UUID,
    storage_path: str,
) -> str:
    """Validate and delete an expired media blob from ``media_dir``.

    Returns ``"deleted"`` or ``"missing"``. Raises ``UnsafeMediaPathError`` if the stored
    path is invalid, escapes ``media_dir``, or points to a symlink or non-regular file.
    """
    filename = validate_storage_path(media_id, storage_path)
    try:
        resolved_dir = resolve_safe_media_dir(media_dir, create=False)
    except FileNotFoundError:
        return "missing"

    dir_fd = _open_dir_fd_sync(resolved_dir)
    try:
        try:
            if dir_fd is not None:
                lst = os.lstat(filename, dir_fd=dir_fd)
            else:
                target = resolved_dir / filename
                lst = os.lstat(target)
                if target.resolve(strict=False).parent != resolved_dir:
                    raise UnsafeMediaPathError("path_escapes_media_dir")
        except FileNotFoundError:
            return "missing"

        if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
            raise UnsafeMediaPathError("unsafe_media_file_type")

        _unlink_in_dir_sync(resolved_dir, filename, dir_fd=dir_fd)
        return "deleted"
    finally:
        if dir_fd is not None:
            try:
                os.close(dir_fd)
            except OSError:
                pass
