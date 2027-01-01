# ADR-003: Security Hardening (Rate Limits, Headers, Body Caps, CORS, WebSocket Auth)

- Status: accepted
- Date: 2026-12-09
- Task: P8.7

## Context

Nullspace is an end-to-end encrypted one-to-one messenger. While message content is protected by X3DH and Double Ratchet cryptography, the server remains exposed to endpoint flooding, password brute-forcing, one-time prekey depletion, oversized payloads, cross-origin abuse, and stale WebSocket sessions surviving token expiration or session revocation.

## Decision

### 1. Sliding-Window Rate Limiting (`backend/app/core/ratelimit.py`)
An in-memory sliding-window limiter (`RateLimiter`) bounds key memory at 50,000 LRU entries (`OrderedDict`), prunes expired timestamps on access, and takes an injectable clock (`time.monotonic` by default) for deterministic testing. Every limit and window is configurable via `Settings`.

| Scope | Bucket | Default Limit | Window | Rationale |
|---|---|---|---|---|
| `POST /auth/login` (IP) | `login_ip` | 10 | 60 s | Caps single-IP credential stuffing bursts while allowing shared NAT retries. |
| `POST /auth/login` (username, failures only) | `login_user` | 10 | 900 s | Stops distributed password guessing against one account; resets on valid login. |
| `POST /auth/register` (IP) | `register_ip` | 20 | 3600 s | Prevents automated account spam without blocking small shared classrooms/NATs. |
| `POST /auth/refresh` (IP) | `refresh_ip` | 60 | 60 s | Allows multi-tab refreshes and grace retries while bounding refresh storms. |
| `GET /users/search` (user) | `users_search` | 60 | 60 s | Supports interactive typeahead search without allowing full-directory scraping. |
| `GET /keys/bundle/{user_id}` (requester + target) | `bundle_target` | 10 | 3600 s | Prevents an abusive peer from draining a target user's one-time prekeys. |
| `GET /keys/bundle/{user_id}` (requester total) | `bundle_user` | 60 | 3600 s | Bounds broad prekey harvesting across many targets. |
| WebSocket `MESSAGE` frames (user) | `ws_message` | 30 | 10 s | Allows burst messaging while capping socket spam; returns `ERROR rate_limited` without closing the socket. |

- **Trusted Proxy Rule (`TRUSTED_PROXY_COUNT`)**: By default (`0`), `X-Forwarded-For` is ignored and `request.client.host` is used so clients cannot spoof their IP. When deployed behind `N` trusted reverse proxies (`TRUSTED_PROXY_COUNT=N`), the server selects the IP `N` hops from the right in `X-Forwarded-For`.
- **Username Lockout Trade-off**: After 10 failed logins in 900 s for a username, subsequent attempts for that username return HTTP `429 rate_limited` even with the correct password until the window expires. An attacker can temporarily slow a victim's login, which is accepted in exchange for blocking distributed password guessing; unknown and existing usernames behave identically (`401 invalid_credentials` below limit, `429 rate_limited` above) to prevent username enumeration.

### 2. Token Lifetimes & Open WebSocket Lifecycle
- **Access tokens**: 15 minutes (`JWT_ACCESS_MINUTES=15`).
- **Refresh tokens**: 30 days sliding (`JWT_REFRESH_DAYS=30`) with single-use rotation and a 30-second grace window (`REFRESH_REUSE_GRACE_SECONDS=30`) for lost responses and multi-tab races (see ADR-002).
- **WebSocket Token Expiry**: On `AUTH`, the registry records the access token's `exp` claim. When `WS_ENFORCE_TOKEN_EXPIRY=true`, both the heartbeat loop and incoming frame handler close the socket with code `4401` (`token_expired`) once `now > exp + WS_TOKEN_GRACE_SECONDS` (default `60` s), prompting the client to refresh its access token and reconnect.
- **Session Revocation**: When `/auth/refresh` detects reuse of a rotated token outside the grace window and revokes all user refresh tokens, it also calls `registry.close_user(user_id, 4401, "session_revoked")` so compromised sessions lose active sockets immediately. Ordinary `POST /auth/logout` revokes only the presented device's refresh token and intentionally does **not** close WebSockets belonging to other devices.

### 3. CORS & WebSocket Origin
- `CORSMiddleware` allows only origins in `CORS_ORIGINS`, `allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"]`, `allow_headers=["Authorization", "Content-Type"]`, `allow_credentials=False` (bearer tokens travel in headers, not cookies), and `max_age=600`.
- Outside `development` and `test`, `Settings` refuses to start (`ValueError`) if `CORS_ORIGINS` contains `"*"`.
- The `/ws` handshake checks `Origin`: if present and not in `CORS_ORIGINS`, the connection is closed before `accept()` (HTTP `403`). Requests without an `Origin` header (CLI tools, test clients, integration runner) are permitted because cross-site browser pages always send `Origin`.

### 4. Security Headers, CSP & HSTS (`backend/app/core/security_headers.py`)
Every HTTP response receives `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and `Cross-Origin-Resource-Policy: same-site`.
- **Backend CSP**: `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` locks down JSON API responses (skipped only on `/docs`, `/redoc`, and `/openapi.json` when `APP_ENV=development` so Swagger UI can load scripts).
- **Frontend Host CSP & Permissions-Policy (Deployment Requirement)**: The API CSP and headers apply only to API responses; the static frontend host (Vercel/nginx/CDN/reverse proxy) **must** serve its own CSP and security headers for the React + libsignal app:
  ```text
  default-src 'self'; connect-src 'self' <api> <ws>; img-src 'self' blob: data:; media-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'
  ```
  - On the **frontend host**, `Permissions-Policy` must allow `camera=(self)` and `microphone=(self)` (`Permissions-Policy: camera=(self), microphone=(self), geolocation=()`) so the in-browser safety-number QR scanner (`QrScanner.tsx`) and encrypted voice messages (`voiceRecorder.ts`, `getUserMedia`) work on the app's own origin while still denying geolocation and third-party camera/microphone access. The CSP must include `media-src 'self' blob:` for decrypted voice message playback. The API continues to send `camera=(), microphone=()`.
  - The pre-paint theme script lives in `frontend/public/theme-init.js` (`<script src="/theme-init.js"></script>`) rather than inline in `index.html` so `script-src 'self'` remains strict.
- **Cache-Control**: `no-store` is added on `/auth/*`, `/keys/*`, `/conversations/*`, and `/users/*`.
- **HSTS**: `Strict-Transport-Security: max-age=31536000; includeSubDomains` is emitted only when `ENABLE_HSTS=true` (default `false` for local plain HTTP development; enable in HTTPS production).

### 5. Request Body Size Limits (`backend/app/core/body_limit.py`)
An ASGI middleware rejects both oversized `Content-Length` headers and chunked/streaming bodies exceeding path limits with HTTP `413 {"detail": "payload_too_large"}` before JSON/Pydantic parsing:
- `/auth/*`: 16 KiB (`MAX_BODY_AUTH_BYTES=16384`)
- `/keys/*`: 256 KiB (`MAX_BODY_KEYS_BYTES=262144`)
- `/media` / `/media/*`: 6 MiB (`MAX_BODY_MEDIA_BYTES=6291456`, inherited by future media upload routes)
- Everything else: 1 MiB (`MAX_BODY_DEFAULT_BYTES=1048576`)
WebSocket frames remain bounded separately by `MAX_MESSAGE_BYTES` (64 KiB).

## Consequences & Out-of-Scope Limitations

- **Not Covered**:
  1. **Distributed rate limiting across multiple server processes/replicas**: the limiter is process-local in memory (deploy behind a shared store such as Redis if horizontally scaling).
  2. **Automated bot protection / CAPTCHA**: not implemented.
  3. **Network-layer or volumetric DDoS protection**: must be handled at the edge/reverse proxy/cloud provider.
