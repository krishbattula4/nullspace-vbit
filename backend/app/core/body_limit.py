"""ASGI middleware enforcing per-path maximum HTTP request body sizes."""
from __future__ import annotations

from starlette.datastructures import Headers
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import Settings, get_settings

_PAYLOAD_TOO_LARGE_BODY = b'{"detail":"payload_too_large"}'


def _limit_for_path(path: str, settings: Settings) -> int:
    if path == "/auth" or path.startswith("/auth/"):
        return settings.max_body_auth_bytes
    if path == "/keys" or path.startswith("/keys/"):
        return settings.max_body_keys_bytes
    if path == "/media" or path.startswith("/media/"):
        return settings.max_body_media_bytes
    return settings.max_body_default_bytes


async def _send_413(send: Send) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 413,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(_PAYLOAD_TOO_LARGE_BODY)).encode("ascii")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": _PAYLOAD_TOO_LARGE_BODY})


class BodyLimitMiddleware:
    """Reject HTTP requests whose Content-Length or streamed body exceeds the path limit."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path: str = scope.get("path", "")
        limit = _limit_for_path(path, get_settings())
        headers = Headers(scope=scope)
        content_length_raw = headers.get("content-length")

        if content_length_raw is not None:
            try:
                content_length = int(content_length_raw)
            except ValueError:
                content_length = -1
            if content_length > limit:
                await _send_413(send)
                return

        buffered: list[Message] = []
        total_bytes = 0
        while True:
            message = await receive()
            msg_type = message["type"]
            if msg_type == "http.disconnect":
                buffered.append(message)
                break
            if msg_type == "http.request":
                chunk = message.get("body", b"")
                total_bytes += len(chunk)
                if total_bytes > limit:
                    await _send_413(send)
                    return
                buffered.append(message)
                if not message.get("more_body", False):
                    break
            else:
                buffered.append(message)
                break

        idx = 0

        async def replay_receive() -> Message:
            nonlocal idx
            if idx < len(buffered):
                msg = buffered[idx]
                idx += 1
                return msg
            return await receive()

        await self.app(scope, replay_receive, send)
