"""Authentication endpoints: registration, login, token refresh and logout."""
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response, status
from jose import jwt
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import (
    LoginRequest,
    LogoutRequest,
    RefreshRequest,
    RegisterRequest,
    TokenResponse,
    UserPublic,
)
from app.core.config import get_settings
from app.core.db import get_db
from app.core.deps import get_current_user
from app.core.ratelimit import get_client_ip, limiter, rate_limit
from app.core.security import hash_password, hash_password_async, verify_password_async
from app.core.tokens import (
    TokenExpired,
    TokenInvalid,
    create_access_token,
    create_refresh_token,
    decode_token,
)
from app.models.refresh_token import RefreshToken
from app.models.user import User
from app.ws.registry import registry

router = APIRouter(prefix="/auth", tags=["auth"])
log = logging.getLogger("nullspace.auth")

_DUMMY_PASSWORD_HASH: str | None = None
_MAX_GRACE_CHAIN_HOPS = 5
_MAX_GRACE_ATTEMPTS = 3


def ensure_utc(dt: datetime) -> datetime:
    """Normalise a datetime to UTC; naive values (e.g. from SQLite) are treated as UTC."""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


async def _find_grace_head(
    session: AsyncSession,
    start_row: RefreshToken,
    now: datetime,
    grace_seconds: int,
) -> RefreshToken | None:
    """Follow replaced_by_jti up to 5 hops within the grace window to find a live head."""
    grace_delta = timedelta(seconds=grace_seconds)
    head = start_row
    for _ in range(_MAX_GRACE_CHAIN_HOPS):
        if head.revoked_at is None:
            break
        if (
            head.replaced_by_jti is None
            or ensure_utc(head.expires_at) <= now
            or (now - ensure_utc(head.revoked_at)) > grace_delta
        ):
            return None
        next_res = await session.execute(
            select(RefreshToken)
            .where(RefreshToken.jti == head.replaced_by_jti)
            .execution_options(populate_existing=True)
        )
        next_row = next_res.scalar_one_or_none()
        if next_row is None or next_row.user_id != start_row.user_id:
            return None
        head = next_row

    if head.revoked_at is not None or ensure_utc(head.expires_at) <= now:
        return None
    return head


async def _complete_rotation(
    session: AsyncSession,
    user_id: uuid.UUID,
    revoked_jti: uuid.UUID,
    access_minutes: int,
    log_message: str,
) -> TokenResponse:
    """Issue a new access/refresh pair, link replaced_by_jti on revoked_jti, commit, and log."""
    new_access_token = create_access_token(user_id)
    new_refresh_token, new_jti, new_expires_at = create_refresh_token(user_id)

    session.add(
        RefreshToken(
            jti=new_jti,
            user_id=user_id,
            expires_at=new_expires_at,
        )
    )
    await session.execute(
        update(RefreshToken)
        .where(RefreshToken.jti == revoked_jti)
        .values(replaced_by_jti=new_jti)
        .execution_options(synchronize_session=False)
    )
    await session.commit()

    log.info(log_message, user_id)
    return TokenResponse(
        access_token=new_access_token,
        refresh_token=new_refresh_token,
        token_type="bearer",
        expires_in=access_minutes * 60,
    )


def _get_dummy_password_hash() -> str:
    """Return a precomputed bcrypt hash for constant-time dummy password checks."""
    global _DUMMY_PASSWORD_HASH
    if _DUMMY_PASSWORD_HASH is None:
        _DUMMY_PASSWORD_HASH = hash_password("dummy_password_for_timing_mitigation")
    return _DUMMY_PASSWORD_HASH


@router.post(
    "/register",
    status_code=status.HTTP_201_CREATED,
    response_model=UserPublic,
    dependencies=[
        Depends(
            rate_limit(
                "register_ip",
                "rate_limit_register_count",
                "rate_limit_register_window",
                get_client_ip,
            )
        )
    ],
)
async def register(
    request: RegisterRequest,
    session: Annotated[AsyncSession, Depends(get_db)],
) -> User:
    """Register a new user account."""
    stmt = select(User).where(User.username == request.username)
    result = await session.execute(stmt)
    if result.scalar_one_or_none() is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="username_taken",
        )

    password_hash = await hash_password_async(request.password)

    user = User(
        username=request.username,
        password_hash=password_hash,
        display_name=request.display_name,
    )
    session.add(user)

    try:
        await session.commit()
        await session.refresh(user)
    except IntegrityError as exc:
        await session.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="username_taken",
        ) from exc

    log.info("user registered: user_id=%s", user.user_id)
    return user


@router.get(
    "/me",
    status_code=status.HTTP_200_OK,
    response_model=UserPublic,
)
async def me(
    current_user: Annotated[User, Depends(get_current_user)],
) -> User:
    """Return the profile of the currently authenticated user."""
    return current_user


@router.post(
    "/login",
    status_code=status.HTTP_200_OK,
    response_model=TokenResponse,
    dependencies=[
        Depends(
            rate_limit(
                "login_ip",
                "rate_limit_login_ip_count",
                "rate_limit_login_ip_window",
                get_client_ip,
            )
        )
    ],
)
async def login(
    request: LoginRequest,
    session: Annotated[AsyncSession, Depends(get_db)],
) -> TokenResponse:
    """Authenticate with username and password, returning access and refresh JWTs."""
    settings = get_settings()
    if settings.rate_limit_enabled:
        allowed, retry_after = limiter.check(
            "login_user",
            request.username,
            settings.rate_limit_login_user_count,
            settings.rate_limit_login_user_window,
        )
        if not allowed:
            log.warning("login rate limit exceeded for username")
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="rate_limited",
                headers={"Retry-After": str(retry_after)},
            )

    stmt = select(User).where(User.username == request.username)
    result = await session.execute(stmt)
    user = result.scalar_one_or_none()

    if user is None:
        # Constant-time dummy verification to mitigate username enumeration
        await verify_password_async(request.password, _get_dummy_password_hash())
        if settings.rate_limit_enabled:
            limiter.hit(
                "login_user",
                request.username,
                settings.rate_limit_login_user_count,
                settings.rate_limit_login_user_window,
            )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid_credentials",
        )

    valid = await verify_password_async(request.password, user.password_hash)
    if not valid:
        if settings.rate_limit_enabled:
            limiter.hit(
                "login_user",
                request.username,
                settings.rate_limit_login_user_count,
                settings.rate_limit_login_user_window,
            )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid_credentials",
        )

    limiter.reset("login_user", request.username)

    access_token = create_access_token(user.user_id)
    refresh_token, jti, expires_at = create_refresh_token(user.user_id)

    rt = RefreshToken(
        jti=jti,
        user_id=user.user_id,
        expires_at=expires_at,
    )
    session.add(rt)
    await session.commit()

    log.info("user logged in: user_id=%s", user.user_id)
    return TokenResponse(
        access_token=access_token,
        refresh_token=refresh_token,
        token_type="bearer",
        expires_in=settings.jwt_access_minutes * 60,
    )


@router.post(
    "/refresh",
    status_code=status.HTTP_200_OK,
    response_model=TokenResponse,
    dependencies=[
        Depends(
            rate_limit(
                "refresh_ip",
                "rate_limit_refresh_count",
                "rate_limit_refresh_window",
                get_client_ip,
            )
        )
    ],
)
async def refresh(
    request: RefreshRequest,
    session: Annotated[AsyncSession, Depends(get_db)],
) -> TokenResponse:
    """Rotate an existing single-use refresh token and return a new access/refresh pair."""
    settings = get_settings()
    try:
        claims = decode_token(request.refresh_token, expected_type="refresh")
    except TokenExpired as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="token_expired",
        ) from exc
    except TokenInvalid as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid_token",
        ) from exc

    try:
        jti = uuid.UUID(claims["jti"])
        user_id = uuid.UUID(claims["sub"])
    except (KeyError, ValueError, TypeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid_token",
        ) from exc

    now = datetime.now(UTC)
    # Atomically revoke presented refresh token
    stmt = (
        update(RefreshToken)
        .where(
            RefreshToken.jti == jti,
            RefreshToken.revoked_at.is_(None),
            RefreshToken.expires_at > now,
        )
        .values(revoked_at=now)
    )
    res = await session.execute(stmt)

    if res.rowcount == 1:
        return await _complete_rotation(
            session,
            user_id,
            jti,
            settings.jwt_access_minutes,
            "token refreshed: user_id=%s",
        )

    # rowcount == 0: lookup row to diagnose reason
    lookup_stmt = select(RefreshToken).where(RefreshToken.jti == jti)
    lookup_res = await session.execute(lookup_stmt)
    row = lookup_res.scalar_one_or_none()

    if row is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid_token",
        )

    if row.revoked_at is not None:
        if settings.refresh_reuse_grace_seconds > 0:
            attempt_row: RefreshToken | None = row
            for attempt in range(_MAX_GRACE_ATTEMPTS):
                if attempt > 0:
                    now = datetime.now(UTC)
                    session.expire_all()
                    reread_res = await session.execute(
                        select(RefreshToken)
                        .where(RefreshToken.jti == jti)
                        .execution_options(populate_existing=True)
                    )
                    attempt_row = reread_res.scalar_one_or_none()
                    if attempt_row is None:
                        break
                head = await _find_grace_head(
                    session,
                    attempt_row,
                    now,
                    settings.refresh_reuse_grace_seconds,
                )
                if head is None:
                    break
                head_res = await session.execute(
                    update(RefreshToken)
                    .where(
                        RefreshToken.jti == head.jti,
                        RefreshToken.revoked_at.is_(None),
                        RefreshToken.expires_at > now,
                    )
                    .values(revoked_at=now)
                    .execution_options(synchronize_session=False)
                )
                if head_res.rowcount == 1:
                    return await _complete_rotation(
                        session,
                        user_id,
                        head.jti,
                        settings.jwt_access_minutes,
                        "refresh_grace_used user_id=%s",
                    )
            else:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail="refresh_busy",
                    headers={"Retry-After": "1"},
                )

        # Token reuse detected! Revoke all tokens for this user
        await session.execute(
            update(RefreshToken)
            .where(
                RefreshToken.user_id == row.user_id,
                RefreshToken.revoked_at.is_(None),
            )
            .values(revoked_at=now)
        )
        await session.commit()
        await registry.close_user(row.user_id, code=4401, reason="session_revoked")
        log.warning("refresh reuse detected: user_id=%s", row.user_id)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="refresh_reuse_detected",
        )

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="token_expired",
    )


@router.post(
    "/logout",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def logout(
    request: LogoutRequest,
    session: Annotated[AsyncSession, Depends(get_db)],
) -> Response:
    """Revoke a refresh token.

    Idempotent: returns 204 even if invalid, expired, or already revoked.
    """
    try:
        claims = jwt.decode(
            request.refresh_token,
            get_settings().jwt_secret,
            algorithms=["HS256"],
            options={"verify_exp": False, "verify_signature": True},
        )
        jti_raw = claims.get("jti")
        if jti_raw:
            jti = uuid.UUID(str(jti_raw))
            now = datetime.now(UTC)
            stmt = (
                update(RefreshToken)
                .where(
                    RefreshToken.jti == jti,
                    RefreshToken.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            await session.execute(stmt)
            await session.commit()
            log.info("token revoked on logout")
    except Exception:
        # Idempotent: garbage, expired, or malformed tokens still return 204
        pass

    return Response(status_code=status.HTTP_204_NO_CONTENT)
