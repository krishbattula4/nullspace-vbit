# Threat model

Scope: Nullspace v1, a one-to-one web chat. Protocol: X3DH key agreement and the Double Ratchet, run in the browser with `@privacyresearch/libsignal-protocol-typescript` (see `docs/decisions/001-signal-library.md`). The server is FastAPI plus PostgreSQL and stores ciphertext only.

Status column: **Done** means merged to main, **Planned** means a task on the plan, not yet built. This table is the single place that must be updated when a feature ships.

## 1. Assets

| # | Asset | Where it lives |
|---|---|---|
| A1 | Message plaintext | Sender and recipient browsers only (IndexedDB local store, P3.7) |
| A2 | Private identity key, signed prekey, one-time prekeys, session state | IndexedDB in each browser; never sent anywhere |
| A3 | Ciphertext and edit history | PostgreSQL (`message_versions`) |
| A4 | Account credentials | bcrypt hash in PostgreSQL; refresh token hash in PostgreSQL; refresh token in browser localStorage |
| A5 | Metadata: who talks to whom, when, message sizes, online status | PostgreSQL rows and server memory |
| A6 | Attachment contents | Encrypted blob on server disk; key travels inside a Signal message (P6) |

## 2. Adversaries

| # | Adversary | Capability assumed |
|---|---|---|
| T1 | Curious or compromised server operator | Reads the database, memory and logs; can modify code; can drop, delay, reorder or replace public keys |
| T2 | Network attacker | Reads and alters traffic; defeated by TLS when it is deployed |
| T3 | Active man in the middle at first contact | Substitutes a user's identity key when sessions are first created |
| T4 | Database leak | Attacker obtains a copy of the database, not the browsers |
| T5 | Stolen or shared device | Attacker has the browser profile of a logged-in user |
| T6 | Malicious script in the page (XSS) | Runs JavaScript in the user's origin |
| T7 | Abusive user | Floods endpoints, guesses passwords, fills the prekey pool |

## 3. What holds and what does not

| Threat | Result | Why | Status |
|---|---|---|---|
| T1 reads message content | **Holds** | Server receives only Signal ciphertext via `encryptedTransport.ts`. The envelope schema forbids unknown fields, so a plaintext field is invalid (P2.2), the WebSocket router enforces encrypted envelopes (P2.3/P3.9), and `integration_check.py` verifies no plaintext marker appears in DB or server logs. A PostgreSQL BYTEA audit remains planned (P8.4) | Done in client/relay (`P3.6b`, `P3.9`); DB BYTEA audit Planned (P8.4) |
| T1 sees metadata | **Does not hold** | Sender, recipient, timestamps, sizes, delivery and read times and presence are visible to the server by design. Sealed sender is out of scope | Accepted limitation |
| T1 withholds or drops messages | **Does not hold** | The server can delay or drop any message. Clients cannot prove a message was dropped | Accepted limitation |
| T1 or T3 substitutes a public key at first contact | **Detected, not prevented** | Trust on first use. A later key change always shows a KEY_CHANGED warning and never silently overwrites (P4.5). A user who compares the 60-digit safety number or scans the QR code (P4.1, P4.2) detects a substitution made at first contact | Crypto done; UI Planned (P4.6) |
| T2 reads or alters traffic | **Holds for content**, TLS needed for metadata and tokens | Content is end-to-end encrypted regardless of TLS. Access tokens and metadata rely on HTTPS and WSS in deployment | Deployment note |
| T4 database leak | **Holds for content** | Only ciphertext and bcrypt hashes are stored. Private keys are not in the database. Retracted messages keep their ciphertext by design (see section 4) | Done |
| T4 password cracking | **Partly holds** | bcrypt with cost set by configuration; passwords longer than 72 bytes are rejected, not truncated | Done |
| T5 stolen unlocked device | **Does not hold** | Keys in IndexedDB are not encrypted at rest and the refresh token is in localStorage. Anyone with the profile can read history and impersonate until the session is revoked. Logout clears tokens | Accepted limitation |
| T6 script injection | **Does not hold** | A script in the origin can read IndexedDB and localStorage. Mitigation is to keep the page free of injected HTML: React escapes by default, no `dangerouslySetInnerHTML`, strict API security headers (`nosniff`, `DENY`, `no-store`, backend `default-src 'none'`), and frontend-host CSP recommended in ADR-003 | API headers Done; frontend-host CSP deployment note (ADR-003) |
| T7 brute force and flooding | **Partly holds** | Refresh tokens rotate (30-day sliding, 30s grace) and reuse revokes all tokens and closes open WS sessions (`4401 session_revoked`). Per-IP and per-username failed-login rate limits, register/refresh/search/WS-message limits, per-target/per-user prekey bundle limits, path-scoped body size caps, strict CORS, and WS Origin + token-expiry enforcement are active. Single-process in-memory limiter; multi-replica distributed limits, CAPTCHA, and network DDoS remain out of scope (ADR-003) | Done for v1 single-instance (P8.7, P3.4) |
| Library risk | **Residual** | The browser library is a community port that Signal has not audited, with asm.js Curve25519. Revisit if Signal publishes an official browser build | Accepted, ADR 001 |

### Supply-chain risk

`@privacyresearch/libsignal-protocol-typescript` `0.0.16` was last published in June 2025 and is effectively unmaintained. We pin it (along with all frontend and backend dependencies, enforced via `save-exact=true`, `npm ci`, and exact `requirements*.txt` pins), keep its cryptographic test suite running in CI, and accept the residual supply-chain risk because the protocol code is small and stable and replacing it is out of scope for v1 (see ADR-004).

## 4. Edit, delete and retract are a rule, not a cryptographic guarantee

- **Delete before read** erases the ciphertext of every version in the live database rows and leaves a tombstone. The recipient has not yet opened the message, so nothing readable remains in the live database. This is the only case where deletion is enforced by the server. It does **not** erase old database backups or any copy a modified client already kept.
- **Retract after read** keeps the ciphertext, and both users can open it. The message is marked withdrawn, not erased. This is deliberate: what has been read cannot be silently removed.
- **Encrypted photos (P6.3)**: The media server stores only AES-GCM ciphertext, never the key, IV, or hash. However, the server **sees** the encrypted blob size, upload timestamp, uploader user ID, and conversation ID. Blobs expire after **7 days** (returning `404`). Because media blobs are not linked to message rows, deleting a photo message does **not** immediately erase the encrypted blob on disk; it stays until expiry. A failed or unsent upload may likewise leave an encrypted blob on disk until expiry. For JPEG, PNG, and WebP, client-side canvas re-encoding strips EXIF/GPS metadata (animated WebP becomes a still image). **GIFs are sent unchanged so they stay animated, so GIF metadata is not removed.**
- **Encrypted voice messages (P6.8)**: The media server stores only AES-GCM ciphertext and **cannot hear** the audio. However, it still sees the encrypted blob size (which reveals roughly how long the recording is), upload timestamp, uploader user ID, and conversation ID. Blobs expire after **7 days**, and deleting a voice message does not erase the blob on disk until expiry.
- **Built-in stickers (P6.7)**: Stickers are shipped locally and sent as equal-length (`29`-byte) encrypted JSON payloads, so the server **cannot tell which sticker** was sent. However, it still sees **who** sent a message, **when**, and the encrypted size — so it may guess that a message is a sticker or a short text.
- Nothing stops a recipient from copying or photographing a message before it is deleted. The system makes silent removal after reading impossible, not secrecy after reading.
- Only the sender may edit, delete or retract, enforced on the server (P5.6). Every edit appends a new version; earlier versions are never overwritten.

## 5. Out of scope for v1

Multi-device sync (every user has device ID 1), group chat, sealed sender or metadata hiding, forward secrecy for exported files (an export is protected only by its passphrase), traffic analysis resistance, denial-of-service protection beyond basic rate limits, and a formal security audit.

## 6. Residual risks to state in the viva

1. Metadata is visible to the server.
2. First contact is trust on first use; protection depends on users comparing safety numbers.
3. A compromised browser or stolen device exposes everything on it.
4. The Signal library is a community port.
5. Retract-after-read keeps ciphertext on the server by design.
