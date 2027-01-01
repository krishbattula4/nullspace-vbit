"""WebSocket Message Router for Nullspace.

Handles conversation validation, message persistence, recipient delivery,
and sender acknowledgment.
"""
import asyncio
import base64
import binascii
import logging
import uuid
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import WebSocket
from sqlalchemy import case, func, or_, select, update
from sqlalchemy.exc import IntegrityError

from app.core.config import get_settings
from app.core.db import get_session_factory
from app.core.ratelimit import limiter
from app.models.conversation import Conversation
from app.models.message import Message, MessageStatus
from app.models.message_version import MessageVersion, VersionAction
from app.ws.envelope import (
    MAX_BODY_BYTES,
    ClientDeleteFrame,
    ClientDeliveredFrame,
    ClientEditFrame,
    ClientMessageFrame,
    ClientReadFrame,
    EnvelopeError,
    ack_frame,
    delete_frame,
    delivered_frame,
    edit_frame,
    error_frame,
    message_frame,
    read_frame,
    validate_uuid_str,
)
from app.ws.registry import registry

log = logging.getLogger("nullspace.ws.router")

MAX_EDIT_RETRIES: int = 3
# Dedicated per-user receipt bucket shared by DELIVERED and READ, independent of
# ws_message so receipt bursts do not consume MESSAGE/EDIT allowance. Clients should
# retry rate_limited receipts with backoff so messages do not remain QUEUED, SENT, or unread.
DELIVERED_RATE_LIMIT_COUNT: int = 300
DELIVERED_RATE_LIMIT_WINDOW: int = 10
_READ_ELIGIBLE_STATUSES = (
    MessageStatus.SENT,
    MessageStatus.QUEUED,
    MessageStatus.DELIVERED,
)
_READ_ELIGIBLE_STATUS_VALUES = frozenset(s.value for s in _READ_ELIGIBLE_STATUSES)
_MESSAGES_IDEMPOTENCY_CONSTRAINT = "uq_messages_sender_id_client_msg_id"
_SQLITE_MESSAGES_IDEMPOTENCY_MSG = (
    "UNIQUE constraint failed: messages.sender_id, messages.client_msg_id"
)


def _ensure_utc(dt: datetime) -> datetime:
    """Normalize a datetime to timezone-aware UTC (SQLite may return naive UTC)."""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _format_iso_z(dt: datetime) -> str:
    """Format datetime into ISO 8601 UTC string ending with Z."""
    iso = _ensure_utc(dt).isoformat()
    if iso.endswith("+00:00"):
        return iso[:-6] + "Z"
    if not iso.endswith("Z"):
        return iso + "Z"
    return iso


def _is_ws_rate_limited(sender_id: uuid.UUID) -> bool:
    """Enforce per-user WebSocket message/edit sliding-window rate limit."""
    settings = get_settings()
    if not settings.rate_limit_enabled:
        return False
    allowed, _ = limiter.hit(
        "ws_message",
        str(sender_id),
        settings.rate_limit_ws_message_count,
        settings.rate_limit_ws_message_window,
    )
    return not allowed


def _is_ws_receipt_rate_limited(caller_id: uuid.UUID) -> bool:
    """Enforce shared per-user WebSocket receipt (DELIVERED/READ) sliding-window limit."""
    settings = get_settings()
    if not settings.rate_limit_enabled:
        return False
    allowed, _ = limiter.hit(
        "ws_receipt",
        str(caller_id),
        DELIVERED_RATE_LIMIT_COUNT,
        DELIVERED_RATE_LIMIT_WINDOW,
    )
    return not allowed


def _get_recipient_id(conversation: Conversation, sender_id: uuid.UUID) -> uuid.UUID:
    """Return the other participant UUID in a two-party conversation."""
    return (
        conversation.user_b_id
        if sender_id == conversation.user_a_id
        else conversation.user_a_id
    )


def require_sender(
    action: str,
    caller_id: uuid.UUID,
    msg: Message | None,
    conversation: Conversation | None,
    message_id: uuid.UUID,
    forbidden_detail: str,
) -> EnvelopeError | None:
    """Validate conversation membership and sender ownership for sender-only actions.

    Shared by EDIT and DELETE (and future RETRACT):
    - Unknown message or non-participant: returns message_not_found with NO detail.
    - Conversation participant who is not the sender: logs once (action, user id,
      message id only) and returns forbidden with caller-supplied detail.
    """
    if (
        msg is None
        or conversation is None
        or caller_id not in (conversation.user_a_id, conversation.user_b_id)
    ):
        return EnvelopeError("message_not_found")
    if msg.sender_id != caller_id:
        log.warning(
            "ownership refused: action=%s user_id=%s message_id=%s",
            action,
            caller_id,
            message_id,
        )
        return EnvelopeError("forbidden", forbidden_detail)
    return None


def _normalize_ack_status(status: MessageStatus | str) -> Literal["SENT", "QUEUED"]:
    """Normalize persisted message status to an ACK-valid routing status.

    ACK frames only accept SENT or QUEUED. Stored QUEUED maps to QUEUED;
    every other stored status (SENT, DELIVERED, future READ, etc.) maps to SENT.
    """
    status_val = status.value if isinstance(status, MessageStatus) else str(status)
    return "QUEUED" if status_val == MessageStatus.QUEUED.value else "SENT"


def _build_existing_message_ack(client_msg_id: str, existing_msg: Message) -> dict[str, Any]:
    """Build an ACK frame from an already-persisted message without mutating it."""
    return ack_frame(
        client_msg_id=client_msg_id,
        message_id=str(existing_msg.id),
        status=_normalize_ack_status(existing_msg.status),
        created_at=_format_iso_z(existing_msg.created_at),
    )


def _is_message_uniqueness_conflict(exc: IntegrityError) -> bool:
    """Return True only when IntegrityError is caused by (sender_id, client_msg_id) uniqueness."""
    orig = exc.orig
    if orig is None:
        return False

    # Check underlying driver exception first (asyncpg sets constraint_name on orig.__cause__)
    cause = getattr(orig, "__cause__", None)
    candidates = [cause, orig] if cause is not None else [orig]
    has_sqlstate_metadata = False
    for candidate in candidates:
        sqlstate = getattr(candidate, "sqlstate", None) or getattr(candidate, "pgcode", None)
        constraint_name = getattr(candidate, "constraint_name", None)
        if sqlstate is not None or constraint_name is not None:
            has_sqlstate_metadata = True
        if constraint_name is not None:
            return (
                sqlstate == "23505"
                and constraint_name == _MESSAGES_IDEMPOTENCY_CONSTRAINT
            )
    if has_sqlstate_metadata:
        return False

    # SQLite reports exact message without sqlstate/constraint_name attributes.
    return str(orig).strip() == _SQLITE_MESSAGES_IDEMPOTENCY_MSG


def _is_version_uniqueness_conflict(exc: IntegrityError) -> bool:
    """Return True only when IntegrityError is caused by (message_id, version_no) uniqueness."""
    orig = exc.orig
    if orig is None:
        return False

    # Check underlying driver exception first (asyncpg sets constraint_name on orig.__cause__)
    cause = getattr(orig, "__cause__", None)
    candidates = [cause, orig] if cause is not None else [orig]
    for candidate in candidates:
        sqlstate = getattr(candidate, "sqlstate", None) or getattr(candidate, "pgcode", None)
        constraint_name = getattr(candidate, "constraint_name", None)
        if constraint_name is not None:
            return (
                sqlstate == "23505"
                and constraint_name == "uq_message_versions_message_id_version_no"
            )

    msg = str(orig)
    return (
        "uq_message_versions_message_id_version_no" in msg
        or "UNIQUE constraint failed: message_versions.message_id, message_versions.version_no"
        in msg
    )


def _validate_message_version_invariants(
    current_version: int,
    ver_rows: list[tuple[int, VersionAction, datetime | None]],
) -> int | None:
    """Validate consecutive append-only MessageVersion invariants.

    Returns the next version_no (current_version + 1) when consistent, or None
    if the persisted message/version rows violate structural invariants.
    """
    if current_version < 1 or not ver_rows:
        return None

    ordered_rows = sorted(ver_rows, key=lambda r: r[0])
    expected_versions = list(range(1, len(ordered_rows) + 1))
    if [row[0] for row in ordered_rows] != expected_versions:
        return None

    if ordered_rows[0][1] != VersionAction.CREATE:
        return None

    if any(row[1] == VersionAction.CREATE for row in ordered_rows[1:]):
        return None

    if current_version != len(ordered_rows):
        return None

    return current_version + 1


async def handle_message_frame(
    sender_id: uuid.UUID,
    websocket: WebSocket,
    frame: ClientMessageFrame,
) -> None:
    """Handle incoming client MESSAGE frame.

    1. Validates conversation membership for sender.
    2. Enforces idempotency on (sender_id, client_msg_id).
    3. Persists Message and initial MessageVersion (version_no=1, action=CREATE).
    4. Relays ciphertext to recipient via registry.send_to_user if online.
    5. Sends ACK frame strictly to the originating WebSocket.
    """
    if _is_ws_rate_limited(sender_id):
        err = EnvelopeError("rate_limited")
        await websocket.send_json(error_frame(err, client_msg_id=frame.client_msg_id))
        return

    try:
        conv_id = uuid.UUID(frame.conversation_id)
        client_msg_id = uuid.UUID(frame.client_msg_id)
    except (ValueError, TypeError):
        err = EnvelopeError("invalid_frame", "Invalid UUID")
        await websocket.send_json(error_frame(err, client_msg_id=frame.client_msg_id))
        return

    async with get_session_factory()() as session:
        # A. Validate conversation membership
        conv_stmt = select(Conversation).where(Conversation.id == conv_id)
        conv_res = await session.execute(conv_stmt)
        conversation = conv_res.scalar_one_or_none()

        if conversation is None or sender_id not in (
            conversation.user_a_id,
            conversation.user_b_id,
        ):
            err = EnvelopeError("conversation_not_found")
            await websocket.send_json(error_frame(err, client_msg_id=frame.client_msg_id))
            return

        # B. Implement idempotency
        stmt_existing = select(Message).where(
            Message.sender_id == sender_id,
            Message.client_msg_id == client_msg_id,
        )
        res_existing = await session.execute(stmt_existing)
        existing_msg = res_existing.scalar_one_or_none()

        if existing_msg is not None:
            ack = _build_existing_message_ack(frame.client_msg_id, existing_msg)
            await websocket.send_json(ack)
            return

        # D (prep). Determine recipient
        recipient_id = _get_recipient_id(conversation, sender_id)
        is_recipient_online = registry.is_online(recipient_id)
        initial_status = (
            MessageStatus.SENT if is_recipient_online else MessageStatus.QUEUED
        )

        # C. Persist message and version 1
        ciphertext_bytes = base64.b64decode(frame.body, validate=True)
        msg_id = uuid.uuid4()
        now = datetime.now(UTC)

        msg = Message(
            id=msg_id,
            conversation_id=conversation.id,
            sender_id=sender_id,
            client_msg_id=client_msg_id,
            current_version=1,
            status=initial_status,
            created_at=now,
        )
        ver = MessageVersion(
            id=uuid.uuid4(),
            message_id=msg_id,
            version_no=1,
            ctype=frame.ctype,
            ciphertext=ciphertext_bytes,
            action=VersionAction.CREATE,
            actor_id=sender_id,
            created_at=now,
        )

        session.add(msg)
        session.add(ver)

        try:
            await session.commit()
            await session.refresh(msg)
        except IntegrityError as exc:
            await session.rollback()
            if not _is_message_uniqueness_conflict(exc):
                raise
            # Handle concurrent duplicate creation race
            res_existing = await session.execute(stmt_existing)
            existing_msg = res_existing.scalar_one_or_none()
            if existing_msg is not None:
                ack = _build_existing_message_ack(frame.client_msg_id, existing_msg)
                await websocket.send_json(ack)
                return
            raise

        # Capture immutable values before network I/O or any potential rollback.
        persisted_msg_id = str(msg.id)
        persisted_conv_id = str(conversation.id)
        persisted_created_at = _format_iso_z(msg.created_at)
        expected_initial_status = msg.status

        # D. Deliver to recipient
        out_frame = message_frame(
            message_id=persisted_msg_id,
            conversation_id=persisted_conv_id,
            sender_id=str(sender_id),
            version_no=1,
            ctype=frame.ctype,
            body=frame.body,
            created_at=persisted_created_at,
        )

        sent_count = await registry.send_to_user(recipient_id, out_frame)
        delivery_status = "SENT" if sent_count > 0 else "QUEUED"
        ack_status = delivery_status

        target_status = MessageStatus(delivery_status)
        if expected_initial_status != target_status:
            # Conditional transition only between SENT <-> QUEUED while undelivered and
            # unread; never overwrite a concurrently committed DELIVERED or READ state.
            source_status = (
                MessageStatus.SENT
                if target_status == MessageStatus.QUEUED
                else MessageStatus.QUEUED
            )
            fallback_stmt = (
                update(Message)
                .where(
                    Message.id == msg_id,
                    Message.status == source_status,
                    Message.delivered_at.is_(None),
                    Message.read_at.is_(None),
                )
                .values(status=target_status)
                .execution_options(synchronize_session=False)
            )
            upd_res = await session.execute(fallback_stmt)
            if upd_res.rowcount == 1:
                await session.commit()
            else:
                await session.rollback()
                current_status = (
                    await session.execute(select(Message.status).where(Message.id == msg_id))
                ).scalar_one_or_none()
                if current_status is not None:
                    ack_status = _normalize_ack_status(current_status)

        # E. Acknowledge the sender (originating socket only)
        ack = ack_frame(
            client_msg_id=frame.client_msg_id,
            message_id=persisted_msg_id,
            status=ack_status,
            created_at=persisted_created_at,
        )
        await websocket.send_json(ack)


async def handle_delivered_frame(
    caller_id: uuid.UUID,
    websocket: WebSocket,
    frame: ClientDeliveredFrame,
) -> None:
    """Handle incoming client DELIVERED acknowledgement frame.

    1. Validates canonical lowercase message_id UUID and per-user ws_receipt rate limit.
    2. Authorizes strictly the recipient derived from Message.sender_id and Conversation.
       Strangers and unknown messages receive identical ERROR message_not_found; the sender
       receives ERROR forbidden.
    3. Atomically transitions an eligible SENT/QUEUED message (delivered_at IS NULL and
       read_at IS NULL) to DELIVERED with a UTC delivered_at timestamp. Repeated receipts,
       already-read messages, and inconsistent historical rows are idempotent no-ops.
    4. Commits and closes the DB session before pushing delivered_frame to all active
       sockets belonging to the original sender (no success frame is sent to the recipient).
    """
    try:
        canonical_msg_id = validate_uuid_str(frame.message_id, "message_id")
        msg_id = uuid.UUID(canonical_msg_id)
    except EnvelopeError:
        err = EnvelopeError("invalid_frame", "Invalid UUID")
        await websocket.send_json(error_frame(err))
        return

    if _is_ws_receipt_rate_limited(caller_id):
        err = EnvelopeError("rate_limited")
        await websocket.send_json(error_frame(err, message_id=canonical_msg_id))
        return

    err_to_send: EnvelopeError | None = None
    sender_id: uuid.UUID | None = None
    out_frame: dict[str, Any] | None = None

    async with get_session_factory()() as session:
        try:
            target_stmt = (
                select(Message, Conversation)
                .join(Conversation, Message.conversation_id == Conversation.id)
                .where(Message.id == msg_id)
            )
            row = (await session.execute(target_stmt)).one_or_none()

            if row is None:
                err_to_send = EnvelopeError("message_not_found")
            else:
                msg, conversation = row
                participants = (conversation.user_a_id, conversation.user_b_id)
                if caller_id not in participants:
                    # Hide message existence from non-participants.
                    err_to_send = EnvelopeError("message_not_found")
                elif msg.sender_id not in participants:
                    # Inconsistent sender/conversation membership: fail closed safely.
                    log.error(
                        "message sender not in conversation participants: "
                        "message_id=%s conversation_id=%s",
                        msg_id,
                        conversation.id,
                    )
                    err_to_send = EnvelopeError("message_not_found")
                elif caller_id == msg.sender_id:
                    err_to_send = EnvelopeError(
                        "forbidden",
                        "only the recipient may confirm delivery",
                    )
                elif caller_id != _get_recipient_id(conversation, msg.sender_id):
                    err_to_send = EnvelopeError("message_not_found")
                else:
                    status_val = (
                        msg.status.value
                        if isinstance(msg.status, MessageStatus)
                        else str(msg.status)
                    )
                    is_eligible = (
                        status_val in (MessageStatus.SENT.value, MessageStatus.QUEUED.value)
                        and msg.delivered_at is None
                        and msg.read_at is None
                    )
                    if is_eligible:
                        msg_sender_id = msg.sender_id
                        now = datetime.now(UTC)
                        upd = (
                            update(Message)
                            .where(
                                Message.id == msg_id,
                                Message.conversation_id == conversation.id,
                                Message.sender_id == msg_sender_id,
                                Message.status.in_((MessageStatus.SENT, MessageStatus.QUEUED)),
                                Message.delivered_at.is_(None),
                                Message.read_at.is_(None),
                            )
                            .values(status=MessageStatus.DELIVERED, delivered_at=now)
                            .execution_options(synchronize_session=False)
                        )
                        res = await session.execute(upd)
                        if res.rowcount == 1:
                            await session.commit()
                            # Capture immutable values before closing session; no refresh.
                            sender_id = msg_sender_id
                            out_frame = delivered_frame(
                                message_id=canonical_msg_id,
                                delivered_at=_format_iso_z(now),
                            )
                        else:
                            await session.rollback()
        except asyncio.CancelledError:
            if session.in_transaction():
                try:
                    await session.rollback()
                except Exception:
                    pass
            raise
        except Exception:
            if session.in_transaction():
                await session.rollback()
            raise

    if err_to_send is not None:
        await websocket.send_json(error_frame(err_to_send, message_id=canonical_msg_id))
        return

    if sender_id is not None and out_frame is not None:
        await registry.send_to_user(sender_id, out_frame)


async def handle_read_frame(
    caller_id: uuid.UUID,
    websocket: WebSocket,
    frame: ClientReadFrame,
) -> None:
    """Handle incoming client READ receipt frame.

    1. Validates canonical lowercase message_id UUID and shared per-user ws_receipt limit.
    2. Authorizes strictly the recipient derived from Message.sender_id and Conversation
       before any idempotent no-op. Strangers, unknown messages, and inconsistent
       membership receive identical ERROR message_not_found; the sender receives ERROR
       forbidden.
    3. For eligible SENT/QUEUED/DELIVERED messages with read_at IS NULL, locks the target
       messages row (SELECT ... FOR UPDATE on PostgreSQL; single lock order matching
       future DELETE/RETRACT), re-checks eligibility, samples UTC time after locking, and
       atomically transitions status to READ with read_at >= delivered_at while preserving
       any existing delivered_at (filling delivered_at only when NULL).
    4. Commits and closes the DB session before pushing read_frame with the actual
       persisted read_at to all active sockets belonging to the original sender (no
       success frame is sent back to the recipient).
    """
    try:
        canonical_msg_id = validate_uuid_str(frame.message_id, "message_id")
        msg_id = uuid.UUID(canonical_msg_id)
    except EnvelopeError:
        err = EnvelopeError("invalid_frame", "Invalid UUID")
        await websocket.send_json(error_frame(err))
        return

    if _is_ws_receipt_rate_limited(caller_id):
        err = EnvelopeError("rate_limited")
        await websocket.send_json(error_frame(err, message_id=canonical_msg_id))
        return

    err_to_send: EnvelopeError | None = None
    sender_id: uuid.UUID | None = None
    out_frame: dict[str, Any] | None = None

    async with get_session_factory()() as session:
        try:
            target_stmt = (
                select(Message, Conversation)
                .join(Conversation, Message.conversation_id == Conversation.id)
                .where(Message.id == msg_id)
            )
            row = (await session.execute(target_stmt)).one_or_none()

            if row is None:
                err_to_send = EnvelopeError("message_not_found")
            else:
                msg, conversation = row
                participants = (conversation.user_a_id, conversation.user_b_id)
                if caller_id not in participants:
                    # Hide message existence from non-participants.
                    err_to_send = EnvelopeError("message_not_found")
                elif msg.sender_id not in participants:
                    # Inconsistent sender/conversation membership: fail closed safely.
                    log.error(
                        "message sender not in conversation participants: "
                        "message_id=%s conversation_id=%s",
                        msg_id,
                        conversation.id,
                    )
                    err_to_send = EnvelopeError("message_not_found")
                elif caller_id == msg.sender_id:
                    err_to_send = EnvelopeError(
                        "forbidden",
                        "only the recipient may mark a message read",
                    )
                elif caller_id != _get_recipient_id(conversation, msg.sender_id):
                    err_to_send = EnvelopeError("message_not_found")
                else:
                    status_val = (
                        msg.status.value
                        if isinstance(msg.status, MessageStatus)
                        else str(msg.status)
                    )
                    if status_val in _READ_ELIGIBLE_STATUS_VALUES and msg.read_at is None:
                        msg_sender_id = msg.sender_id
                        conv_id = conversation.id

                        # Lock the messages row before sampling read_at so a competing
                        # DELIVERED commit cannot land a later delivered_at than read_at.
                        # SQLite ignores FOR UPDATE; single-writer locking + CASE below
                        # preserve the same invariant on SQLite as well.
                        lock_stmt = (
                            select(Message.status, Message.delivered_at, Message.read_at)
                            .where(
                                Message.id == msg_id,
                                Message.conversation_id == conv_id,
                                Message.sender_id == msg_sender_id,
                            )
                            .with_for_update()
                        )
                        locked_row = (await session.execute(lock_stmt)).one_or_none()
                        if locked_row is None:
                            await session.rollback()
                        else:
                            # After locking the messages row, check for a delete tombstone
                            # so READ racing DELETE never writes or sends when DELETE won.
                            tombstone_exists = await session.scalar(
                                select(MessageVersion.id)
                                .where(
                                    MessageVersion.message_id == msg_id,
                                    or_(
                                        MessageVersion.action == VersionAction.DELETE,
                                        MessageVersion.erased_at.is_not(None),
                                    ),
                                )
                                .limit(1)
                            )
                            if tombstone_exists is not None:
                                await session.rollback()
                            else:
                                locked_status, locked_delivered_at, locked_read_at = locked_row
                                locked_status_val = (
                                    locked_status.value
                                    if isinstance(locked_status, MessageStatus)
                                    else str(locked_status)
                                )
                                if (
                                    locked_status_val in _READ_ELIGIBLE_STATUS_VALUES
                                    and locked_read_at is None
                                ):
                                    now = datetime.now(UTC)
                                    if locked_delivered_at is not None:
                                        effective_read_at = max(
                                            now, _ensure_utc(locked_delivered_at)
                                        )
                                    else:
                                        effective_read_at = now

                                    # Atomic DB expression also guarantees read_at >= delivered_at
                                    # even without row-level locking, without overwriting
                                    # delivered_at.
                                    read_at_expr = case(
                                        (
                                            Message.delivered_at.is_not(None)
                                            & (Message.delivered_at > effective_read_at),
                                            Message.delivered_at,
                                        ),
                                        else_=effective_read_at,
                                    )
                                    upd = (
                                        update(Message)
                                        .where(
                                            Message.id == msg_id,
                                            Message.conversation_id == conv_id,
                                            Message.sender_id == msg_sender_id,
                                            Message.status.in_(_READ_ELIGIBLE_STATUSES),
                                            Message.read_at.is_(None),
                                        )
                                        .values(
                                            status=MessageStatus.READ,
                                            read_at=read_at_expr,
                                            delivered_at=func.coalesce(
                                                Message.delivered_at, effective_read_at
                                            ),
                                        )
                                        .returning(Message.read_at)
                                        .execution_options(synchronize_session=False)
                                    )
                                    res = await session.execute(upd)
                                    persisted_read_at = res.scalar_one_or_none()
                                    if persisted_read_at is not None:
                                        await session.commit()
                                        sender_id = msg_sender_id
                                        out_frame = read_frame(
                                            message_id=canonical_msg_id,
                                            read_at=_format_iso_z(persisted_read_at),
                                        )
                                    else:
                                        await session.rollback()
                                else:
                                    await session.rollback()
        except asyncio.CancelledError:
            if session.in_transaction():
                try:
                    await session.rollback()
                except Exception:
                    pass
            raise
        except Exception:
            if session.in_transaction():
                await session.rollback()
            raise

    if err_to_send is not None:
        await websocket.send_json(error_frame(err_to_send, message_id=canonical_msg_id))
        return

    if sender_id is not None and out_frame is not None:
        await registry.send_to_user(sender_id, out_frame)


async def handle_edit_frame(
    sender_id: uuid.UUID,
    websocket: WebSocket,
    frame: ClientEditFrame,
) -> None:
    """Handle incoming client EDIT frame.

    1. Enforces per-user WebSocket rate limits and decodes ciphertext bytes.
    2. Validates target message, conversation membership, sender ownership, and
       lifecycle state (rejecting edits of deleted or retracted messages).
    3. Atomically appends an EDIT MessageVersion and updates Message.current_version
       within a single transaction, retrying up to MAX_EDIT_RETRIES times (4 total
       attempts) on (message_id, version_no) uniqueness conflicts using a fresh
       AsyncSession and recomputed state on each attempt.
    4. After commit, delivers the EDIT server frame strictly to the recipient via
       registry.send_to_user (no sender ACK or echo).
    """
    if _is_ws_rate_limited(sender_id):
        err = EnvelopeError("rate_limited")
        await websocket.send_json(error_frame(err, message_id=frame.message_id))
        return

    try:
        canonical_msg_id = validate_uuid_str(frame.message_id, "message_id")
        msg_id = uuid.UUID(canonical_msg_id)
    except EnvelopeError:
        err = EnvelopeError("invalid_frame", "Invalid UUID")
        await websocket.send_json(error_frame(err))
        return

    try:
        ciphertext_bytes = base64.b64decode(frame.body, validate=True)
    except (binascii.Error, ValueError):
        err = EnvelopeError("invalid_frame", "Invalid base64 payload")
        await websocket.send_json(error_frame(err, message_id=canonical_msg_id))
        return

    if len(ciphertext_bytes) == 0 or len(ciphertext_bytes) > MAX_BODY_BYTES:
        err = EnvelopeError("invalid_frame", "Invalid decoded body size")
        await websocket.send_json(error_frame(err, message_id=canonical_msg_id))
        return

    err_to_send: EnvelopeError | None = None
    recipient_id: uuid.UUID | None = None
    out_frame: dict[str, Any] | None = None

    session_factory = get_session_factory()
    for attempt in range(MAX_EDIT_RETRIES + 1):
        async with session_factory() as session:
            # Single-statement join observes Message and MessageVersion rows under one
            # consistent MVCC snapshot (avoiding torn READ COMMITTED reads).
            target_stmt = (
                select(
                    Message,
                    Conversation,
                    MessageVersion.version_no,
                    MessageVersion.action,
                    MessageVersion.erased_at,
                )
                .join(Conversation, Message.conversation_id == Conversation.id)
                .outerjoin(MessageVersion, MessageVersion.message_id == Message.id)
                .where(Message.id == msg_id)
                .order_by(MessageVersion.version_no.asc())
            )
            rows = (await session.execute(target_stmt)).all()

            msg, conversation = (rows[0][0], rows[0][1]) if rows else (None, None)
            auth_err = require_sender(
                action="EDIT",
                caller_id=sender_id,
                msg=msg,
                conversation=conversation,
                message_id=msg_id,
                forbidden_detail="only the sender may edit",
            )
            if auth_err is not None:
                err_to_send = auth_err
                break
            assert msg is not None and conversation is not None

            ver_rows = [
                (row[2], row[3], row[4])
                for row in rows
                if row[2] is not None and row[3] is not None
            ]
            next_version = _validate_message_version_invariants(
                msg.current_version,
                ver_rows,
            )
            if next_version is None:
                log.error(
                    "message version invariant violation: "
                    "message_id=%s current_version=%s version_count=%s",
                    msg_id,
                    msg.current_version,
                    len(ver_rows),
                )
                err_to_send = EnvelopeError(
                    "internal_error",
                    "message version state inconsistent",
                )
                break

            if any(
                action == VersionAction.DELETE or erased_at is not None
                for _, action, erased_at in ver_rows
            ):
                err_to_send = EnvelopeError("forbidden", "cannot edit a deleted message")
                break

            if any(action == VersionAction.RETRACT for _, action, _ in ver_rows):
                err_to_send = EnvelopeError("forbidden", "cannot edit a retracted message")
                break

            now = datetime.now(UTC)
            new_ver = MessageVersion(
                id=uuid.uuid4(),
                message_id=msg.id,
                version_no=next_version,
                ctype=frame.ctype,
                ciphertext=ciphertext_bytes,
                action=VersionAction.EDIT,
                actor_id=sender_id,
                created_at=now,
            )
            msg.current_version = next_version
            session.add(new_ver)

            try:
                await session.commit()
            except IntegrityError as exc:
                await session.rollback()
                if _is_version_uniqueness_conflict(exc):
                    if attempt < MAX_EDIT_RETRIES:
                        continue
                    log.warning(
                        "edit retry limit exhausted: message_id=%s actor_id=%s",
                        msg_id,
                        sender_id,
                    )
                    err_to_send = EnvelopeError(
                        "internal_error",
                        "concurrent edit conflict; please retry",
                    )
                    break
                raise
            except Exception:
                await session.rollback()
                raise

            # Capture outbound payload from committed in-memory state
            # (expire_on_commit=False; all fields explicitly assigned) before exiting session.
            recipient_id = _get_recipient_id(conversation, sender_id)
            out_frame = edit_frame(
                message_id=str(msg.id),
                version_no=new_ver.version_no,
                ctype=frame.ctype,
                body=frame.body,
                edited_at=_format_iso_z(new_ver.created_at),
            )
            break

    if err_to_send is not None:
        await websocket.send_json(error_frame(err_to_send, message_id=canonical_msg_id))
        return

    assert recipient_id is not None and out_frame is not None
    await registry.send_to_user(recipient_id, out_frame)


async def handle_delete_frame(
    sender_id: uuid.UUID,
    websocket: WebSocket,
    frame: ClientDeleteFrame,
) -> None:
    """Handle incoming client DELETE frame (delete before read).

    1. Enforces per-user ws_message rate limit before database access.
    2. Locks ONLY the target messages row (SELECT ... FOR UPDATE OF messages) so
       unrelated inserts into the same conversation are never blocked on PostgreSQL.
    3. Verifies membership and ownership via shared require_sender helper.
    4. Reads message_versions in a SEPARATE query after acquiring the lock so any
       concurrently committed EDIT is observed (no stale ORM state).
    5. Checks in order: already deleted (idempotent replay with original time sent
       only to requesting socket), retracted (forbidden), read (already_read).
    6. Erases ciphertext on every version, appends one DELETE tombstone version,
       updates current_version, commits and closes the session, then pushes
       delete_frame to all sockets of BOTH users.
    7. Retries (message_id, version_no) uniqueness conflicts with a fresh session
       up to MAX_EDIT_RETRIES times (important on SQLite where FOR UPDATE is a no-op).
    """
    if _is_ws_rate_limited(sender_id):
        err = EnvelopeError("rate_limited")
        await websocket.send_json(error_frame(err, message_id=frame.message_id))
        return

    try:
        canonical_msg_id = validate_uuid_str(frame.message_id, "message_id")
        msg_id = uuid.UUID(canonical_msg_id)
    except EnvelopeError:
        err = EnvelopeError("invalid_frame", "Invalid UUID")
        await websocket.send_json(error_frame(err))
        return

    err_to_send: EnvelopeError | None = None
    replay_frame: dict[str, Any] | None = None
    out_frame: dict[str, Any] | None = None
    recipient_id: uuid.UUID | None = None

    session_factory = get_session_factory()
    for attempt in range(MAX_EDIT_RETRIES + 1):
        async with session_factory() as session:
            try:
                # Lock ONLY the Message row (of=Message) so concurrent MESSAGE inserts
                # into the same conversation never block on the Conversation row.
                lock_stmt = (
                    select(Message, Conversation)
                    .join(Conversation, Message.conversation_id == Conversation.id)
                    .where(Message.id == msg_id)
                    .with_for_update(of=Message)
                    .execution_options(populate_existing=True)
                )
                row = (await session.execute(lock_stmt)).one_or_none()
                msg, conversation = (row[0], row[1]) if row is not None else (None, None)

                auth_err = require_sender(
                    action="DELETE",
                    caller_id=sender_id,
                    msg=msg,
                    conversation=conversation,
                    message_id=msg_id,
                    forbidden_detail="only the sender may delete",
                )
                if auth_err is not None:
                    await session.rollback()
                    err_to_send = auth_err
                    break
                assert msg is not None and conversation is not None

                # Separate query after lock so any edit that just committed is seen.
                ver_stmt = (
                    select(MessageVersion)
                    .where(MessageVersion.message_id == msg_id)
                    .order_by(MessageVersion.version_no.asc())
                    .execution_options(populate_existing=True)
                )
                ver_objects = list((await session.execute(ver_stmt)).scalars().all())

                next_version = _validate_message_version_invariants(
                    msg.current_version,
                    [(v.version_no, v.action, v.erased_at) for v in ver_objects],
                )
                if next_version is None:
                    log.error(
                        "message version invariant violation: "
                        "message_id=%s current_version=%s version_count=%s",
                        msg_id,
                        msg.current_version,
                        len(ver_objects),
                    )
                    await session.rollback()
                    err_to_send = EnvelopeError(
                        "internal_error",
                        "message version state inconsistent",
                    )
                    break

                # Precondition check order:
                # 1. Already deleted -> idempotent replay only to requester with original time.
                del_ver = next(
                    (v for v in ver_objects if v.action == VersionAction.DELETE),
                    None,
                )
                if del_ver is not None:
                    replay_frame = delete_frame(
                        message_id=canonical_msg_id,
                        at=_format_iso_z(del_ver.created_at),
                    )
                    await session.rollback()
                    break

                erased_times = [v.erased_at for v in ver_objects if v.erased_at is not None]
                if erased_times:
                    earliest_erased = min(_ensure_utc(t) for t in erased_times)
                    replay_frame = delete_frame(
                        message_id=canonical_msg_id,
                        at=_format_iso_z(earliest_erased),
                    )
                    await session.rollback()
                    break

                # 2. Retracted -> forbidden.
                if any(v.action == VersionAction.RETRACT for v in ver_objects):
                    await session.rollback()
                    err_to_send = EnvelopeError(
                        "forbidden",
                        "cannot delete a retracted message",
                    )
                    break

                # 3. Read -> already_read (read_at set OR status == READ).
                status_val = (
                    msg.status.value
                    if isinstance(msg.status, MessageStatus)
                    else str(msg.status)
                )
                if msg.read_at is not None or status_val == MessageStatus.READ.value:
                    await session.rollback()
                    err_to_send = EnvelopeError(
                        "already_read",
                        "cannot delete a read message",
                    )
                    break

                # Erase every version and append exactly one DELETE tombstone.
                now = datetime.now(UTC)
                for ver in ver_objects:
                    ver.ciphertext = b""
                    ver.erased_at = now

                tombstone = MessageVersion(
                    id=uuid.uuid4(),
                    message_id=msg.id,
                    version_no=next_version,
                    ctype=1,
                    ciphertext=b"",
                    action=VersionAction.DELETE,
                    actor_id=sender_id,
                    created_at=now,
                    erased_at=now,
                )
                msg.current_version = next_version
                session.add(tombstone)

                try:
                    await session.commit()
                except IntegrityError as exc:
                    await session.rollback()
                    if _is_version_uniqueness_conflict(exc):
                        if attempt < MAX_EDIT_RETRIES:
                            continue
                        log.warning(
                            "delete retry limit exhausted: message_id=%s actor_id=%s",
                            msg_id,
                            sender_id,
                        )
                        err_to_send = EnvelopeError(
                            "internal_error",
                            "concurrent delete conflict; please retry",
                        )
                        break
                    raise

                recipient_id = _get_recipient_id(conversation, sender_id)
                out_frame = delete_frame(
                    message_id=canonical_msg_id,
                    at=_format_iso_z(now),
                )
                break
            except asyncio.CancelledError:
                if session.in_transaction():
                    try:
                        await session.rollback()
                    except Exception:
                        pass
                raise
            except Exception:
                if session.in_transaction():
                    await session.rollback()
                raise

    if err_to_send is not None:
        await websocket.send_json(error_frame(err_to_send, message_id=canonical_msg_id))
        return

    if replay_frame is not None:
        await websocket.send_json(replay_frame)
        return

    assert recipient_id is not None and out_frame is not None
    await registry.send_to_user(sender_id, out_frame)
    await registry.send_to_user(recipient_id, out_frame)
