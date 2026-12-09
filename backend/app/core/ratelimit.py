"""In-memory sliding-window rate limiter and FastAPI dependency helpers."""
from __future__ import annotations

import inspect
import logging
import math
import time
from collections import OrderedDict, deque
from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import Depends, HTTPException, Request, status

from app.core.config import get_settings
from app.core.deps import get_current_user
from app.models.user import User

log = logging.getLogger("nullspace.ratelimit")

DEFAULT_MAX_KEYS = 50_000


class RateLimiter:
    """Bounded-memory sliding-window rate limiter with an injectable clock."""

    def __init__(
        self,
        clock: Callable[[], float] = time.monotonic,
        max_keys: int = DEFAULT_MAX_KEYS,
    ) -> None:
        self.clock = clock
        self.max_keys = max_keys
        self._buckets: OrderedDict[tuple[str, str], deque[float]] = OrderedDict()

    def __len__(self) -> int:
        return len(self._buckets)

    def _prune(
        self,
        bucket: str,
        key: str,
        window_seconds: int,
        now: float,
    ) -> deque[float] | None:
        full_key = (bucket, key)
        timestamps = self._buckets.get(full_key)
        if timestamps is None:
            return None
        cutoff = now - window_seconds
        while timestamps and timestamps[0] <= cutoff:
            timestamps.popleft()
        if not timestamps:
            del self._buckets[full_key]
            return None
        self._buckets.move_to_end(full_key)
        return timestamps

    def check(
        self,
        bucket: str,
        key: str,
        limit: int,
        window_seconds: int,
    ) -> tuple[bool, int]:
        """Check whether a hit would be allowed without recording a new timestamp."""
        now = self.clock()
        timestamps = self._prune(bucket, key, window_seconds, now)
        if limit <= 0:
            return False, max(1, window_seconds)
        if timestamps is not None and len(timestamps) >= limit:
            retry_after = max(1, math.ceil((timestamps[0] + window_seconds) - now))
            return False, retry_after
        return True, 0

    def hit(
        self,
        bucket: str,
        key: str,
        limit: int,
        window_seconds: int,
    ) -> tuple[bool, int]:
        """Record an attempt if within limit; return (allowed, retry_after_seconds)."""
        now = self.clock()
        timestamps = self._prune(bucket, key, window_seconds, now)
        if limit <= 0:
            return False, max(1, window_seconds)
        if timestamps is not None and len(timestamps) >= limit:
            retry_after = max(1, math.ceil((timestamps[0] + window_seconds) - now))
            return False, retry_after

        full_key = (bucket, key)
        if timestamps is None:
            while len(self._buckets) >= self.max_keys:
                self._buckets.popitem(last=False)
            timestamps = deque()
            self._buckets[full_key] = timestamps

        timestamps.append(now)
        self._buckets.move_to_end(full_key)
        return True, 0

    def reset(self, bucket: str, key: str) -> None:
        """Clear recorded hits for a single (bucket, key) pair."""
        self._buckets.pop((bucket, key), None)

    def clear(self) -> None:
        """Clear all recorded rate-limit buckets."""
        self._buckets.clear()


limiter = RateLimiter()


def get_client_ip(request: Request) -> str:
    """Resolve the client IP, consulting X-Forwarded-For only for trusted proxies."""
    settings = get_settings()
    if settings.trusted_proxy_count > 0:
        xff = request.headers.get("x-forwarded-for", "")
        if xff:
            parts = [part.strip() for part in xff.split(",") if part.strip()]
            if len(parts) >= settings.trusted_proxy_count:
                return parts[-settings.trusted_proxy_count]
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def rate_limit(
    bucket: str,
    limit_setting: str,
    window_setting: str,
    key_func: Callable[..., str],
) -> Callable[..., Awaitable[None]]:
    """Build a FastAPI dependency enforcing a configurable sliding-window rate limit."""
    param_count = len(inspect.signature(key_func).parameters)

    async def _enforce(request: Request, key: str) -> None:
        settings = get_settings()
        if not settings.rate_limit_enabled:
            return
        limit = int(getattr(settings, limit_setting))
        window = int(getattr(settings, window_setting))
        allowed, retry_after = limiter.hit(bucket, key, limit, window)
        if not allowed:
            log.warning(
                "rate limit exceeded: bucket=%s client=%s",
                bucket,
                get_client_ip(request),
            )
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="rate_limited",
                headers={"Retry-After": str(retry_after)},
            )

    if param_count >= 2:

        async def _user_dep(
            request: Request,
            current_user: Annotated[User, Depends(get_current_user)],
        ) -> None:
            if not get_settings().rate_limit_enabled:
                return
            await _enforce(request, key_func(request, current_user))

        return _user_dep

    async def _req_dep(request: Request) -> None:
        if not get_settings().rate_limit_enabled:
            return
        await _enforce(request, key_func(request))

    return _req_dep
