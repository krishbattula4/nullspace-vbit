"""Privacy transparency endpoint returning everything the server stores for the caller."""
import base64
import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, status
from pydantic import BaseModel, ConfigDict
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import get_db
from app.core.deps import get_current_user
from app.core.ratelimit import rate_limit
from app.models.conversation import Conversation
from app.models.media import Media
from app.models.message import Message, MessageStatus
from app.models.message_version import MessageVersion, VersionAction
from app.models.prekey import Prekey, PrekeyKind
from app.models.refresh_token import RefreshToken
from app.models.user import User

router = APIRouter(prefix="/me", tags=["audit"])

FIELDS_THAT_DO_NOT_EXIST: tuple[str, ...] = (
    "plaintext",
    "private_keys",
    "file_keys",
    "plaintext_passwords",
)
_MAX_CONVERSATIONS = 100
_MAX_MESSAGES = 50
_SAMPLE_PREFIX_BYTES = 64


class AuditUser(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: uuid.UUID
    username: str
    display_name: str
    created_at: datetime


class AuditIdentity(BaseModel):
    model_config = ConfigDict(extra="forbid")

    identity_key: str | None
    registration_id: int | None


class AuditPrekeys(BaseModel):
    model_config = ConfigDict(extra="forbid")

    unused_one_time_count: int
    signed_prekey_id: int | None
    signed_prekey_created_at: datetime | None


class AuditConversationItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID
    peer_id: uuid.UUID
    peer_username: str
    created_at: datetime
    message_count: int
    last_message_at: datetime | None


class AuditMessageItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID
    conversation_id: uuid.UUID
    created_at: datetime
    status: MessageStatus
    delivered_at: datetime | None
    read_at: datetime | None
    version_count: int
    ciphertext_bytes: int
    sender_is_me: bool


class AuditCiphertextSample(BaseModel):
    model_config = ConfigDict(extra="forbid")

    message_id: uuid.UUID
    version_no: int
    ctype: int
    hex: str
    total_bytes: int


class AuditMedia(BaseModel):
    model_config = ConfigDict(extra="forbid")

    media_count: int
    total_encrypted_bytes: int


class AuditSessions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    active_sign_ins: int


class AuditResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user: AuditUser
    identity: AuditIdentity
    prekeys: AuditPrekeys
    conversations: list[AuditConversationItem]
    messages: list[AuditMessageItem]
    ciphertext_sample: AuditCiphertextSample | None
    media: AuditMedia
    sessions: AuditSessions
    fields_that_do_not_exist: list[str]
    generated_at: datetime


async def _fetch_prekeys(session: AsyncSession, user_id: uuid.UUID) -> AuditPrekeys:
    otpk_stmt = (
        select(func.count())
        .select_from(Prekey)
        .where(
            Prekey.user_id == user_id,
            Prekey.kind == PrekeyKind.ONE_TIME,
            Prekey.consumed_at.is_(None),
        )
    )
    unused_one_time_count = int((await session.scalar(otpk_stmt)) or 0)

    signed_stmt = (
        select(Prekey.key_id, Prekey.created_at)
        .where(Prekey.user_id == user_id, Prekey.kind == PrekeyKind.SIGNED)
        .order_by(Prekey.created_at.desc(), Prekey.key_id.desc())
        .limit(1)
    )
    signed_row = (await session.execute(signed_stmt)).one_or_none()
    return AuditPrekeys(
        unused_one_time_count=unused_one_time_count,
        signed_prekey_id=signed_row[0] if signed_row else None,
        signed_prekey_created_at=signed_row[1] if signed_row else None,
    )


async def _fetch_conversations(
    session: AsyncSession, user_id: uuid.UUID
) -> list[AuditConversationItem]:
    conv_stats = (
        select(
            Message.conversation_id,
            func.count(Message.id).label("message_count"),
            func.max(Message.created_at).label("last_message_at"),
        )
        .group_by(Message.conversation_id)
        .subquery()
    )
    peer_id_expr = case(
        (Conversation.user_a_id == user_id, Conversation.user_b_id),
        else_=Conversation.user_a_id,
    )
    stmt = (
        select(
            Conversation.id,
            User.user_id,
            User.username,
            Conversation.created_at,
            func.coalesce(conv_stats.c.message_count, 0).label("message_count"),
            conv_stats.c.last_message_at,
        )
        .join(User, User.user_id == peer_id_expr)
        .outerjoin(conv_stats, Conversation.id == conv_stats.c.conversation_id)
        .where(or_(Conversation.user_a_id == user_id, Conversation.user_b_id == user_id))
        .order_by(
            func.coalesce(conv_stats.c.last_message_at, Conversation.created_at).desc(),
            Conversation.id.desc(),
        )
        .limit(_MAX_CONVERSATIONS)
    )
    rows = (await session.execute(stmt)).all()
    return [
        AuditConversationItem(
            id=conv_id,
            peer_id=peer_id,
            peer_username=peer_username,
            created_at=created_at,
            message_count=int(message_count),
            last_message_at=last_message_at,
        )
        for conv_id, peer_id, peer_username, created_at, message_count, last_message_at in rows
    ]


async def _fetch_messages_and_sample(
    session: AsyncSession, user_id: uuid.UUID
) -> tuple[list[AuditMessageItem], AuditCiphertextSample | None]:
    membership = or_(Conversation.user_a_id == user_id, Conversation.user_b_id == user_id)

    msg_stmt = (
        select(
            Message,
            MessageVersion.action,
            MessageVersion.erased_at,
            func.length(MessageVersion.ciphertext).label("ciphertext_len"),
        )
        .join(Conversation, Conversation.id == Message.conversation_id)
        .outerjoin(
            MessageVersion,
            and_(
                MessageVersion.message_id == Message.id,
                MessageVersion.version_no == Message.current_version,
            ),
        )
        .where(membership)
        .order_by(Message.created_at.desc(), Message.id.desc())
        .limit(_MAX_MESSAGES)
    )
    msg_rows = (await session.execute(msg_stmt)).all()

    version_counts: dict[uuid.UUID, int] = {}
    if msg_rows:
        msg_ids = [msg.id for msg, _, _, _ in msg_rows]
        vc_stmt = (
            select(MessageVersion.message_id, func.count(MessageVersion.id))
            .where(MessageVersion.message_id.in_(msg_ids))
            .group_by(MessageVersion.message_id)
        )
        version_counts = {
            mid: int(cnt) for mid, cnt in (await session.execute(vc_stmt)).all()
        }

    messages: list[AuditMessageItem] = []
    for msg, ver_action, ver_erased_at, ciphertext_len in msg_rows:
        is_erased = (
            ver_erased_at is not None
            or ver_action == VersionAction.DELETE
            or ciphertext_len is None
        )
        messages.append(
            AuditMessageItem(
                id=msg.id,
                conversation_id=msg.conversation_id,
                created_at=msg.created_at,
                status=msg.status,
                delivered_at=msg.delivered_at,
                read_at=msg.read_at,
                version_count=version_counts.get(msg.id, 0),
                ciphertext_bytes=0 if is_erased else int(ciphertext_len),
                sender_is_me=msg.sender_id == user_id,
            )
        )

    sample_stmt = (
        select(
            Message.id,
            MessageVersion.version_no,
            MessageVersion.ctype,
            MessageVersion.ciphertext,
        )
        .join(Conversation, Conversation.id == Message.conversation_id)
        .join(
            MessageVersion,
            and_(
                MessageVersion.message_id == Message.id,
                MessageVersion.version_no == Message.current_version,
            ),
        )
        .where(
            membership,
            MessageVersion.erased_at.is_(None),
            MessageVersion.action != VersionAction.DELETE,
            func.length(MessageVersion.ciphertext) > 0,
        )
        .order_by(Message.created_at.desc(), Message.id.desc())
        .limit(1)
    )
    sample_row = (await session.execute(sample_stmt)).one_or_none()
    ciphertext_sample: AuditCiphertextSample | None = None
    if sample_row is not None:
        msg_id, version_no, ctype, ciphertext = sample_row
        ciphertext_sample = AuditCiphertextSample(
            message_id=msg_id,
            version_no=int(version_no),
            ctype=int(ctype),
            hex=ciphertext[:_SAMPLE_PREFIX_BYTES].hex(),
            total_bytes=len(ciphertext),
        )

    return messages, ciphertext_sample


@router.get(
    "/audit",
    status_code=status.HTTP_200_OK,
    response_model=AuditResponse,
    dependencies=[
        Depends(
            rate_limit(
                "me_audit",
                "rate_limit_audit_count",
                "rate_limit_audit_window",
                lambda _req, user: str(user.user_id),
            )
        )
    ],
)
async def get_my_audit(
    current_user: Annotated[User, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> AuditResponse:
    """Return a transparent summary of everything the server stores for the caller."""
    user_id = current_user.user_id
    now = datetime.now(UTC)

    identity_b64 = (
        base64.b64encode(current_user.identity_key).decode("ascii")
        if current_user.identity_key is not None
        else None
    )

    prekeys = await _fetch_prekeys(session, user_id)
    conversations = await _fetch_conversations(session, user_id)
    messages, ciphertext_sample = await _fetch_messages_and_sample(session, user_id)

    media_stmt = select(
        func.count(Media.id),
        func.coalesce(func.sum(Media.size_bytes), 0),
    ).where(Media.uploader_id == user_id)
    media_count, total_encrypted_bytes = (await session.execute(media_stmt)).one()

    sessions_stmt = (
        select(func.count())
        .select_from(RefreshToken)
        .where(
            RefreshToken.user_id == user_id,
            RefreshToken.revoked_at.is_(None),
            RefreshToken.expires_at > now,
        )
    )
    active_sign_ins = int((await session.scalar(sessions_stmt)) or 0)

    return AuditResponse(
        user=AuditUser(
            user_id=current_user.user_id,
            username=current_user.username,
            display_name=current_user.display_name,
            created_at=current_user.created_at,
        ),
        identity=AuditIdentity(
            identity_key=identity_b64,
            registration_id=current_user.registration_id,
        ),
        prekeys=prekeys,
        conversations=conversations,
        messages=messages,
        ciphertext_sample=ciphertext_sample,
        media=AuditMedia(
            media_count=int(media_count or 0),
            total_encrypted_bytes=int(total_encrypted_bytes or 0),
        ),
        sessions=AuditSessions(active_sign_ins=active_sign_ins),
        fields_that_do_not_exist=list(FIELDS_THAT_DO_NOT_EXIST),
        generated_at=now,
    )
