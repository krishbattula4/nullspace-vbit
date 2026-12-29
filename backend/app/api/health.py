from fastapi import APIRouter, Response
from sqlalchemy import text

from app.core.db import get_session_factory

router = APIRouter(tags=["health"])


@router.get("/ping")
async def ping() -> dict:
    """Lightweight liveness check with no database access (safe for wake-up pings)."""
    return {"status": "ok"}


@router.head("/ping", include_in_schema=False)
async def ping_head() -> Response:
    """Lightweight HEAD liveness check with no database access."""
    return Response(status_code=200)


@router.get("/health")
async def health() -> dict:
    """Liveness plus a real database round trip, so a green /health means the stack is usable."""
    db_status = "ok"
    try:
        async with get_session_factory()() as session:
            await session.execute(text("SELECT 1"))
    except Exception as exc:  # noqa: BLE001 - report any failure instead of crashing
        db_status = f"unavailable: {type(exc).__name__}"
    return {"status": "ok", "db": db_status}
