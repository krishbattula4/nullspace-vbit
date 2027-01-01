# Deploying Nullspace (Vercel + Render + Neon)

This guide covers deploying Nullspace with placeholders only. **Never commit real secrets, tokens, or production URLs to git.**

## Architecture

- **Frontend**: Vercel (static Vite/React build from `frontend/dist`, configured by `frontend/vercel.json`).
- **Backend**: Render Web Service (FastAPI + WebSockets, built from `backend/Dockerfile`).
- **Database**: Neon (managed PostgreSQL).

## 1. Neon (PostgreSQL)

1. Create a Neon project and database.
2. Copy the connection string and convert it for SQLAlchemy + `asyncpg`:
   - Neon dashboard format: `postgresql://<user>:<password>@<neon-host>/<db>?sslmode=require`
   - Backend `DATABASE_URL` format:
     ```text
     postgresql+asyncpg://<user>:<password>@<neon-host>/<db>?ssl=require
     ```
   - `asyncpg` uses `ssl=require` (not `sslmode=require`, and remove `channel_binding=require` if present).
   - Avoid raw `%` characters in passwords or URL-escape them carefully (`alembic.ini` uses `ConfigParser` interpolation).

## 2. Render (Backend Web Service)

- **Root directory**: `backend`
- **Runtime**: Docker (`backend/Dockerfile`)
- **Startup command**: handled by `Dockerfile` `CMD`:
  ```sh
  alembic upgrade head && exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}
  ```
- **Health check path**: `/ping` (supports `GET` and `HEAD`, returns `{"status":"ok"}`, never opens a DB session — avoids waking Neon on keep-alive pings). Use `/health` only when you explicitly want to verify DB connectivity.

### Required Backend Environment Variables

| Variable | Example / Placeholder | Notes |
| --- | --- | --- |
| `APP_ENV` | `production` | Enables strict `JWT_SECRET` and `CORS_ORIGINS` validation. |
| `DATABASE_URL` | `postgresql+asyncpg://<user>:<password>@<neon-host>/<db>?ssl=require` | Overrides `POSTGRES_*` fields when set. |
| `JWT_SECRET` | `<64-hex-chars-from-openssl-rand-hex-32>` | Must be at least 32 characters and not `change-me`. |
| `CORS_ORIGINS` | `https://<your-frontend-domain>` | Comma-separated exact origins; `*` is rejected outside dev/test. |
| `ENABLE_HSTS` | `true` | Emit `Strict-Transport-Security` over HTTPS. |
| `TRUSTED_PROXY_COUNT` | `1` | Set to the number of trusted reverse proxies in front of Render (typically `1`) so rate limits read the real client IP. |
| `PORT` | `8000` | Render injects `PORT` automatically; container defaults to `8000`. |

### Optional Backend Environment Variables (Defaults Shown)

| Variable | Default | Notes |
| --- | --- | --- |
| `BCRYPT_ROUNDS` | `12` | Password hashing cost. |
| `JWT_ACCESS_MINUTES` | `15` | Access token lifetime. |
| `JWT_REFRESH_DAYS` | `30` | Sliding refresh token lifetime. |
| `REFRESH_REUSE_GRACE_SECONDS` | `30` | Grace window for rotated refresh tokens. |
| `MEDIA_DIR` | `/data/media` | Local directory for encrypted media blobs (see note below). |
| `MEDIA_TTL_HOURS` | `168` | Encrypted media lifetime (7 days). |
| `MEDIA_CLEANUP_INTERVAL_SECONDS` | `3600` | Expired-media cleanup interval. |
| `MAX_MEDIA_BYTES` | `5242896` | Max encrypted media size (5 MiB + 16-byte tag). |
| `MAX_MESSAGE_BYTES` | `65536` | Max WebSocket message frame size. |
| `RATE_LIMIT_ENABLED` | `true` | Leave enabled in production. |
| `WS_ENFORCE_TOKEN_EXPIRY` | `true` | Closes expired sockets with code `4401`. |
| `WS_TOKEN_GRACE_SECONDS` | `60` | Grace window after access token expiry. |
| `MAX_BODY_AUTH_BYTES` | `16384` | `/auth/*` request cap. |
| `MAX_BODY_KEYS_BYTES` | `262144` | `/keys/*` request cap. |
| `MAX_BODY_MEDIA_BYTES` | `6291456` | `/media/*` request cap. |
| `MAX_BODY_DEFAULT_BYTES` | `1048576` | Default request cap. |

Rate-limit counts/windows (`RATE_LIMIT_*`) are also configurable via env vars; see `.env.example` for the full list.

> **Ephemeral media storage note**: On Render's free tier, local disk (`MEDIA_DIR`) is ephemeral and resets on restart/redeploy. Persistent object storage is out of scope for P9.7.

## 3. Vercel (Frontend Static Site)

- **Root directory**: `frontend`
- **Build command**: `npm run build`
- **Output directory**: `dist`
- **Routing & Headers**: `frontend/vercel.json` rewrites SPA routes (including `/invite/:username`, `/chat/:conversationId`, and `/chat/:conversationId/verify`) to `/index.html` after serving matching static files, and sets ADR-003 security headers.

### Required Frontend Environment Variables

| Variable | Example / Placeholder | Notes |
| --- | --- | --- |
| `VITE_API_URL` | `https://<your-backend-domain>` | No trailing slash. Exposed to the browser at build time. |
| `VITE_WS_URL` | `wss://<your-backend-domain>/ws` | Must use `wss://` in production. Exposed to the browser at build time. |

> [!IMPORTANT]
> **REQUIRED BEFORE SHARING THE APP LINK**:
> `frontend/vercel.json` ships with `connect-src 'self' https: wss:` as a temporary placeholder so no real backend URL is committed to git.
> **Before sharing the app link with users**, replace `https: wss:` in `frontend/vercel.json`'s `Content-Security-Policy` header (or in your deployment fork/override) with your exact backend origins:
> ```text
> default-src 'self'; connect-src 'self' https://<your-backend-domain> wss://<your-backend-domain>; img-src 'self' blob: data:; media-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'
> ```
> Redeploy Vercel after updating the CSP and after changing any `VITE_*` variable (Vite bakes them into the bundle at build time).

## 4. Security Header Notes

- `script-src 'self'` stays strict because the pre-paint theme script is served from `frontend/public/theme-init.js` rather than inline in `index.html`.
- `img-src 'self' blob: data:` allows invite QR codes and safety-number QR codes rendered as `data:` URLs plus decrypted media `blob:` URLs; `media-src 'self' blob:` allows decrypted voice message playback from `blob:` URLs.
- `Permissions-Policy: camera=(self), microphone=(self), geolocation=()` is used on the frontend so `QrScanner.tsx` can scan safety-number QR codes and `voiceRecorder.ts` can record encrypted voice messages on the app's own origin; the backend API keeps `camera=(), microphone=()`.

## 5. Post-Deploy Smoke Checks

1. `GET https://<your-backend-domain>/ping` and `HEAD https://<your-backend-domain>/ping` return `200` (`{"status":"ok"}`).
2. `GET https://<your-backend-domain>/health` returns `200` with `{"status":"ok","db":"ok"}`.
3. Open `https://<your-frontend-domain>` in DevTools with no CSP violations in the console.
4. Register two accounts, confirm WebSocket connects (`wss://`), send and receive an encrypted message.
5. Verify a first visit shows the light theme (`data-theme="light"`); then switch to dark theme, reload, and verify `data-theme="dark"` is set on first paint without CSP errors.
6. Open **Share my ID** and verify the invite QR renders (`data:image/png;base64,...`).
7. Open `/chat/<conversationId>/verify` and verify the safety-number QR renders.
8. Open `https://<your-frontend-domain>/invite/<username>` directly in a new tab (hard load) and verify it loads the invite screen instead of a 404.
