"""ASGI middleware applying strict security headers to every HTTP response."""
from __future__ import annotations

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import get_settings

_DOCS_PATHS = ("/docs", "/redoc", "/openapi.json")
_NO_STORE_PREFIXES = ("/auth", "/keys", "/conversations", "/users", "/media")


def _matches_prefix(path: str, prefix: str) -> bool:
    return path == prefix or path.startswith(f"{prefix}/")


class SecurityHeadersMiddleware:
    """Attach baseline HTTP security headers, path-scoped Cache-Control, CSP, and optional HSTS."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path: str = scope.get("path", "")
        settings = get_settings()
        skip_csp = settings.app_env == "development" and path in _DOCS_PATHS
        needs_no_store = any(_matches_prefix(path, prefix) for prefix in _NO_STORE_PREFIXES)
        enable_hsts = settings.enable_hsts

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Content-Type-Options"] = "nosniff"
                headers["X-Frame-Options"] = "DENY"
                headers["Referrer-Policy"] = "no-referrer"
                headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
                headers["Cross-Origin-Resource-Policy"] = "same-site"
                if not skip_csp:
                    headers["Content-Security-Policy"] = (
                        "default-src 'none'; frame-ancestors 'none'"
                    )
                if needs_no_store:
                    headers["Cache-Control"] = "no-store"
                if enable_hsts:
                    headers["Strict-Transport-Security"] = (
                        "max-age=31536000; includeSubDomains"
                    )
            await send(message)

        await self.app(scope, receive, send_wrapper)
