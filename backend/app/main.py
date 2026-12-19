"""FastAPI application entry point. Routers are registered here, one per phase."""
import asyncio
import logging
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api import audit, auth, conversations, health, keys, media, users, ws
from app.core.body_limit import BodyLimitMiddleware
from app.core.config import get_settings
from app.core.db import dispose_engine
from app.core.security_headers import SecurityHeadersMiddleware
from app.media_cleanup import media_cleanup_loop

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logging.getLogger("aiosqlite").setLevel(logging.WARNING)
log = logging.getLogger("nullspace")


@asynccontextmanager
async def lifespan(_: FastAPI):
    settings = get_settings()
    log.info("starting Nullspace backend (env=%s)", settings.app_env)
    cleanup_task = asyncio.create_task(
        media_cleanup_loop(settings.media_cleanup_interval_seconds),
        name="media-cleanup",
    )
    try:
        yield
    finally:
        cleanup_task.cancel()
        with suppress(asyncio.CancelledError):
            await cleanup_task
        await dispose_engine()
        log.info("backend stopped")


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="Nullspace API",
        version="0.1.0",
        description=(
            "Backend for the Nullspace verifiable end-to-end encrypted messenger. "
            "The server stores and relays ciphertext only."
        ),
        lifespan=lifespan,
    )
    app.add_middleware(BodyLimitMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
        # Browsers hide Retry-After from cross-origin pages unless it is exposed (429 countdown).
        expose_headers=["Retry-After"],
        max_age=600,
    )
    app.add_middleware(SecurityHeadersMiddleware)

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        sanitized_errors = []
        for err in jsonable_encoder(exc.errors()):
            if isinstance(err, dict):
                loc = err.get("loc")
                if (
                    (isinstance(loc, list) and "password" in loc)
                    or (
                        err.get("type") == "json_invalid"
                        and request.url.path.endswith("/register")
                    )
                ):
                    err.pop("input", None)
                elif isinstance(err.get("input"), dict) and "password" in err["input"]:
                    err["input"] = {
                        key: value
                        for key, value in err["input"].items()
                        if key != "password"
                    }
            sanitized_errors.append(err)
        return JSONResponse(
            status_code=422,
            content={"detail": sanitized_errors},
        )

    app.include_router(health.router)
    app.include_router(auth.router)
    app.include_router(ws.router)
    app.include_router(users.router)
    app.include_router(conversations.router)
    app.include_router(keys.router)
    app.include_router(audit.router)
    app.include_router(media.router)
    return app


app = create_app()
