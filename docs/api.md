# Nullspace REST API Specification

This document specifies the REST API endpoints provided by the Nullspace backend server.

---

## Authentication

### Register Account

Creates a new user account with secure bcrypt password hashing and username uniqueness enforcement.

- **Method**: `POST`
- **Path**: `/auth/register`
- **Content-Type**: `application/json`

#### Request Body Schema

| Field | Type | Required | Constraints | Description |
|---|---|---|---|---|
| `username` | string | Yes | 3 to 32 characters; regex `^[A-Za-z0-9_]+$` | Account username. Automatically converted to lowercase. |
| `password` | string | Yes | 10+ characters; max 72 UTF-8 bytes; >=1 uppercase `A-Z`; >=1 lowercase `a-z`; >=1 special character from the 32-character set `!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~`; must not equal `username` (case-insensitive) | User password. Enforces complexity rules and bcrypt 72-byte limit. |
| `display_name` | string | No | 1 to 64 characters (after whitespace stripping) | Public display name. Defaults to `username` if omitted or `null`. |

#### Request Examples

##### Minimal Request
```json
{
  "username": "alice",
  "password": "correct_horse_battery_staple"
}
```

##### Full Request with Custom Display Name
```json
{
  "username": "bob_99",
  "password": "my_super_secret_password_123",
  "display_name": "Bob Builder"
}
```

---

#### Responses

##### 201 Created
Returned when registration succeeds.

**Response Body**:
```json
{
  "user_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "username": "alice",
  "display_name": "alice",
  "created_at": "2026-11-09T12:00:00Z"
}
```

> [!NOTE]
> The response body never includes the user's password, password hash, or intermediate security tokens.

##### 409 Conflict
Returned when the requested username is already registered (case-insensitive match), or when a concurrent registration race condition occurs on commit.

**Response Body**:
```json
{
  "detail": "username_taken"
}
```

##### 413 Payload Too Large
Returned when the request body exceeds the `/auth/*` size limit (default 16 KiB).

**Response Body**:
```json
{
  "detail": "payload_too_large"
}
```

##### 429 Too Many Requests
Returned when the per-IP registration rate limit is exceeded (default 20 per 3600 s). Includes `Retry-After: <seconds>`.

**Response Body**:
```json
{
  "detail": "rate_limited"
}
```

##### 422 Unprocessable Entity
Returned when request parameters fail schema validation or password policy rules.

Password policy requirements:
- At least 10 characters.
- At most 72 UTF-8 bytes.
- At least one uppercase ASCII letter (`A-Z`).
- At least one lowercase ASCII letter (`a-z`).
- At least one special character from the 32-character set: ``!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~`` (spaces, digits, letters, emojis, and accented letters do not count).
- Must not equal `username` (case-insensitive).

Common reasons:
- `username` is shorter than 3 characters, longer than 32 characters, or contains non-alphanumeric/underscore characters (such as spaces or punctuation).
- `password` is shorter than 10 characters (`"String should have at least 10 characters"`) or exceeds 72 UTF-8 bytes (`"Value error, Password must not exceed 72 UTF-8 bytes"`).
- `password` lacks an uppercase letter (`"Value error, Password must contain an uppercase letter"`), lacks a lowercase letter (`"Value error, Password must contain a lowercase letter"`), or lacks a special character (`"Value error, Password must contain a special character"`).
- `password` matches `username` case-insensitively (`"Value error, Password cannot be equal to username"`).
- `display_name` (if provided) is empty after whitespace stripping or exceeds 64 characters.

> [!NOTE]
> Validation errors for `password` never echo the submitted password back in the `input` field of the `422` response body.

**Example Response Body**:
```json
{
  "detail": [
    {
      "type": "value_error",
      "loc": ["body"],
      "msg": "Value error, Password must contain an uppercase letter; Password must contain a special character",
      "input": {
        "username": "alice"
      },
      "ctx": {"error": {}}
    }
  ]
}
```

---

### User Login

Authenticates user credentials and issues short-lived access JWT and rotating single-use refresh JWT.

- **Method**: `POST`
- **Path**: `/auth/login`
- **Content-Type**: `application/json`

#### Request Body Schema

| Field | Type | Required | Constraints | Description |
|---|---|---|---|---|
| `username` | string | Yes | Non-empty string | Account username (converted to lowercase). |
| `password` | string | Yes | Non-empty string | Account password. |

#### Request Example
```json
{
  "username": "alice",
  "password": "correct_horse_battery_staple"
}
```

#### Responses

##### 200 OK
Returned on successful authentication.

**Response Body**:
```json
{
  "access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "refresh_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "token_type": "bearer",
  "expires_in": 900
}
```

##### 401 Unauthorized
Returned when username does not exist or password does not match.

> [!NOTE]
> Non-existent usernames and incorrect passwords both execute password verification against a dummy hash and return byte-identical responses to mitigate user enumeration timing attacks.

**Response Body**:
```json
{
  "detail": "invalid_credentials"
}
```

##### 413 Payload Too Large
Returned when the request body exceeds the `/auth/*` size limit (default 16 KiB).

##### 429 Too Many Requests
Returned when the per-IP login limit (default 10 per 60 s) or per-username failed-login lockout (default 10 failures per 900 s) is exceeded. Includes `Retry-After: <seconds>`.

**Response Body**:
```json
{
  "detail": "rate_limited"
}
```

---

### Rotate Refresh Token

Rotates a single-use refresh token and issues a new access/refresh token pair (sliding 30-day refresh lifetime).

If a recently rotated refresh token is presented again within the configured grace window (`REFRESH_REUSE_GRACE_SECONDS`, default 30 seconds), the server follows the `replaced_by_jti` chain (up to 5 hops) to the live head token, rotates from that live head, and returns `200 OK`. Tokens revoked via `/auth/logout` or reuse detection are never eligible for grace.

- **Method**: `POST`
- **Path**: `/auth/refresh`
- **Content-Type**: `application/json`

#### Request Body Schema

| Field | Type | Required | Constraints | Description |
|---|---|---|---|---|
| `refresh_token` | string | Yes | Valid HS256 refresh JWT | Current active refresh token (or one rotated within the grace window). |

#### Request Example
```json
{
  "refresh_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

#### Responses

##### 200 OK
Returned when refresh token rotation succeeds (including via the retry grace window).

**Response Body**:
```json
{
  "access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "refresh_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "token_type": "bearer",
  "expires_in": 900
}
```

##### 401 Unauthorized
Returned under the following conditions:
- **`invalid_token`**: Token is malformed, has invalid signature, missing claims, algorithm other than `HS256`, or is not type `refresh`.
- **`token_expired`**: The refresh token has passed its expiration time.
- **`refresh_reuse_detected`**: An already-revoked refresh token was presented outside the grace window (or was ineligible, e.g. revoked by logout or chain exceeded 5 hops). The server treats this as theft, immediately revokes **all** refresh tokens belonging to the user, and returns this error.

**Example Response Body**:
```json
{
  "detail": "refresh_reuse_detected"
}
```

##### 503 Service Unavailable
Returned when concurrent grace-window retries race for the live head token and lose all 3 atomic update attempts. No tokens are revoked; the client may retry after the suggested delay.

- **Headers**: `Retry-After: 1`

**Response Body**:
```json
{
  "detail": "refresh_busy"
}
```

##### 413 Payload Too Large / 429 Too Many Requests
- `413 {"detail": "payload_too_large"}` if the request exceeds 16 KiB.
- `429 {"detail": "rate_limited"}` with `Retry-After: <seconds>` if the per-IP refresh rate limit (default 60 per 60 s) is exceeded.

---

### Logout

Revokes the presented refresh token.

- **Method**: `POST`
- **Path**: `/auth/logout`
- **Content-Type**: `application/json`

#### Request Body Schema

| Field | Type | Required | Constraints | Description |
|---|---|---|---|---|
| `refresh_token` | string | Yes | Non-empty string | The refresh token to revoke. |

#### Request Example
```json
{
  "refresh_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

#### Responses

##### 204 No Content
Returned on successful logout. Idempotent: returns 204 even if the token is already revoked, expired, unknown, or malformed.

---

### Get Current User Profile

Retrieves the public profile of the currently authenticated user.

- **Method**: `GET`
- **Path**: `/auth/me`
- **Headers**:
  - `Authorization: Bearer <access_token>` (Required)

#### Responses

##### 200 OK
Returned when the access token is valid and the user account exists.

**Response Body**:
```json
{
  "user_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "username": "alice",
  "display_name": "Alice",
  "created_at": "2026-11-09T12:00:00Z"
}
```

##### 401 Unauthorized
Returned when authentication fails. Always includes response header `WWW-Authenticate: Bearer`.

Error details:
- **`not_authenticated`**: The `Authorization` header is missing, malformed, does not use the `Bearer` scheme, or has an empty token value.
- **`token_expired`**: The presented access token has passed its expiration timestamp (`exp`).
- **`invalid_token`**: The token is invalid, has an invalid signature, is missing required claims, has an algorithm other than `HS256`, is a refresh token instead of an access token, or the user referenced in `sub` no longer exists.

**Example Response Body**:
```json
{
  "detail": "not_authenticated"
}
```

---

## Users

### Search Users

Searches registered users by username prefix (case-insensitive). The authenticated caller is automatically excluded from results.

- **Method**: `GET`
- **Path**: `/users/search`
- **Headers**:
  - `Authorization: Bearer <access_token>` (Required)

#### Query Parameters

| Parameter | Type | Required | Default | Constraints | Description |
|---|---|---|---|---|---|
| `q` | string | Yes | None | 2 to 32 characters | Username prefix search query. `%` and `_` are treated as literal characters. |

#### Responses

##### 200 OK
Returned when the query is valid and search executes.

**Response Body**: Array of `UserPublic` objects (maximum 20 items, sorted by `username` ascending).

```json
[
  {
    "user_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    "username": "alex_ander",
    "display_name": "Alex",
    "created_at": "2026-11-09T12:00:00Z"
  },
  {
    "user_id": "3f8b1c4e-5a2d-4e9f-8c3b-1a2b3c4d5e6f",
    "username": "alice_wonder",
    "display_name": "Alice Wonder",
    "created_at": "2026-11-09T12:05:00Z"
  }
]
```

##### 401 Unauthorized
Returned when authentication fails. Detail: `not_authenticated`, `token_expired`, or `invalid_token`.

##### 422 Unprocessable Entity
Returned when `q` is shorter than 2 characters, longer than 32 characters, or omitted.

##### 429 Too Many Requests
Returned when the per-user search rate limit (default 60 per 60 s) is exceeded. Includes `Retry-After: <seconds>` and body `{"detail": "rate_limited"}`.

---

## Conversations

### Create or Retrieve Conversation

Creates a new two-party conversation between the authenticated user and a specified peer, or retrieves the existing conversation if one already exists.

- **Method**: `POST`
- **Path**: `/conversations`
- **Headers**:
  - `Authorization: Bearer <access_token>` (Required)
- **Content-Type**: `application/json`

#### Request Body Schema

| Field | Type | Required | Description |
|---|---|---|---|
| `peer_id` | UUID | Yes | The target user ID to start or resume a conversation with. |

#### Request Example
```json
{
  "peer_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
}
```

#### Responses

##### 201 Created
Returned when a new conversation channel is created.

##### 200 OK
Returned when a conversation channel between the two users already exists.

**Response Body**:
```json
{
  "id": "e3b0c442-98fc-1c14-9afbf4c8996fb924",
  "user_a_id": "11111111-1111-1111-1111-111111111111",
  "user_b_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "peer": {
    "user_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    "username": "bob",
    "display_name": "Bob Builder",
    "created_at": "2026-11-09T12:00:00Z"
  },
  "verified_by_me": false,
  "verified_by_peer": false,
  "created_at": "2026-11-19T10:00:00Z",
  "last_message_at": null,
  "unread_count": 0
}
```

> [!NOTE]
> User IDs are always canonically sorted so that `user_a_id < user_b_id`. Concurrent creation race conditions are caught and handled atomically.

##### 400 Bad Request
Returned when `peer_id` equals the authenticated user's ID.

**Response Body**:
```json
{
  "detail": "cannot_chat_with_self"
}
```

##### 401 Unauthorized
Returned when authentication fails. Detail: `not_authenticated`, `token_expired`, or `invalid_token`.

##### 404 Not Found
Returned when `peer_id` does not match any registered user.

**Response Body**:
```json
{
  "detail": "user_not_found"
}
```

##### 422 Unprocessable Entity
Returned when request parameters fail schema validation (e.g. malformed UUID).

---

### List Conversations

Lists all conversations involving the authenticated user, ordered by newest activity first.

- **Method**: `GET`
- **Path**: `/conversations`
- **Headers**:
  - `Authorization: Bearer <access_token>` (Required)

#### Responses

##### 200 OK
Returned on successful query.

**Response Body**: Array of `ConversationResponse` objects.

```json
[
  {
    "id": "e3b0c442-98fc-1c14-9afbf4c8996fb924",
    "user_a_id": "11111111-1111-1111-1111-111111111111",
    "user_b_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    "peer": {
      "user_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
      "username": "bob",
      "display_name": "Bob Builder",
      "created_at": "2026-11-09T12:00:00Z"
    },
    "verified_by_me": true,
    "verified_by_peer": false,
    "created_at": "2026-11-19T10:00:00Z",
    "last_message_at": "2026-11-19T10:30:00Z",
    "unread_count": 2
  }
]
```

##### 401 Unauthorized
Returned when authentication fails. Detail: `not_authenticated`, `token_expired`, or `invalid_token`.

---

### Get Message History

Retrieves keyset-paginated message history for a conversation, ordered newest first by `(created_at, id)` descending. Each message contains nested versions ordered by `version_no` ascending.

- **Method**: `GET`
- **Path**: `/conversations/{id}/messages`
- **Headers**:
  - `Authorization: Bearer <access_token>` (Required)

#### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | UUID | Yes | Unique conversation ID. |

#### Query Parameters

| Parameter | Type | Required | Default | Constraints | Description |
|---|---|---|---|---|---|
| `before` | string (UUID) | No | None | Valid message UUID | Keyset pagination cursor. The cursor is exclusive; only messages older than the message identified by this cursor in `(created_at DESC, id DESC)` order are returned. Malformed UUIDs, unknown message IDs, or cursor messages belonging to another conversation are rejected with HTTP 422. |
| `limit` | integer | No | 50 | 1 to 100 | Maximum number of messages to return per page. Defaults to 50. Allowed range is 1 to 100. |

#### Responses

##### 200 OK
Returned on successful query.

**Response Body**: Array of `MessageResponse` objects with nested `MessageVersionResponse` items.

```json
[
  {
    "id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    "conversation_id": "e3b0c442-98fc-1c14-9afbf4c8996fb924",
    "sender_id": "11111111-1111-1111-1111-111111111111",
    "client_msg_id": "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
    "current_version": 2,
    "status": "SENT",
    "created_at": "2026-11-19T10:05:00Z",
    "delivered_at": null,
    "read_at": null,
    "versions": [
      {
        "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "message_id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
        "version_no": 1,
        "ctype": 3,
        "ciphertext": "c2VjcmV0X3ByZWtleV9jaXBoZXJ0ZXh0",
        "action": "CREATE",
        "actor_id": "11111111-1111-1111-1111-111111111111",
        "created_at": "2026-11-19T10:05:00Z",
        "erased_at": null
      },
      {
        "id": "b2c3d4e5-f6a7-8901-bcde-f12345678901",
        "message_id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
        "version_no": 2,
        "ctype": 1,
        "ciphertext": "c2VjcmV0X2VkaXRlZF9jaXBoZXJ0ZXh0",
        "action": "EDIT",
        "actor_id": "11111111-1111-1111-1111-111111111111",
        "created_at": "2026-11-19T10:10:00Z",
        "erased_at": null
      }
    ]
  }
]
```

> [!NOTE]
> - `ciphertext` is Base64 encoded in responses.
> - For tombstoned / erased versions (`action: DELETE`), `ciphertext` is returned as empty string `""` and `erased_at` contains the timestamp of deletion.
> - Versions for all messages in the page are fetched in a single batched query to prevent N+1 queries.

##### 401 Unauthorized
Returned when authentication fails. Detail: `not_authenticated`, `token_expired`, or `invalid_token`.

##### 404 Not Found
Returned when the conversation does not exist or the authenticated user is not a participant in the conversation.

> [!IMPORTANT]
> To prevent conversation enumeration, requesting a conversation where the user is not a participant returns HTTP 404 `conversation_not_found`, never 403.

**Response Body**:
```json
{
  "detail": "conversation_not_found"
}
```

##### 422 Unprocessable Entity
Returned when request parameters fail validation:
- `before` is malformed (not a valid UUID), syntactically valid but unknown in the database, or refers to a message from another conversation (`invalid_cursor`).
- `limit` is outside the allowed range of 1 to 100 or is not a valid integer.
- Path parameters fail schema validation.

**Example Response Body**:
```json
{
  "detail": "invalid_cursor"
}
```

---

### Mark Conversation Verified

Records that the authenticated caller has marked a conversation as verified (`verified_a` when the caller is `user_a_id`, or `verified_b` when the caller is `user_b_id`).

- **Method**: `POST`
- **Path**: `/conversations/{id}/verify`
- **Headers**:
  - `Authorization: Bearer <access_token>` (Required)
- **Request Body**: None. Any request body payload is ignored; the server derives caller identity strictly from the verified JWT and only updates the caller's own verification flag.

#### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | UUID | Yes | Unique conversation ID. |

#### Behavior & Invariants
- **Caller-Only Flag Update**: Atomically updates only the authenticated caller's column (`verified_a = true` if `caller == user_a_id`, or `verified_b = true` if `caller == user_b_id`). The peer's verification flag is never modified by this endpoint.
- **Idempotency**: Calling the endpoint repeatedly for an already-verified conversation succeeds with HTTP `200 OK`, keeps the caller's flag `true`, and creates no duplicate records.

> [!WARNING]
> **Informational Metadata Only — Not a Security Guarantee**: This server-stored verification flag is **informational metadata only**. A dishonest or compromised server can fake or alter it; actual identity trust remains on each device through out-of-band cryptographic safety-number verification. The UI must **never** rely on the server flag for security decisions. Clearing verification flags on identity key changes is out of scope for this endpoint.

#### Responses

##### 200 OK
Returned when the caller's verification flag is set (or was already set). Returns the updated `ConversationResponse` object reflecting persisted state from the caller's perspective (`verified_by_me` and `verified_by_peer`).

**Response Body**:
```json
{
  "id": "e3b0c442-98fc-4c14-9afb-f4c8996fb924",
  "user_a_id": "11111111-1111-1111-1111-111111111111",
  "user_b_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "peer": {
    "user_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    "username": "bob",
    "display_name": "Bob Builder",
    "created_at": "2026-11-09T12:00:00Z"
  },
  "verified_by_me": true,
  "verified_by_peer": false,
  "created_at": "2026-11-19T10:00:00Z",
  "last_message_at": "2026-11-19T10:30:00Z",
  "unread_count": 2
}
```

##### 401 Unauthorized
Returned when authentication fails. Detail: `not_authenticated`, `token_expired`, or `invalid_token` (with `WWW-Authenticate: Bearer`).

##### 404 Not Found
Returned when the conversation does not exist or the authenticated user is not a participant in the conversation.

> [!IMPORTANT]
> To prevent conversation enumeration, an authenticated non-participant receives the exact same HTTP `404` `conversation_not_found` response as an unknown conversation UUID, never `403`.

**Response Body**:
```json
{
  "detail": "conversation_not_found"
}
```

##### 422 Unprocessable Entity
Returned when the `{id}` path parameter is not a valid UUID.

---

## Key Directory

### Upload Prekey Bundle

Uploads or replenishes the public Signal Protocol prekey bundle for the authenticated user, establishing identity keys, medium-term signed prekeys, and one-time prekeys (OTPKs).

- **Method**: `PUT`
- **Path**: `/keys/bundle`
- **Content-Type**: `application/json`
- **Authentication**: Required (`Bearer <access_token>`)

#### Request Body Schema

| Field | Type | Required | Constraints | Description |
|---|---|---|---|---|
| `userId` | string | Yes | Must match authenticated caller's UUID | User identifier owning the prekey bundle. |
| `registrationId` | integer | Yes | 1 to 16380 (strict integer) | Signal Protocol local registration ID. |
| `identityKey` | string | Yes | Base64-encoded, exactly 33 bytes (Curve25519) | Long-term identity public key with `0x05` prefix. |
| `signedPreKey` | object | Yes | Strict object: `keyId`, `publicKey`, `signature` | Medium-term signed prekey and signature. |
| `signedPreKey.keyId` | integer | Yes | >= 1 (strict integer) | Unique identifier for the signed prekey. |
| `signedPreKey.publicKey` | string | Yes | Base64-encoded, exactly 33 bytes (Curve25519) | Signed prekey public key bytes. |
| `signedPreKey.signature` | string | Yes | Base64-encoded, exactly 64 bytes (Ed25519/XEdDSA) | Signature over the signed prekey public key. |
| `oneTimePreKeys` | array | Yes | Maximum 200 items; unique `keyId`s | Array of one-time prekey objects (`keyId`, `publicKey`). May be empty. |
| `oneTimePreKeys[].keyId`| integer | Yes | >= 1 (strict integer) | Unique identifier for the one-time prekey. |
| `oneTimePreKeys[].publicKey` | string | Yes | Base64-encoded, exactly 33 bytes (Curve25519) | One-time prekey public key bytes. |
| `createdAt` | string | Yes | ISO 8601 UTC timestamp format | Timestamp when the bundle was generated. |

> [!NOTE]
> The server does not verify the XEdDSA signature over the signed prekey because that requires libsignal/curve25519 cryptographic primitives. Cryptographic signature verification is strictly performed client-side by peers before establishing an X3DH session.

#### Behavior & Invariants
- **Re-registration**: If `identityKey` differs from the user's currently stored identity key, it is treated as a re-registration: the server deletes all unconsumed one-time prekeys for the user and reports `identity_changed: true`. If unchanged, reports `identity_changed: false`.
- **Prekey ID Conflict**: If an uploaded prekey ID (signed or one-time) already exists in the database with a different public key, the server rejects the request with HTTP 409 `prekey_id_conflict`. The transaction is rolled back and nothing is stored.
- **Idempotency**: An identical re-upload (same key ID and identical public key bytes) is ignored rather than creating duplicate records or throwing an error.

#### Responses

##### 200 OK
Returned when the bundle is successfully stored or updated.

**Response Body**:
```json
{
  "identity_changed": false
}
```

##### 401 Unauthorized
Returned when authentication credentials are missing, invalid, or expired (`not_authenticated`, `invalid_token`, `token_expired`).

##### 403 Forbidden
Returned when the `userId` in the request body does not match the authenticated caller's user ID.

**Response Body**:
```json
{
  "detail": "user_mismatch"
}
```

##### 409 Conflict
Returned when a prekey ID already exists in the database with a different public key.

**Response Body**:
```json
{
  "detail": "prekey_id_conflict"
}
```

##### 422 Unprocessable Entity
Returned when payload fails validation:
- Key bytes length mismatch (identity, signed prekey, or OTPK not 33 bytes; signature not 64 bytes).
- Malformed base64 encoding.
- Duplicate `keyId` values within `oneTimePreKeys`.
- More than 200 one-time prekeys.
- `registrationId` outside `1..16380`.
- Unknown extra properties.

---

### Retrieve Peer Prekey Bundle

Retrieves the public prekey bundle of a peer user to initiate an end-to-end encrypted session via X3DH.

- **Method**: `GET`
- **Path**: `/keys/bundle/{user_id}`
- **Authentication**: Required (`Bearer <access_token>`)

#### Behavior & Invariants
- **Newest Signed Prekey**: Always returns the user's most recently uploaded signed prekey.
- **Atomic OTPK Consumption**: Atomically burns at most ONE unconsumed one-time prekey using optimistic concurrency control (up to 5 retries). Once consumed, an OTPK is never returned again.
- **Exhausted Prekeys**: If all one-time prekeys for the peer have been consumed, returns `oneTimePreKeys: []` (empty array) so the caller can still fall back to establishing a session without an OTPK.
- **Schema Compliance**: The response strictly adheres to `docs/schemas/prekey-bundle.schema.json`.

#### Responses

##### 200 OK
Returned when the peer's public bundle is successfully retrieved.

**Response Body**:
```json
{
  "userId": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "registrationId": 1234,
  "identityKey": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF",
  "signedPreKey": {
    "keyId": 1,
    "publicKey": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF",
    "signature": "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw=="
  },
  "oneTimePreKeys": [
    {
      "keyId": 10,
      "publicKey": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF"
    }
  ],
  "createdAt": "2026-11-19T12:00:00Z"
}
```

##### 401 Unauthorized
Returned when authentication credentials are missing or invalid.

##### 404 Not Found
Returned when the requested user does not exist or has not uploaded a prekey bundle.

**Response Body**:
```json
{
  "detail": "bundle_not_found"
}
```

##### 422 Unprocessable Entity
Returned when `user_id` is not a valid UUID format.

##### 429 Too Many Requests
Returned when the per-requester+target limit (default 10 per 3600 s) or per-requester limit (default 60 per 3600 s) is exceeded. Includes `Retry-After: <seconds>` and body `{"detail": "rate_limited"}`.

---

### Get Key Inventory Count

Returns the authenticated caller's inventory of available one-time prekeys and active signed prekey ID. Used by clients to monitor prekey depletion and determine when replenishment is needed.

- **Method**: `GET`
- **Path**: `/keys/count`
- **Authentication**: Required (`Bearer <access_token>`)

#### Responses

##### 200 OK
Returned with the caller's key inventory metrics.

**Response Body**:
```json
{
  "one_time_prekeys": 42,
  "signed_prekey_id": 3
}
```

> [!NOTE]
> `signed_prekey_id` returns `null` if the user has not uploaded any signed prekeys. No private keys or raw key bytes are ever returned in count responses.

##### 401 Unauthorized
Returned when authentication credentials are missing or invalid.

---

## Privacy & Server Audit

### Inspect Server-Held Data & Metadata

Returns a read-only summary of everything the server currently stores for the authenticated caller, without exposing password hashes, tokens, `jti` values, private keys, or message plaintext.

- **Method**: `GET`
- **Path**: `/me/audit`
- **Authentication**: Required (`Bearer <access_token>`)
- **Rate Limit**: Per-user sliding window (`RATE_LIMIT_AUDIT_COUNT`, default 20 per `RATE_LIMIT_AUDIT_WINDOW`, default 60 s)

> [!NOTE]
> **Server-Visible Metadata**: While message plaintext, private Signal keys, file encryption keys, and plaintext passwords do not exist on the server, Nullspace v1 does **not** hide metadata. The server still sees and records who talks to whom (`peer_id`, `peer_username`), conversation and message timestamps (`created_at`, `last_message_at`), message sizes (`ciphertext_bytes`, `total_bytes`), delivery and read state (`status`, `delivered_at`, `read_at`), uploaded media counts and sizes, and active session / prekey counts.

#### Responses

##### 200 OK
Returned with the caller's server-held account, key, conversation, message metadata, ciphertext sample, media, and session summary.

**Response Body**:
```json
{
  "user": {
    "user_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    "username": "alice",
    "display_name": "Alice",
    "created_at": "2026-12-01T10:00:00Z"
  },
  "identity": {
    "identity_key": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF",
    "registration_id": 1234
  },
  "prekeys": {
    "unused_one_time_count": 99,
    "signed_prekey_id": 1,
    "signed_prekey_created_at": "2026-12-01T10:00:05Z"
  },
  "conversations": [
    {
      "id": "11111111-2222-3333-4444-555555555555",
      "peer_id": "22222222-3333-4444-5555-666666666666",
      "peer_username": "bob",
      "created_at": "2026-12-01T10:01:00Z",
      "message_count": 2,
      "last_message_at": "2026-12-01T10:05:00Z"
    }
  ],
  "messages": [
    {
      "id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "conversation_id": "11111111-2222-3333-4444-555555555555",
      "created_at": "2026-12-01T10:05:00Z",
      "status": "DELIVERED",
      "delivered_at": "2026-12-01T10:05:01Z",
      "read_at": null,
      "version_count": 2,
      "ciphertext_bytes": 128,
      "sender_is_me": true
    }
  ],
  "ciphertext_sample": {
    "message_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    "version_no": 2,
    "ctype": 1,
    "hex": "330a2105a1b2c3d4...",
    "total_bytes": 128
  },
  "media": {
    "media_count": 1,
    "total_encrypted_bytes": 4096
  },
  "sessions": {
    "active_sign_ins": 1
  },
  "fields_that_do_not_exist": [
    "plaintext",
    "private_keys",
    "file_keys",
    "plaintext_passwords"
  ],
  "generated_at": "2026-12-01T10:06:00Z"
}
```

##### 401 Unauthorized
Returned when authentication credentials are missing (`not_authenticated`), invalid (`invalid_token`), or expired (`token_expired`).

##### 429 Too Many Requests
Returned when the per-user audit rate limit is exceeded (default 20 per 60 s). Includes `Retry-After: <seconds>` and body `{"detail": "rate_limited"}`.

---

## Encrypted Media Relay

### Upload Encrypted Media

Uploads an opaque client-encrypted media blob (e.g., an AES-256-GCM encrypted image) scoped to a conversation the caller participates in. The server never inspects magic bytes, decrypts contents, or trusts client-supplied filenames or MIME types.

- **Method**: `POST`
- **Path**: `/media`
- **Authentication**: Required (`Bearer <access_token>`)
- **Content-Type**: `multipart/form-data`
- **Rate Limit**: Per-user sliding window (`RATE_LIMIT_MEDIA_UPLOAD_COUNT=20` per `RATE_LIMIT_MEDIA_UPLOAD_WINDOW=60` s; proposed project defaults). Authentication and rate limiting execute before multipart parsing.

#### Multipart Form Fields (Exact)

| Field | Type | Required | Constraints | Description |
|---|---|---|---|---|
| `conversation_id` | string (canonical UUID) | Yes | Exact 36-char lowercase/standard UUID | Conversation the caller belongs to. |
| `file` | binary file (`UploadFile`) | Yes | `1 <= size <= 5242896` bytes (`MAX_MEDIA_BYTES`) | Opaque encrypted bytes (5 MiB max plaintext + 16-byte AES-GCM authentication tag). |

> [!NOTE]
> **Two Distinct Size Limits (`payload_too_large` vs `media_too_large`)**:
> - `BodyLimitMiddleware` enforces `MAX_BODY_MEDIA_BYTES=6291456` (6 MiB) on the entire HTTP/multipart request body (headers + boundary + fields) and rejects larger payloads with `413 {"detail": "payload_too_large"}` before route authentication/throttling. `MAX_BODY_MEDIA_BYTES` must strictly exceed `MAX_MEDIA_BYTES` to accommodate multipart overhead.
> - `POST /media` independently enforces `MAX_MEDIA_BYTES` (default and immutable upper bound `5242896` bytes = 5 MiB + 16-byte AES-GCM tag matching `ck_media_size_range`) on the uploaded `file` payload itself and rejects larger files with `413 {"detail": "media_too_large"}`. Lower operational values of `MAX_MEDIA_BYTES` (`>= 1`) are permitted; values above `5242896` are rejected at configuration startup.

#### Server Storage Behavior

- Generates `media_id` with `uuid.uuid4()` and stores the blob strictly as `<media_id>.bin` inside `MEDIA_DIR` using exclusive file creation (`O_CREAT | O_EXCL`, never overwriting pre-existing blobs).
- Fixes `mime_type = "application/octet-stream"`, computes raw 32-byte `sha256` incrementally, records exact `size_bytes`, and sets timezone-aware UTC `created_at` and `expires_at = created_at + MEDIA_TTL_HOURS` (proposed default `168` hours / 7 days).
- Original image MIME type, AES-GCM key, and IV remain exclusively inside the end-to-end encrypted Signal message payload.

#### Responses

##### 201 Created
Returned when the encrypted blob is persisted and its metadata row is committed.

**Response Body**:
```json
{
  "media_id": "3f8b1c4e-5a2d-4e9f-8c3b-1a2b3c4d5e6f"
}
```

##### 400 Bad Request
Returned when `Content-Type` is not `multipart/form-data` or the multipart stream is malformed / exceeds multipart parser bounds (`{"detail": "invalid_multipart"}`).

##### 401 Unauthorized
Returned when authentication fails (`not_authenticated`, `invalid_token`, or `token_expired`, with `WWW-Authenticate: Bearer`).

##### 403 Forbidden
Returned when the authenticated caller is not a participant in `conversation_id` (`{"detail": "not_participant"}`).

##### 404 Not Found
Returned when `conversation_id` does not match an existing conversation (`{"detail": "conversation_not_found"}`).

##### 413 Payload Too Large
- `{"detail": "media_too_large"}` when the encrypted `file` exceeds `5242896` bytes.
- `{"detail": "payload_too_large"}` when the raw HTTP multipart request exceeds `6291456` bytes (`BodyLimitMiddleware`).

##### 422 Unprocessable Entity
- `{"detail": "invalid_multipart_fields"}` for missing, duplicate, extra, or wrongly typed multipart fields.
- `{"detail": "invalid_conversation_id"}` when `conversation_id` is not a valid canonical UUID.
- `{"detail": "empty_media"}` when `file` is 0 bytes.

##### 429 Too Many Requests
Returned when the per-user `media_upload` rate limit is exceeded (`{"detail": "rate_limited"}` with `Retry-After: <seconds>`). Authenticated oversized and invalid upload attempts reaching the route count against this quota.

##### 500 Internal Server Error
Returned with sanitized body `{"detail": "media_storage_error"}` on filesystem or database errors without exposing filesystem paths or raw error details.

---

### Download Encrypted Media

Streams the exact stored encrypted bytes for a media attachment to an authorized participant of the associated conversation.

- **Method**: `GET`
- **Path**: `/media/{id}`
- **Authentication**: Required (`Bearer <access_token>`)

#### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | UUID | Yes | Canonical media UUID returned by `POST /media`. |

#### Response Headers

- `Content-Type: application/octet-stream`
- `Cache-Control: no-store` (also enforced across all `/media` and `/media/*` responses via `SecurityHeadersMiddleware`)
- `Content-Disposition: attachment`
- `Content-Length: <actual_bytes>`

#### Responses

##### 200 OK
Streams the opaque encrypted bytes unchanged.

##### 401 Unauthorized
Returned when authentication fails (`not_authenticated`, `invalid_token`, or `token_expired`).

##### 403 Forbidden
Returned when the authenticated caller is not a participant in the media item's conversation (`{"detail": "not_participant"}`).

##### 404 Not Found
Returned when `{id}` is unknown, the media item has expired (`expires_at <= now`, refused immediately even before hourly cleanup runs), or the backing blob is missing/unsafe (`{"detail": "media_not_found"}`).

##### 422 Unprocessable Entity
Returned when `{id}` is not a valid UUID.

#### Security & Operational Limitations

1. **No Proof of Encryption**: The server cannot cryptographically verify that arbitrary uploaded bytes are encrypted; a malicious client could upload plaintext bytes.
2. **Metadata & Integrity Scope**: The server still observes metadata (`size_bytes`, `uploader_id`, `conversation_id`, `created_at`, `expires_at`), and `sha256` alone does not establish authenticity (authenticity relies on the AES-GCM tag verified client-side using the key/IV inside the Signal message).
3. **Expiry & Live Downloads**: Hourly background cleanup (`MEDIA_CLEANUP_INTERVAL_SECONDS=3600`) purges expired server blobs and database rows. Expiry removes the live server copy, not copies already retained by clients or backups, and an already-authorized download whose descriptor was opened before expiry/unlink may finish streaming.
4. **Non-Atomic DB + Filesystem**: Database commits and filesystem writes are not jointly atomic. Confirmed rollbacks unlink newly created files, while uncertain commit outcomes, process crashes, or power loss preserve the blob as a recoverable orphan rather than risking deletion of a committed row's file.
5. **Process-Local Rate Limiting & Middleware Buffering**: The `media_upload` rate limiter is process-local in memory (not a distributed quota or total disk storage cap). `BodyLimitMiddleware` buffers up to `6 MiB` before route authentication and throttling run. Multi-worker deployments sharing PostgreSQL use `FOR UPDATE SKIP LOCKED` during cleanup and must share the same `MEDIA_DIR` storage volume.

---

## Security and Privacy Rules

1. **Password Hashing**: Passwords are hashed using standard bcrypt (`$2b$`) with cost factor configured via `BCRYPT_ROUNDS` (defaults to 12).
2. **Byte Limit**: Inputs exceeding 72 UTF-8 bytes are rejected with validation errors rather than silently truncated.
3. **Audit & Logging**: Registration and login events log user IDs only (`user registered: user_id=<uuid>`, `user logged in: user_id=<uuid>`). Passwords, hashes, and tokens are never written to log outputs or error messages.
4. **JWT Security**: All tokens are signed with `HS256` using `settings.jwt_secret`. Algorithm `"none"` and non-whitelisted algorithms are strictly rejected.
5. **Single-Use Rotation**: Refresh tokens are single-use with database-backed atomic rotation. Presentation of an already-revoked token outside the short retry grace window (or one revoked by logout) triggers immediate cascade revocation of all active refresh tokens for that user.
6. **Timing Attack Mitigation**: Login requests for non-existent users compute a dummy bcrypt verification to maintain constant-time parity with invalid password attempts.
7. **Request Body Size Limits**: All HTTP endpoints enforce path-scoped body size caps (`/auth/*`: 16 KiB, `/keys/*`: 256 KiB, `/media` / `/media/*`: 6 MiB, default: 1 MiB) and return `413 {"detail": "payload_too_large"}`. In addition, `POST /media` enforces `MAX_MEDIA_BYTES` (`5242896` bytes = 5 MiB + 16-byte AES-GCM tag) on the encrypted `file` field and returns `413 {"detail": "media_too_large"}`.
8. **WebSocket Close Codes (`4401`) & Message Rate Limit**:
   - Handshake connections carrying an `Origin` header not in `CORS_ORIGINS` are refused with HTTP `403` before accept.
   - `4401` reasons: `auth_timeout`, `invalid_token`, `token_expired` (both at handshake and when an open socket's access token passes `exp + WS_TOKEN_GRACE_SECONDS`), and `session_revoked` (all open sockets for a user are closed when refresh token reuse is detected).
   - Exceeding the WebSocket `MESSAGE` rate limit (default 30 per 10 s per user) returns an `ERROR` frame with code `rate_limited` and matching `client_msg_id` without storing the message or closing the socket.
