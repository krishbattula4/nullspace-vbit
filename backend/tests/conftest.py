"""Tests default to SQLite (aiosqlite) so no PostgreSQL is needed locally; CI sets DATABASE_URL."""
import os
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("BCRYPT_ROUNDS", "4")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///./test.db")
os.environ.setdefault("JWT_SECRET", "test-secret")

import pytest  # noqa: E402
from httpx import ASGITransport, AsyncClient  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession  # noqa: E402

from app.core.config import get_settings  # noqa: E402
from app.core.db import Base, dispose_engine, get_engine, get_session_factory  # noqa: E402
from app.core.ratelimit import limiter  # noqa: E402
from app.main import app  # noqa: E402


@pytest.fixture(autouse=True)
def disable_refresh_grace_by_default() -> Iterator[None]:
    """Disable refresh reuse grace by default so existing reuse tests keep immediate revocation."""
    settings = get_settings()
    previous = settings.refresh_reuse_grace_seconds
    settings.refresh_reuse_grace_seconds = 0
    try:
        yield
    finally:
        settings.refresh_reuse_grace_seconds = previous


@pytest.fixture(autouse=True)
def disable_rate_limit_by_default() -> Iterator[None]:
    """Disable rate limiting by default so existing test suites are unaffected."""
    settings = get_settings()
    previous = settings.rate_limit_enabled
    settings.rate_limit_enabled = False
    limiter.clear()
    try:
        yield
    finally:
        limiter.clear()
        settings.rate_limit_enabled = previous


@pytest.fixture(autouse=True)
async def setup_database() -> AsyncIterator[None]:
    engine = get_engine()
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield
    finally:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)
        await dispose_engine()


@pytest.fixture(scope="session", autouse=True)
def cleanup_test_db():
    yield
    db_file = Path("test.db")
    if db_file.exists():
        try:
            db_file.unlink()
        except OSError:
            pass


@pytest.fixture
async def db_session() -> AsyncIterator[AsyncSession]:
    async with get_session_factory()() as session:
        yield session


@pytest.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
