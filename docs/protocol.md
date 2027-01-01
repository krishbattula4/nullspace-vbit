# Wire protocol

All WebSocket frames are JSON objects with a `v` (protocol version, currently 1) and a `type`.
Message bodies are **always ciphertext**: base64 of the libsignal output, with `ctype` 3 (`PreKeyWhisperMessage`) or 1 (`WhisperMessage`).
The server never receives, stores or forwards plaintext.

### Device ID Rule

In Nullspace v1, multi-device support is out of scope. Every user has exactly one device, and the Signal Protocol device ID is **always 1** across all addresses and session operations (`new SignalProtocolAddress(userId, 1)`).

### CipherEnvelope Shape (MESSAGE event)

Client-to-client payloads transmitted in the `MESSAGE` and `EDIT` frames correspond to the `CipherEnvelope` structure produced by `SessionManager`:

```typescript
type CipherEnvelope = {
  type: 1 | 3; // 3 = PreKeyWhisperMessage (session initiation via X3DH), 1 = WhisperMessage (active ratchet)
  body: string; // standard base64 encoding of the binary message bytes
};
```

- **`ctype`**: Mapped directly from `CipherEnvelope.type` (`3` for initial handshake message establishing the session, `1` for subsequent ratcheted messages).
- **`body`**: Mapped directly from `CipherEnvelope.body` (standard base64 string derived from raw binary cipher bytes).

### Protocol Rules & Validation

- **Protocol Version**: `PROTOCOL_VERSION = 1`. Every WebSocket data frame must carry integer `"v": 1`.
- **Version Policy**: An unknown `v` is rejected with an ERROR frame carrying code `unsupported_version` and the connection stays open; the sender must upgrade.
- **Control Frames Exception**: Control frames carry NO `v` property: `AUTH`, `AUTH_OK`, `PING`, `PONG`.
- **Field Rules**:
  - **UUID**: Canonical lowercase hyphenated UUID strings matching `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`. Uppercase and non-hyphenated strings are rejected.
  - **`ctype`**: Strictly integer `1` (`WhisperMessage`) or `3` (`PreKeyWhisperMessage`). Any other integer or type is rejected.
  - **`body`**: Standard-alphabet base64 with correct padding, non-empty, decoded size at most `MAX_BODY_BYTES = 65536` bytes (base64 text at most 87384 characters). Non-canonical padding is rejected.
  - **Timestamps**: ISO 8601 UTC strings ending in `Z` (e.g. `2026-11-18T12:00:00Z`).
  - **Strict Schemas**: Unknown extra fields are rejected on both client and server frames.
- **Client-Side Event**: `KEY_CHANGED` is a CLIENT-SIDE event only (raised when a contact's identity key differs). It never travels over the wire: the backend must reject it as `unknown_type`; the TypeScript side defines its type `{type:"KEY_CHANGED", user_id}` for the UI event bus only.

### Client -> Server Frames (all need v)

1. **`MESSAGE`**: Transmits an end-to-end encrypted message.
   - Fields: `conversation_id`, `client_msg_id`, `ctype`, `body`
   ```json
   {
     "v": 1,
     "type": "MESSAGE",
     "conversation_id": "11111111-1111-1111-1111-111111111111",
     "client_msg_id": "22222222-2222-2222-2222-222222222222",
     "ctype": 1,
     "body": "AQID"
   }
   ```

2. **`DELIVERED`**: Recipient confirms receipt of message ciphertext.
   - Fields: `message_id`
   - Semantics: Delivered means the ciphertext has been successfully stored on this device. It does not mean the message was successfully decrypted or read.
   ```json
   {
     "v": 1,
     "type": "DELIVERED",
     "message_id": "44444444-4444-4444-4444-444444444444"
   }
   ```

3. **`READ`**: Recipient client asserts the message has been read (honest-client assertion; the server cannot prove human attention).
   - Fields: `message_id`
   ```json
   {
     "v": 1,
     "type": "READ",
     "message_id": "44444444-4444-4444-4444-444444444444"
   }
   ```

4. **`EDIT`**: Sender publishes a newly encrypted revision of an existing message.
   - Fields: `message_id`, `ctype`, `body`
   ```json
   {
     "v": 1,
     "type": "EDIT",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "ctype": 1,
     "body": "BAUG"
   }
   ```

5. **`DELETE`**: Sender deletes message prior to read (ciphertext erased on server).
   - Fields: `message_id`
   ```json
   {
     "v": 1,
     "type": "DELETE",
     "message_id": "44444444-4444-4444-4444-444444444444"
   }
   ```

6. **`RETRACT`**: Sender retracts message after read (ciphertext preserved, bubble collapsed).
   - Fields: `message_id`
   ```json
   {
     "v": 1,
     "type": "RETRACT",
     "message_id": "44444444-4444-4444-4444-444444444444"
   }
   ```

7. **`TYPING`**: Ephemeral typing indicator for a conversation.
   - Fields: `conversation_id`
   ```json
   {
     "v": 1,
     "type": "TYPING",
     "conversation_id": "11111111-1111-1111-1111-111111111111"
   }
   ```

### Server -> Client Frames (all need v)

1. **`MESSAGE`**: Relayed ciphertext message with assigned ID and metadata.
   - Fields: `message_id`, `conversation_id`, `sender_id`, `version_no` (int >= 1), `ctype`, `body`, `created_at`
   ```json
   {
     "v": 1,
     "type": "MESSAGE",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "conversation_id": "11111111-1111-1111-1111-111111111111",
     "sender_id": "55555555-5555-5555-5555-555555555555",
     "version_no": 1,
     "ctype": 1,
     "body": "AQID",
     "created_at": "2026-11-18T12:00:00Z"
   }
   ```

2. **`ACK`**: Server acknowledgment confirming receipt and routing status of a sent message.
   - Fields: `client_msg_id`, `message_id`, `status` (`"SENT"` or `"QUEUED"`), `created_at`
   - `created_at` is the server's creation time of the message, the SAME instant the recipient sees in its `MESSAGE` frame. The sender replaces its local clock time with it, so both devices order the message identically even when their clocks differ. A retransmitted message (duplicate `client_msg_id`) is answered with the ORIGINAL `created_at`.
   ```json
   {
     "v": 1,
     "type": "ACK",
     "client_msg_id": "22222222-2222-2222-2222-222222222222",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "status": "SENT",
     "created_at": "2026-11-19T10:00:00.123456Z"
   }
   ```

3. **`DELIVERED`**: Delivery notification relayed to the sender.
   - Fields: `message_id`, `delivered_at`
   - Semantics: Delivered means the ciphertext has been successfully stored on this device. It does not mean the message was successfully decrypted or read.
   ```json
   {
     "v": 1,
     "type": "DELIVERED",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "delivered_at": "2026-11-18T12:00:05Z"
   }
   ```

4. **`READ`**: Read receipt relayed to the sender.
   - Fields: `message_id`, `read_at`
   ```json
   {
     "v": 1,
     "type": "READ",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "read_at": "2026-11-18T12:00:10Z"
   }
   ```

5. **`EDIT`**: Relayed edited version of a message.
   - Fields: `message_id`, `version_no` (int >= 2), `ctype`, `body`, `edited_at`
   ```json
   {
     "v": 1,
     "type": "EDIT",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "version_no": 2,
     "ctype": 1,
     "body": "BAUG",
     "edited_at": "2026-11-18T12:00:15Z"
   }
   ```

6. **`DELETE`**: Relayed message deletion broadcast, sent to BOTH users (including the sender, who applies it when this frame arrives).
   - Fields: `message_id`, `at` (server time of the deletion; both screens show "deleted at" with this one time)
   ```json
   {
     "v": 1,
     "type": "DELETE",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "at": "2026-11-19T10:00:00.123456Z"
   }
   ```

7. **`RETRACT`**: Relayed message retraction broadcast, sent to BOTH users.
   - Fields: `message_id`, `at` (server time of the retraction)
   ```json
   {
     "v": 1,
     "type": "RETRACT",
     "message_id": "44444444-4444-4444-4444-444444444444",
     "at": "2026-11-19T10:00:00.123456Z"
   }
   ```

8. **`TYPING`**: Relayed ephemeral typing event.
   - Fields: `conversation_id`, `user_id`
   ```json
   {
     "v": 1,
     "type": "TYPING",
     "conversation_id": "11111111-1111-1111-1111-111111111111",
     "user_id": "55555555-5555-5555-5555-555555555555"
   }
   ```

9. **`PRESENCE`**: Contact online / offline state change.
   - Fields: `user_id`, `online` (boolean)
   ```json
   {
     "v": 1,
     "type": "PRESENCE",
     "user_id": "55555555-5555-5555-5555-555555555555",
     "online": true
   }
   ```

10. **`ERROR`**: Server error frame for rejected messages or parser failures.
    - Fields: `code` (string), `detail` (string, optional), `client_msg_id` (UUID, optional), `message_id` (UUID, optional)
    - `client_msg_id` ties the error to a `MESSAGE` the client sent (the outgoing bubble becomes failed). `message_id` ties it to a `DELIVERED`, `EDIT`, `DELETE` or `RETRACT` of an existing message (for example `forbidden`, `message_not_found`, `already_read`, `not_read`): nothing changed locally, and the UI can show which message was refused and why. An error that names neither is a generic protocol error. The server SHOULD set `message_id` for every refused `DELIVERED`, `EDIT`, `DELETE` and `RETRACT` when the frame carries a valid canonical lowercase `message_id` UUID.
    ```json
    {
      "v": 1,
      "type": "ERROR",
      "code": "invalid_frame",
      "detail": "bad UUID",
      "client_msg_id": "22222222-2222-2222-2222-222222222222"
    }
    ```
    ```json
    {
      "v": 1,
      "type": "ERROR",
      "code": "forbidden",
      "detail": "only the sender may edit",
      "message_id": "44444444-4444-4444-4444-444444444444"
    }
    ```

### Control Frames (no v)

- **`AUTH`** (client -> server): Handshake authentication frame sent within 5 seconds of connection.
  ```json
  {
    "type": "AUTH",
    "token": "<access token>"
  }
  ```
- **`AUTH_OK`** (server -> client): Handshake acknowledgment confirming connection registration.
  ```json
  {
    "type": "AUTH_OK",
    "user_id": "55555555-5555-5555-5555-555555555555"
  }
  ```
- **`PING`**: Heartbeat probe frame.
  ```json
  {
    "type": "PING"
  }
  ```
- **`PONG`**: Heartbeat response frame.
  ```json
  {
    "type": "PONG"
  }
  ```

### Parser and Routing Error Codes

When a received WebSocket data frame violates protocol rules or routing constraints, the server generates an `ERROR` frame with one of the following canonical error codes:

| Error Code | Meaning |
|---|---|
| `invalid_json` | The payload text is not valid JSON. |
| `not_an_object` | The JSON payload is not a JSON object (e.g. array, primitive, null). |
| `missing_version` | The `"v"` field is missing from a data frame. |
| `unsupported_version` | The `"v"` field is not an integer, is a boolean, or is not equal to `1`. |
| `unknown_type` | The `"type"` field is unrecognized, server-only frame sent by client, or control/client-only frame sent as data frame. |
| `invalid_frame` | One or more fields failed validation (e.g. non-canonical UUID, invalid ctype, invalid base64, decoded payload > 65536 bytes, non-canonical padding, extra unknown fields). |
| `conversation_not_found` | The requested conversation does not exist or the authenticated sender is not a participant in the conversation. |
| `message_not_found` | The target message does not exist or the authenticated caller is not a participant in its conversation. |
| `forbidden` | The caller is not permitted to perform the message action (e.g. non-sender edit or delete, sender attempting to confirm `DELIVERED`/`READ` on their own message, or editing a deleted/retracted message, or deleting a retracted message). |
| `already_read` | The sender attempted to `DELETE` a message that has already been read (`read_at` is set or `status` is `READ`). |
| `rate_limited` | The per-user WebSocket sliding-window rate limit was exceeded (`ws_message` for `MESSAGE`/`EDIT`/`DELETE`, or the independent `ws_receipt` bucket for `DELIVERED`/`READ`). |
| `internal_error` | Unexpected server error, inconsistent persisted message version state, or concurrent edit retry limit exhausted without committing. |

### Message Routing and Persistence Flow

For incoming `MESSAGE` frames:

1. **Client Transmission**: The client transmits an encrypted `MESSAGE` frame containing `conversation_id`, `client_msg_id`, `ctype` (`1` or `3`), and base64 `body`.
2. **Envelope Validation**: The frame is checked against protocol version (`v: 1`) and client frame constraints. Malformed frames generate an `ERROR` frame (`invalid_frame`, `unsupported_version`, `unknown_type`), and the WebSocket connection remains open.
3. **Session & Membership Validation**: A short-lived database session is opened for the frame. The server queries the conversation and verifies that the authenticated `sender_id` matches `user_a_id` or `user_b_id`. If the conversation does not exist or the sender is not a participant, the server sends an `ERROR` frame (`conversation_not_found`), stores no data, and aborts routing.
4. **Idempotency Enforcement**: The server queries for an existing message using `(sender_id, client_msg_id)`. If found, no new message or version rows are inserted; the server immediately returns the original `ACK` referencing the existing server `message_id` and original `created_at` with a normalized ACK status (`QUEUED` if stored status is `QUEUED`, otherwise `SENT` for `SENT`, `DELIVERED`, or any other stored status). Uniqueness races on concurrent requests are safely handled via `uq_messages_sender_id_client_msg_id` conflict classification and transaction rollbacks without swallowing unrelated integrity errors.
5. **Ciphertext Storage & Persistence**:
   - Exactly one `Message` row is created with server-generated UUID `id`, `conversation_id`, `sender_id`, `client_msg_id`, and initial status (`SENT` if recipient is online, otherwise `QUEUED`).
   - Exactly one `MessageVersion` row is created (`version_no = 1`, `action = CREATE`, `actor_id = sender_id`, `ctype` from frame).
   - Ciphertext in `body` is decoded from standard base64 into raw binary bytes and stored in `message_versions.ciphertext`. Plaintext message content is never received, stored, or logged.
   - The database transaction commits before any delivery attempt occurs (**commit-before-push**).
6. **Recipient Delivery**:
   - The recipient is determined as the other conversation participant.
   - An outgoing `MESSAGE` frame is constructed using `message_frame(...)` and pushed to the recipient using `registry.send_to_user(recipient_id, out_frame)`.
   - The message is never routed back to the sender socket.
7. **Delivery Status & Sender ACK**:
   - `SENT` means the server accepted the message (and initial push reached at least one active socket when routing live).
   - `QUEUED` means the message is persisted and awaiting recipient delivery confirmation according to the existing routing behavior (no active recipient sockets received the initial live push).
   - `DELIVERED` means the recipient client explicitly acknowledged receipt of the message (see below).
   - Any post-push `SENT <-> QUEUED` status update is conditional on `delivered_at IS NULL` and `read_at IS NULL` so a delayed or failed live push never downgrades a concurrently acknowledged `DELIVERED` or read message.
   - The server transmits an `ACK` frame (`client_msg_id`, `message_id`, `status`, `created_at`) strictly to the originating WebSocket. If the sender has multiple connected tabs, only the tab that submitted the message receives the acknowledgment.

### Message Delivery Acknowledgement Flow

A delivery acknowledgement confirms **receipt by the recipient client** only. It is **not** a read receipt.

For incoming `DELIVERED` frames (`ClientDeliveredFrame`):

1. **Client Transmission & Envelope Validation**: The authenticated recipient sends:
   ```json
   {
     "v": 1,
     "type": "DELIVERED",
     "message_id": "44444444-4444-4444-4444-444444444444"
   }
   ```
   Envelope parsing enforces `v == 1`, a canonical lowercase hyphenated `message_id` UUID, and no extra fields. Malformed `DELIVERED` frames return `ERROR` (`invalid_frame`, `missing_version`, or `unsupported_version`) and keep the socket open; a valid canonical `message_id` is correlated in the `ERROR` frame when present, and invalid identifiers are never echoed. Unauthenticated sockets are rejected during the `AUTH` handshake (`4401`).
2. **Receipt Rate Limiting**: `DELIVERED` and `READ` share a dedicated per-user sliding-window bucket (`ws_receipt`, default `300` combined receipts per `10` seconds across all active sockets belonging to the same authenticated user) independent of `ws_message` (`30` per `10` seconds), so receipt bursts do not consume `MESSAGE`/`EDIT` allowance. Malformed frames rejected during envelope parsing do not consume `ws_receipt`; valid canonical `DELIVERED`/`READ` frames hit `ws_receipt` before database authorization lookups (matching existing `ws_message` conventions). Within the same 10-second window, receipts `1..300` are allowed and receipt `301` returns `ERROR` (`code = "rate_limited"`, `message_id`) with no `retry_after` field, without modifying database state or closing the socket. Clients **MUST** retry rate-limited `DELIVERED` and `READ` receipts (with backoff) if they want status confirmed; otherwise the message can remain `QUEUED`, `SENT`, or unread.
3. **Recipient-Only Authorization**: A short-lived `AsyncSession` loads the target `Message` and its `Conversation` in a single query. Sender and recipient identities are derived strictly from the stored conversation participants and `Message.sender_id` (never from client-supplied fields):
   - If the message does not exist, or the authenticated caller is not a participant in its conversation (or stored sender membership is inconsistent), the server closes the session and returns `ERROR` (`code = "message_not_found"`, `message_id`) without a `detail` field so existence is never disclosed to third parties.
   - If the authenticated caller is the original message sender (`caller_id == message.sender_id`), the server closes the session and returns `ERROR` (`code = "forbidden"`, `detail = "only the recipient may confirm delivery"`, `message_id`).
   - Unauthorized requests never mutate state or notify any user.
4. **Atomic, Idempotent Transition (Commit-Before-Push)**:
   - Only messages currently in `SENT` or `QUEUED` with `delivered_at IS NULL` and `read_at IS NULL` transition to `status = "DELIVERED"` and `delivered_at = <current UTC timestamp>`.
   - The update executes as an atomic conditional `UPDATE` checking `id`, `conversation_id`, `sender_id`, `status IN ('SENT', 'QUEUED')`, `delivered_at IS NULL`, and `read_at IS NULL` so concurrent receipts produce **at most one** transition and concurrent `MESSAGE` fallback updates cannot downgrade `DELIVERED`.
   - Repeated `DELIVERED` receipts, messages with an existing `delivered_at` or non-null `read_at` (never downgraded), and inconsistent historical rows (never silently repaired) are silent idempotent no-ops: no write occurs and no duplicate notification is pushed.
   - Original `id`, `conversation_id`, `sender_id`, `client_msg_id`, `created_at`, `read_at`, `current_version`, ciphertext, and all `message_versions` rows remain untouched.
   - Database exceptions or task cancellations before commit roll back any uncommitted transaction and exit the session without notifying the sender. If cancellation or a transport error interrupts `commit()` itself, the database outcome is ambiguous (the server cannot guarantee rollback prevented persistence), but no live notification is emitted; if the commit landed, history recovery reflects `DELIVERED`. The session closes before any WebSocket send.
5. **Sender Notification & Offline / Recovery Semantics**:
   - Only after a confirmed winning transition commit, the server pushes:
     ```json
     {
       "v": 1,
       "type": "DELIVERED",
       "message_id": "44444444-4444-4444-4444-444444444444",
       "delivered_at": "2026-11-18T12:00:05.123456Z"
     }
     ```
     (UTC ISO 8601 ending in `Z`, carrying the persisted `delivered_at`) to **all** active WebSockets belonging to the original sender via `registry.send_to_user(sender_id, out_frame)`.
   - No success frame is sent back to the recipient.
   - Failed sender sockets do not roll back the committed delivery state and do not prevent healthy sender sockets from receiving the notification.
   - If the sender is offline (or disconnects/process crashes between database commit and socket send), the committed `DELIVERED` status and `delivered_at` remain persisted and are recovered via `GET /conversations/{id}/messages`.
   - **Ordering vs `ACK`**: Because recipient delivery and acknowledgement can finish before `handle_message_frame` writes the sender's `ACK`, a sender MAY receive `DELIVERED` before `ACK` for the same server-generated `message_id`. Clients MUST reconcile early receipts and MUST NOT downgrade `DELIVERED` when a later `SENT` or `QUEUED` `ACK` arrives.
   - **Limitations**: Database commits and WebSocket sends are not jointly atomic (a crash or cancellation after commit but before `send_to_user` drops the live push, recoverable via history), and `ConnectionRegistry` is process-local (multi-worker deployments require a shared pub/sub broker).

### Message Read Receipt Flow (P5.1)

A `READ` receipt is an assertion emitted by the authenticated recipient's client that the message was read. Because the server never observes decrypted content or user attention, the server **cannot** prove a human actually read the message; frontend visibility/focus checks help honest clients behave accurately, not as cryptographic proof.

For incoming `READ` frames (`ClientReadFrame`):

1. **Client Transmission & Envelope Validation**: The authenticated recipient sends `{ v: 1, type: "READ", message_id }`. Parsing enforces `v == 1`, canonical lowercase hyphenated `message_id` UUID, and `extra="forbid"` (forged `read_at` or unexpected plaintext fields are rejected with `invalid_frame`). Validation error details use a strict reflection-free allowlist capped at 5 entries and 200 characters (never echoing rejected input values, unknown field names, or arbitrary validator messages). Malformed `READ` frames keep the socket open and correlate a valid canonical `message_id` in `ERROR` (invalid IDs are never echoed). Unauthenticated sockets are rejected at handshake (`4401`).
2. **Shared Receipt Rate Limiting**: `READ` shares the per-user `ws_receipt` sliding-window bucket (`300` combined `DELIVERED` + `READ` frames per `10` seconds across all sockets of the same user), independent of `ws_message`. Because the check runs after envelope validation and before database lookups, valid unauthorized and duplicate receipt attempts also consume quota; malformed frames rejected during parsing do not. Exceeding the quota returns `ERROR` (`code = "rate_limited"`, `message_id`) without modifying database state. Clients **MUST** retry rate-limited `READ` frames with backoff.
3. **Recipient-Only Authorization (Before Idempotency)**: A short-lived `AsyncSession` loads the target `Message` and `Conversation`. Identities are derived strictly from stored membership and `Message.sender_id`:
   - Unknown message, non-participant stranger, or inconsistent sender membership returns `ERROR` (`code = "message_not_found"`, `message_id`) with no `detail` field (prevents existence leaks).
   - The message sender receives `ERROR` (`code = "forbidden"`, `detail = "only the recipient may mark a message read"`, `message_id`).
   - Authorization always runs before any idempotent no-op.
4. **Atomic, Idempotent Transition & Timestamp Ordering (Commit-Before-Push)**:
   - Eligible states: `SENT`, `QUEUED`, or `DELIVERED` with `read_at IS NULL`.
   - For eligible messages, the server locks the `messages` row (`SELECT ... FOR UPDATE` on PostgreSQL; single lock order `messages` before `message_versions`, matching `DELETE` and future `RETRACT`), re-checks eligibility, checks for a delete tombstone (rolling back silently and sending nothing if deleted), samples UTC time *after* acquiring the lock, and executes an atomic conditional `UPDATE` setting `status = 'READ'`, `read_at = max(now, delivered_at)` (also guarded via SQL `CASE` without modifying any existing `delivered_at`), and `delivered_at = COALESCE(delivered_at, effective_read_at)` with `RETURNING read_at`.
   - This guarantees `read_at >= delivered_at` even under concurrent `DELIVERED` receipts, populates `delivered_at` only if missing, and never overwrites an existing `delivered_at` or `read_at`.
   - Repeated authorized `READ` frames or rows where `read_at IS NOT NULL` (including historical rows with `read_at` already set) are silent idempotent no-ops: no write, no duplicate notification, no version row, and no data repair.
   - `id`, `conversation_id`, `sender_id`, `client_msg_id`, `created_at`, `current_version`, ciphertext, and all `message_versions` rows remain untouched.
   - Exceptions or `CancelledError` before commit roll back (suppressing rollback errors on cancellation so cancellation propagates) and emit no notification. The database session closes before any WebSocket send.
5. **Sender Notification, Ordering & Offline Reconciliation**:
   - Only after commit, the server pushes `{ v: 1, type: "READ", message_id, read_at }` (containing the actual persisted `read_at` as UTC ISO 8601 ending in `Z`) to **all** active WebSockets belonging to the original sender via `registry.send_to_user(sender_id, out_frame)`.
   - No success frame is returned to the recipient.
   - Offline senders or failed sender sockets do not undo persisted `READ` state; clients reconcile missed live frames via `GET /conversations/{id}/messages` (which returns `status`, `delivered_at`, and `read_at`).
   - **Ordering & Non-Atomicity**: Database commit and WebSocket delivery are not jointly atomic, and live frame arrival order is not guaranteed (e.g., a `DELIVERED` commit that preceded `READ` may still arrive over the network *after* `READ`). Clients **MUST** apply message status monotonically (`READ` never downgraded by `DELIVERED`, `SENT`, or `QUEUED`).
   - `MESSAGE` ACK normalization continues to return `SENT` for persisted `READ` messages, and early `READ` arriving before the sender's `ACK` is supported.
   - `DELETE` (P5.4) and future `RETRACT` handlers acquire `SELECT ... FROM messages WHERE id = :id FOR UPDATE` before reading `read_at` or modifying `message_versions`.

### Message Edit Routing and Persistence Flow

For incoming `EDIT` frames (`ClientEditFrame`):

1. **Client Transmission & Envelope Validation**: The client sends `{ v: 1, type: "EDIT", message_id, ctype, body }`. Envelope parsing enforces `v == 1`, canonical lowercase `message_id` UUID, `ctype` in `{1, 3}`, non-empty canonical standard base64 `body` with decoded size `<= 65536` bytes, and no extra fields. Malformed `EDIT` frames emit `ERROR` (`invalid_frame`, `missing_version`, or `unsupported_version`) and keep the socket open; when the malformed `EDIT` frame carries a valid canonical lowercase `message_id` UUID, that `message_id` is preserved in the `ERROR` frame (invalid or unvalidated identifiers are never echoed).
2. **Rate Limiting**: Per-user WebSocket rate limiting (`ws_message`) is enforced before database access. Exceeding the limit returns `ERROR` (`code = "rate_limited"`, `message_id`) with no writes or pushes.
3. **Target, Membership, Ownership, Version Invariant & Lifecycle Validation**: A short-lived `AsyncSession` executes a single-statement `JOIN` / `LEFT JOIN` query loading the target `Message`, `Conversation`, and all existing `MessageVersion` rows under one consistent MVCC snapshot (preventing torn `READ COMMITTED` observations):
   - If the message does not exist, or the authenticated caller is not `user_a_id` or `user_b_id`, the server closes the session and returns `ERROR` (`code = "message_not_found"`, `message_id`) to prevent message UUID enumeration.
   - If the caller is a conversation participant but `message.sender_id != caller_id`, the server closes the session and returns `ERROR` (`code = "forbidden"`, `detail = "only the sender may edit"`, `message_id`).
   - Version invariants are verified without silent repair: at least one version row must exist, `version_no` values must form a consecutive sequence `1..N` with `version_no == 1` having `action == CREATE` (and no subsequent `CREATE`), and `Message.current_version` must equal `N`. Any genuine invariant violation is logged without ciphertext or sensitive parameters, the session closes without writes, and `ERROR` (`code = "internal_error"`, `message_id`) is returned.
   - If any existing `MessageVersion` for the message has `action` `DELETE` or `RETRACT`, or `erased_at IS NOT NULL`, the server closes the session and returns `ERROR` (`code = "forbidden"`, `message_id`) without any database writes or recipient pushes.
4. **Atomic Ciphertext Persistence (Commit-Before-Push & Session Closure Before I/O)**:
   - `body` is decoded from base64 into raw ciphertext bytes (`message_versions.ciphertext`); plaintext is never stored or logged.
   - In a single database transaction, the server appends a new `MessageVersion` row (`version_no = N + 1`, `action = EDIT`, `actor_id = sender_id`, `ctype`, `ciphertext`) and updates `Message.current_version = version_no`. All previous `MessageVersion` rows are preserved unmodified.
   - The transaction commits and all outbound frame data (`message_id`, `version_no`, `ctype`, `body`, `edited_at`) is captured from the committed in-memory state (`expire_on_commit = False`; no post-commit `refresh`). The `AsyncSession` context exits and releases its connection before any WebSocket push or error send occurs.
5. **Optimistic Concurrency & Retry Limit (`MAX_EDIT_RETRIES = 3`)**:
   - Up to **4 total attempts** (`1 + MAX_EDIT_RETRIES`) are performed.
   - On `IntegrityError`, the transaction is rolled back immediately. Only `(message_id, version_no)` uniqueness conflicts (`uq_message_versions_message_id_version_no`) are retried; unrelated integrity errors (e.g. check or foreign-key violations) roll back and fail without retrying.
   - Each retry opens a **fresh `AsyncSession`** and recomputes target existence, membership, ownership, version invariants, lifecycle state (including any concurrently committed `DELETE` or `RETRACT`), and the next `version_no`.
   - If all 4 attempts fail due to concurrent version conflicts, no edit is committed or pushed and the server closes the session and sends `ERROR` (`code = "internal_error"`, `message_id`) to the sender.
6. **Recipient-Only Delivery & Offline Persistence**:
   - After commit and session closure, the server delivers the constructed `EDIT` frame (`message_id`, `version_no`, `ctype`, `body`, `edited_at`) where `edited_at` equals the committed version's `created_at` timestamp strictly to the recipient via `registry.send_to_user(recipient_id, out_frame)`.
   - **No sender ACK or echo** is sent (matching the client's local-first `sendEdit` contract).
   - If the recipient is offline (`send_to_user` returns `0`), the edit remains persisted in `messages` and `message_versions` and is exposed via `GET /conversations/{id}/messages` during history reconciliation.
7. **`DELETE` / Future `RETRACT` Serialization Requirements**:
   - `DELETE` (P5.4) and future `RETRACT` serialize against concurrent `EDIT` transactions on the same `message_id` by acquiring the parent `messages` row lock (`SELECT ... FOR UPDATE OF messages`) before reading or modifying `message_versions` (preserving the lock order `messages` before `message_versions`), verifying lifecycle preconditions (`read_at` / absence of prior tombstones) and version invariants, and appending the `DELETE` or `RETRACT` `MessageVersion` with the next monotonic `version_no` (updating `Message.current_version`) in the same transaction.
   - Because `EDIT` flushes `UPDATE messages` before `INSERT message_versions` and recomputes lifecycle state in a fresh `AsyncSession` upon `(message_id, version_no)` conflict, a racing `EDIT` either blocks on `messages` until the `DELETE`/`RETRACT` commits or hits a version uniqueness conflict, rolls back, observes the committed tombstone on retry, and rejects with `forbidden` without writing or pushing.
8. **Remaining Known Limitations**:
   - **Concurrent Out-of-Order WebSocket Delivery**: Because `EDIT` persistence commits before `registry.send_to_user` runs without holding a cross-request delivery lock, two concurrent edits from the same sender may arrive at a recipient socket out of `version_no` order; clients resolve ordering strictly by `version_no` and `GET /conversations/{id}/messages` history reconciliation.
   - **WebSocket Frame vs Ciphertext Size Limit**: Incoming WebSocket frames are capped at `max_message_bytes = 65536` bytes while `MAX_BODY_BYTES = 65536` validates decoded ciphertext bytes, so base64-encoded ciphertexts near the 64 KiB decoded ceiling exceed the raw JSON WebSocket frame size limit and close with `1009` (`message_too_big`).

### Message Delete Before Read Flow (P5.4)

For incoming `DELETE` frames (`ClientDeleteFrame`):

1. **Client Transmission & Envelope Validation**: The authenticated sender sends `{ v: 1, type: "DELETE", message_id }`. Parsing enforces `v == 1`, canonical lowercase `message_id` UUID, and no extra fields. Malformed `DELETE` frames emit `ERROR` (`invalid_frame`, `missing_version`, or `unsupported_version`), keeping the socket open; valid canonical `message_id` values are echoed in the `ERROR` frame (invalid IDs are never echoed).
2. **Rate Limiting**: Uses the same per-user `ws_message` sliding-window bucket as `MESSAGE`/`EDIT`, checked before database access. Exceeding the limit returns `ERROR` (`code = "rate_limited"`, `message_id`).
3. **Row Lock & Shared Ownership Check**: Opens a short-lived `AsyncSession`, locks **only** the `messages` row (`SELECT ... FROM messages JOIN conversations ... WHERE messages.id = :id FOR UPDATE OF messages`) so concurrent inserts into the same conversation never block on the `conversations` row, and checks membership/ownership via the shared `require_sender` helper:
   - Unknown message or non-participant stranger: `ERROR` (`code = "message_not_found"`, `message_id`) with **no** `detail` field.
   - Conversation participant who is not the sender: logs once (`action=DELETE`, `user_id`, `message_id` only) and returns `ERROR` (`code = "forbidden"`, `detail = "only the sender may delete"`, `message_id`).
4. **Separate Version Query & Precondition Order**: Reads all `message_versions` rows in a **separate query** after acquiring the lock (so any edit that just committed is seen) and validates version invariants without silent repair. Checks preconditions in exact order:
   - **Already deleted** (`action == DELETE` or `erased_at IS NOT NULL`): writes nothing and replays the original `DELETE` frame (with its original `at` timestamp) **only to the requesting socket**.
   - **Retracted** (`action == RETRACT`): returns `ERROR` (`code = "forbidden"`, `detail = "cannot delete a retracted message"`, `message_id`).
   - **Read** (`read_at IS NOT NULL` or `status == READ`): returns `ERROR` (`code = "already_read"`, `detail = "cannot delete a read message"`, `message_id`).
5. **Erasure, Tombstone & Retry (Commit-Before-Push)**:
   - Sets `ciphertext = b""` and `erased_at = now` on **every** existing `message_versions` row.
   - Appends one `DELETE` tombstone row (`version_no = next_version`, `ctype = 1`, `ciphertext = b""`, `action = DELETE`, `actor_id = sender_id`, `created_at = now`, `erased_at = now`).
   - Updates `messages.current_version = next_version`.
   - Commits and closes the session before any WebSocket push. Retries `(message_id, version_no)` uniqueness conflicts with a fresh `AsyncSession` up to `MAX_EDIT_RETRIES` times (`4` total attempts), ensuring two racing deletes on SQLite leave exactly one tombstone.
   - Pushes `{ v: 1, type: "DELETE", message_id, at }` to **all** active sockets of **both** the sender and the recipient.
6. **Races & Queries**:
   - `READ` checks for a delete tombstone after taking its `FOR UPDATE` lock on `messages`; if `DELETE` won, `READ` writes nothing and sends nothing.
   - Server `unread_count` queries (`_get_conversation_stats`, `list_conversations`) exclude deleted messages without joining `message_versions` (so edited messages are never counted twice); `last_message_at` is unchanged.
   - `GET /conversations/{id}/messages` returns `""` ciphertext for erased/deleted versions; `GET /me/audit` reports `0` ciphertext bytes and excludes deleted rows from `ciphertext_sample`.

REST (HTTPS) is used for one-shot operations: `/auth/*`, `/keys/*`, `/conversations/*`, `/media/*`, `/me/audit`.

## WebSocket authentication

WebSocket connections are initiated at endpoint `/ws`.

### Handshake flow

1. **Connection Acceptance**: The server accepts the initial WebSocket connection without prior authentication.
2. **Authentication Frame**: The client must send a JSON authentication frame as its first message within 5 seconds (`AUTH_TIMEOUT_SECONDS = 5.0`):
   ```json
   {
     "type": "AUTH",
     "token": "<access token>"
   }
   ```
3. **Validation & Verification**: The server decodes the token enforcing `expected_type="access"` and validates that the user exists in the database. A short-lived database session is used solely for the user lookup and immediately released—no database session is held open for the lifetime of the connection.
4. **Acknowledgment**: On successful authentication, the server registers the socket in the connection registry (`registry`) and sends an acknowledgment frame:
   ```json
   {
     "type": "AUTH_OK",
     "user_id": "<user_uuid>"
   }
   ```
5. **Connection Lifecycle**: The client may maintain multiple active sockets (e.g. across multiple browser tabs). Sockets remain registered until closed or disconnected, at which point they are automatically unregistered from the connection registry in a `finally` block.

### Close codes

If authentication fails, the server closes the WebSocket connection with code `4401` and a short reason string:

| Close Code | Reason String | Condition |
|---|---|---|
| `4401` | `"auth_timeout"` | No frame was received within `AUTH_TIMEOUT_SECONDS` (5 seconds). |
| `4401` | `"token_expired"` | The presented access JWT has expired. |
| `4401` | `"invalid_token"` | Non-JSON payload, frame `type` is not `"AUTH"`, missing or empty `token`, malformed JWT, signature error, refresh token presented instead of access token, or user no longer exists in the database. |

### Zero-token URL query policy

**Authentication tokens are never accepted in the URL query string** (such as `/ws?token=...`).

**Rationale**: URLs and query strings are routinely recorded in plain text across web server access logs, reverse proxy logs, application performance traces, error monitoring dashboards, and browser navigation histories. Placing sensitive Bearer tokens in URLs causes credentials to leak across logging infrastructure. Nullspace strictly ignores query parameter tokens and mandates that authentication occurs over the established WebSocket channel via the encrypted TLS tunnel.

## Heartbeat

WebSocket connections use periodic heartbeat ping/pong frames to detect stale or broken network connections, enforce idle timeouts, and maintain socket health.

### Keepalive flow

1. **Heartbeat Task**: Only after `AUTH_OK` has been sent successfully, the server starts a dedicated heartbeat task for the connection.
2. **Server PING**: The server sends a PING frame every 30 seconds (`HEARTBEAT_INTERVAL_SECONDS = 30.0`):
   ```json
   {
     "type": "PING"
   }
   ```
3. **Client PONG**: The client responds to server PING with a PONG frame:
   ```json
   {
     "type": "PONG"
   }
   ```
4. **Client PING**: If the client sends a `{"type": "PING"}` frame, the server responds immediately with `{"type": "PONG"}`.
5. **Activity Refresh**: Any received frame from the client (PING, PONG, or data payload) refreshes the connection's `last_seen` timestamp in the connection registry (`registry.touch`).
6. **Inactivity Timeout**: Connections that remain inactive for 60 seconds (`HEARTBEAT_TIMEOUT_SECONDS = 60.0`) without receiving any frame are closed.

### Lifecycle close codes

| Close Code | Reason String | Condition |
|---|---|---|
| `4401` | `"auth_timeout"`, `"token_expired"`, `"invalid_token"` | Initial authentication handshake failed or timed out. |
| `4408` | `"heartbeat_timeout"` | Inactive connection; no frame was received within 60 seconds (`HEARTBEAT_TIMEOUT_SECONDS`). |
| `1009` | `"message_too_big"` | Incoming message exceeded `max_message_bytes` (65,536 bytes / 64 KiB). |
| `1011` | `"internal_error"` | Unexpected server-side error encountered during connection processing. |
| `1000` | Normal closure | Connection closed cleanly by client or server. |

When a connection closes or disconnects under any condition, the server cancels and awaits the connection's heartbeat task, removes the socket cleanly from the registry, and cleans up the user's entry when no sockets remain.

## Client key storage

The client persists Signal Protocol state locally using browser IndexedDB via `IndexedDBSignalStore`. Each user account uses an isolated database named:
```
nullspace-signal-${userId}
```
Two accounts in the same browser never share keys, sessions, or trusted identities.

### Object stores

1. **`identity`**: Own identity key pair (`pubKey`, `privKey` as `ArrayBuffer`) and local `registrationId` (integer).
2. **`trustedIdentities`**: Remote public identity keys (`ArrayBuffer`) keyed by remote address string (`name` and `name.deviceId`). Initial handshakes trust keys on first use (TOFU); key replacements trigger change detection via `identityChanged()`.
3. **`preKeys`**: One-time Curve25519 prekey pairs (`pubKey`, `privKey` as `ArrayBuffer`) keyed by `keyId`.
4. **`signedPreKeys`**: Medium-term signed prekey pairs (`pubKey`, `privKey`, and signature as `ArrayBuffer`) keyed by `keyId`.
5. **`sessions`**: Double Ratchet session state records (serialized protocol strings) keyed by remote address (`${name}.${deviceId}`).

### Key security rules

**Private keys never leave IndexedDB.** Key material is generated via browser WebCrypto APIs and persisted directly into IndexedDB as raw `ArrayBuffer` values without base64 encoding or JSON stringification. Private keys are never logged, exported unencrypted, or transmitted over REST or WebSocket connections to the server or any third party.

**No silent identity overwrite on a new browser.** During startup, `ensureKeysPublished()` inspects both local IndexedDB (`store.getIdentityKeyPair()`) and `GET /keys/count` (`signed_prekey_id`). If the browser lacks a local identity key while the account already has published keys on the server (`signed_prekey_id != null`), startup returns `"missing_local_keys"` without generating or uploading a replacement key pair, disables sending in the chat UI, and renders a security banner while leaving previously synced history read-only (`"Message can't be displayed"` for encrypted records without local keys).

## Prekey bundle format

Public prekey bundles are JSON payloads published to the backend via `POST /keys` or `PUT /keys` and retrieved by peers initiating Double Ratchet sessions. The schema is formally defined in `docs/schemas/prekey-bundle.schema.json`.

All public keys are Curve25519 public keys prefixed with `0x05` (33 bytes raw, base64-encoded). The signature is an Ed25519 signature over the signed prekey public key bytes (64 bytes raw, base64-encoded).

### Example bundle (fake values)

```json
{
  "userId": "usr_alice123",
  "registrationId": 9876,
  "identityKey": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF",
  "signedPreKey": {
    "keyId": 1,
    "publicKey": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF",
    "signature": "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw=="
  },
  "oneTimePreKeys": [
    {
      "keyId": 1,
      "publicKey": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF"
    },
    {
      "keyId": 2,
      "publicKey": "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF"
    }
  ],
  "createdAt": "2026-11-08T12:00:00.000Z"
}
```

## Safety number

Safety numbers provide out-of-band visible key verification between two users to verify that their end-to-end encrypted session is not subject to a man-in-the-middle (MITM) attack or identity key substitution.

- **Format**: 60 decimal digits, displayed as 12 groups of 5 digits separated by spaces across 3 lines of 4 groups each.
- **Algorithm**: Computed using libsignal's `FingerprintGenerator` configured with 5200 iterations (`FINGERPRINT_ITERATIONS = 5200`, iterative SHA-512 hashing).
- **Identifier**: `userId` encoded as UTF-8 bytes (the stable identifier) along with each user's 33-byte Curve25519 identity public key.
- **Symmetry**: Identical on both devices when neither identity key has been substituted. `FingerprintGenerator.createFor` lexicographically sorts the two 30-digit halves before concatenating, ensuring identical digits regardless of which user is local or remote.
- **Security & Privacy**: The safety number never leaves the client device over the wire. It is never sent to the server. Verification is conducted strictly out-of-band (in person, over a secure voice call, or by scanning a QR code in task P4.2).

## Verification states

Nullspace tracks each peer contact's verification status locally on the device using a per-user IndexedDB trust store (`nullspace-trust-${userId}`, object store `trust` keyed by `peerId`).

### State table

| From State | Event | To State | Notes |
|---|---|---|---|
| (none) | `recordFirstUse(k1)` | `UNVERIFIED` | Trust On First Use (TOFU). Stores initial `identityKey = k1`. |
| (none) | `observeIdentity(k1)` | `UNVERIFIED` | Same as `recordFirstUse`; `changed = false`. |
| `UNVERIFIED` | `observeIdentity(k1)` | `UNVERIFIED` | Matching identity key byte-for-byte; `changed = false`. |
| `UNVERIFIED` | `markVerified` | `VERIFIED` | User explicitly verified safety number; sets `verifiedAt` timestamp. |
| `UNVERIFIED` | `observeIdentity(k2)` | `KEY_CHANGED` | Key mismatch: `previousIdentityKey = k1`, `identityKey = k2`, `changedAt = now`, `changed = true`. |
| `VERIFIED` | `observeIdentity(k1)` | `VERIFIED` | Matching identity key byte-for-byte; `changed = false`. |
| `VERIFIED` | `markVerified` | `VERIFIED` | Re-verifying updates `verifiedAt` timestamp. |
| `VERIFIED` | `observeIdentity(k2)` | `KEY_CHANGED` | Key mismatch: `previousIdentityKey = k1`, `identityKey = k2`, `changedAt = now`, `changed = true`. |
| `KEY_CHANGED` | `observeIdentity(k2)` | `KEY_CHANGED` | Matching the currently changed key; `changed = false`. |
| `KEY_CHANGED` | `observeIdentity(k3)` | `KEY_CHANGED` | Key changed again: `previousIdentityKey = k2`, `identityKey = k3`, `changedAt = now`, `changed = true`. |
| `KEY_CHANGED` | `markVerified` | `VERIFIED` | User re-verified the new key: clears `previousIdentityKey` and `changedAt`, sets `verifiedAt`. |
| any | `reset(peerId)` | (none) | Removes peer trust record from local store (used on reset/logout). |
| any | `wipe()` | (none) | Wipes entire trust database for user. |

### Key change security rule

**A key change always produces `KEY_CHANGED` and a visible warning, never a silent overwrite.**

### Key change policy

- **Incoming prekey message with a new identity key**: record `KEY_CHANGED` in the `VerificationStore`, accept the new key in the Signal store, decrypt and deliver the message. The UI displays a persistent in-chat `"KEY_CHANGED"` warning banner (via `encryptedTransport` + `ChatPage`); messages are never silently dropped and the new identity is never auto-verified.
- **Outgoing session setup with a new identity key**: record `KEY_CHANGED`, do NOT send. The caller gets `IdentityChangedError`, `encryptedTransport` marks the optimistic bubble `FAILED`, and the UI surfaces a persistent `"KEY_CHANGED"` warning banner. The state stays `KEY_CHANGED` until explicit user verification / key acceptance (P4.6).

## Media encryption

Media attachments (images up to 5 MiB: `image/png`, `image/jpeg`, `image/gif`, `image/webp`) are encrypted client-side using WebCrypto AES-GCM (256-bit key, 96-bit IV) before upload.

The plaintext encryption key and IV travel exclusively to the recipient inside an end-to-end Signal-encrypted message envelope, never to the media storage server (fulfilling Asset A6 of `docs/threat-model.md`).

### Media payload structure (inside Signal envelope)

When an image is shared, the sender uploads the encrypted blob to `POST /media` (receiving a canonical UUID `media_id`) and places the following payload inside the Signal message:

```typescript
interface MediaPayload {
  type: "IMAGE";
  media_id: string; // Canonical lowercase UUID of the ciphertext blob on server
  key: string;      // Base64 encoding of 32-byte AES-256-GCM symmetric key
  iv: string;       // Base64 encoding of 12-byte initialization vector (96-bit)
  sha256: string;   // Lowercase hex SHA-256 hash of the ciphertext (64 chars)
  mime: string;     // Declared MIME type: image/png, image/jpeg, image/gif, or image/webp
  size: number;     // Plaintext size in bytes (1 to 5242880)
}
```

### Integrity rule & verification policy

1. **Pre-decryption integrity verification**: Before attempting AES-GCM decryption, the client MUST recompute the SHA-256 digest over the downloaded ciphertext bytes and compare it with `payload.sha256` using constant-time comparison.
2. **Strict rejection on integrity failure**: If the recomputed SHA-256 digest does not match `payload.sha256`, the client throws `MediaIntegrityError` immediately without invoking `crypto.subtle.decrypt`. Decryption is never attempted on tampered or corrupted ciphertext.
3. **Decryption error handling**: Any failure during key/IV decoding or AES-GCM decryption (e.g. authentication tag mismatch, bad key, bad IV) throws `MediaDecryptError`. Partial data is never returned.
4. **Server isolation (Asset A6)**: The server receives only multipart form data containing `conversation_id` and the encrypted `file` (`blob.bin`). It is structurally impossible for encryption keys or IVs to reach the server.

### Client-side preparation, download, and lifecycle (P6.3)

- **Image preparation**: Before encrypting, `JPEG`, `PNG`, and `WebP` files (max 25 MiB original) are oriented (`imageOrientation: "from-image"`), shrunk so the longest side is at most `2048 px`, and re-encoded via `<canvas>` to strip EXIF/GPS metadata while preserving alpha transparency. If a browser cannot encode WebP and silently returns PNG from `canvas.toBlob`, the client uses the returned `blob.type` as the MIME and downscales further (`1600 px`, then `1280 px`) when needed. **Animated WebP becomes a still image** because canvas draws a single frame. **GIFs are sent unchanged** so animation is preserved; their metadata is **not** removed.
- **Download verification**: `downloadMedia` requests `GET /media/{media_id}` with only the media ID. If `Content-Length` is present and does not equal `payload.size + 16`, the response body is cancelled immediately before buffering. After reading, the actual byte length is verified against `payload.size + 16` before calling `decryptMedia`.
- **In-memory cache & pending uploads**: Decrypted photos are held only in a byte-limited in-memory LRU cache (never written to IndexedDB or `localStorage`) and cleared on logout. Photos that have not finished uploading live in memory only and are lost on page reload (never leaving a stuck bubble).
- **Retention & deletion**: Encrypted blobs expire on the server after **7 days** (returning `404`). Because media rows are not linked to message rows, deleting a photo message removes the chat reference and local cache entry, while the encrypted blob remains on the server until expiry. A failed or unsent upload may also leave an encrypted blob on the server until it expires.

### Encrypted voice messages (`AUDIO`, P6.8)

Voice messages reuse the exact same WebCrypto AES-256-GCM encryption, `POST /media` upload, `GET /media/{id}` download, `Content-Length` + `size + 16` verification, SHA-256 pre-decryption check, in-memory LRU cache, and 7-day retention rules as images.

```typescript
interface AudioPayload {
  type: "AUDIO";
  media_id: string;    // Canonical lowercase UUID of the ciphertext blob on server
  key: string;         // Base64 encoding of 32-byte AES-256-GCM symmetric key
  iv: string;          // Base64 encoding of 12-byte initialization vector (96-bit)
  sha256: string;      // Lowercase hex SHA-256 hash of the ciphertext (64 chars)
  mime: string;        // Base MIME without codec params: audio/mp4, audio/webm, or audio/ogg
  size: number;        // Plaintext size in bytes (1 to 5242880)
  duration_ms: number; // Integer duration in milliseconds (1 to 61000)
}
```

- **Strict field & MIME validation**: Exactly 8 fields (unknown fields refused). `IMAGE` payloads refuse audio MIME types; `AUDIO` payloads refuse image MIME types.
- **Magic-byte checks**: Verified both **before encrypting** and **after decrypting** for `AUDIO` only (`audio/mp4`: ASCII `ftyp` at byte 4; `audio/webm`: `1A 45 DF A3` at byte 0; `audio/ogg`: ASCII `OggS` at byte 0). `IMAGE` keeps its existing encrypt-time magic-byte check.
- **Recording**: Preferred formats in order are `audio/mp4;codecs=mp4a.40.2`, `audio/mp4`, `audio/webm;codecs=opus`, `audio/webm`, `audio/ogg;codecs=opus`. Codec parameters are stripped before storing `mime`. Mono, target `32 kbps`, max `60 s` (clamped to `1..61000 ms` on late stop), minimum `0.5 s`.



## Prekey maintenance

Nullspace clients autonomously replenish one-time prekeys and rotate signed prekeys via periodic maintenance runs (`maintainPrekeys`).

### Replenishment Policy

- **Polling**: Clients query `GET /keys/count` to check server inventory (`one_time_prekeys` available and current `signed_prekey_id`). Network failures or non-2xx responses cause maintenance to return `{ status: "skipped" }` without state changes or throwing.
- **Low-Water Mark**: When available one-time prekeys drop below `LOW_WATER_MARK = 20`, the client replenishes `REPLENISH_BATCH = 100` new prekeys starting from `PrekeyState.nextPreKeyId`.
- **Pre-Upload Counter Persistence**: Counter advancement is committed to IndexedDB (`nullspace-prekeys-${userId}`) *before* initiating the network upload to ensure crashes never lead to key ID reuse.
- **Upload Contract**: One-time prekeys are uploaded via `PUT /keys/bundle` in chunks of at most `MAX_PER_UPLOAD = 200` keys alongside the newest confirmed signed prekey.
- **Conflict Handling**: If the server rejects an upload with HTTP 409 `prekey_id_conflict` (due to an existing key ID with a different public key), the client advances `nextPreKeyId` by 1000, updates state, and retries once. If the retry fails, `{ status: "failed" }` is returned cleanly.

### Signed Prekey Rotation Policy

- **Rotation Schedule**: Clients rotate signed prekeys every `SIGNED_PREKEY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000` (7 days). On first run, `lastRotatedAt` is recorded without rotating.
- **Upload & Confirmation**: Rotation publishes a new signed prekey with `id = (highest existing signed prekey id) + 1` and an empty `oneTimePreKeys` array to `PUT /keys/bundle`. Only upon receiving HTTP 200 does the client update `activeSignedPreKeyId` and `lastRotatedAt`.
- **Upload Failure Reuse**: If a rotation PUT fails, the newly generated signed prekey is retained in the local store and reused on the next maintenance run without burning additional key IDs.
- **Two-Key Retention Window**: After a successful rotation, the client purges from local storage all signed prekeys strictly older than the *previous* active signed prekey (`id < previousActiveSignedPreKeyId`). This retains exactly the current and previous signed prekeys so that delayed or out-of-order prekey messages decrypt successfully.

### Concurrency and Cross-Tab Coordination

- **Single Flight**: Concurrent maintenance calls within the same process are deduplicated via an in-process Promise map (`inFlightMap`).
- **Web Locks API**: Cross-tab concurrency is serialized using Web Locks API lock `nullspace-prekeys-${userId}`, falling back to in-process synchronization in non-supporting environments.


## Message payload

The end-to-end encrypted payload that travels inside the Signal Double Ratchet envelope (`ClientMessageFrame.body` / `ServerMessageFrame.body`). The application server only ever sees the ciphertext envelope and has no ability to inspect or tamper with the inner plaintext.

### Payload Schema

Message payloads are structured as strict JSON objects with a discriminating `type` field:

```typescript
export const MAX_TEXT_CHARS = 10_000;

export type TextPayload = {
  type: "TEXT";
  text: string;
};

export type StickerPayload = {
  type: "STICKER";
  id: string;
};

export type MessagePayload = TextPayload | MediaPayload | StickerPayload;
```

### Validation Rules

- **TEXT Payload**:
  - `type` must be `"TEXT"`.
  - Object must contain exactly two keys: `type` and `text` (no extraneous or unknown properties permitted).
  - `text` must be a string, non-empty after trimming, and at most `MAX_TEXT_CHARS = 10_000` characters.
- **STICKER Payload (P6.7)**:
  - `type` must be `"STICKER"`.
  - Object must contain **exactly two keys**: `type` and `id` (no extraneous properties permitted).
  - `id` must be a string matching `/^[a-z0-9_-]{1,32}$/`.
  - **Equal-length privacy rule**: all built-in sticker IDs (`s01`–`s12`) are 3 ASCII characters so every serialized JSON payload (`{"type":"STICKER","id":"s01"}`) is exactly **29 bytes**. Encryption does not hide message length; uniform ID length keeps individual stickers indistinguishable on the wire and in the database.
  - **Unknown IDs**: well-formed IDs not in the local `Map` registry (e.g. `"s99"`, `"constructor"`) decode normally without throwing and render `"Sticker not available"`, avoiding permanent decrypt failures. Clients never build a URL or file path from a received `id`.
  - **Not editable**: `canEdit` and live/sync `EDIT` handlers accept only `TEXT`; stickers can be deleted (before read) or retracted (after read) like text.
- **IMAGE Payload**:
  - Validated strictly via `parseMediaPayload(p)`: canonical lowercase UUID `media_id`, 32-byte base64 AES-GCM key, 12-byte base64 IV, 64-character lowercase hex SHA-256 digest, allowed image MIME type (`image/png`, `image/jpeg`, `image/gif`, `image/webp`), and size between 1 and 5 MiB.
- **Strict Parsing**: Any invalid JSON, non-object, unknown payload `type`, extra property, or validation failure throws `MessagePayloadError`. Partial data is never accepted or returned.

### Cryptographic Ordering & Ratchet Concurrency

Signal Double Ratchet sessions require sequential execution per peer. Nullspace clients serialize outgoing encryption/send operations, retry sends, history reconciliation, and incoming decryption operations using `withPeerLock(peerId)` (an in-memory queue plus Web Locks `navigator.locks` mutex `nullspace-peer-${userId}-${peerId}` across open browser tabs):
- Encrypt+send for one peer and decrypt for one sender are strictly serialized across tabs sharing the same IndexedDB Signal store.
- Pre-ready incoming frames arriving on the single WebSocket while startup key publication is still running are buffered in `encryptedTransport` until `markSessionReady()`, preventing uninitialized decrypt races.
- After ratchet commits, `encryptedTransport` broadcasts `{ conversationId }` over `BroadcastChannel("nullspace-messages-${userId}")` so sibling tabs re-hydrate timelines from `MessageStore` without re-decrypting ciphertexts, and keeps an in-session deduplication set alongside `MessageStore` checks.
- Frames are transmitted over the wire in the exact sequence their ciphertexts were produced.
- A failure in one operation (e.g. `IdentityChangedError`) does not stall or block subsequent operations in the queue.

### Replay Protection & Decryption Error Containment

- **Replay Protection**: Because Signal Double Ratchet decryption is non-idempotent (decrypting the same ciphertext twice throws and can corrupt ratchet state), incoming `MESSAGE` frames check if version 1 already exists in the local `MessageStore` before calling `sessions.decrypt()`. Duplicate frames are discarded safely without decrypting.
- **Decryption Failure Containment**: If decryption or payload decoding fails on an incoming frame (e.g. corrupted ciphertext or invalid payload), the error is contained: the message record is committed locally with `decryptFailed: true` (with no plaintext version), a `decryptFailed` event is emitted, and later incoming frames continue to process without crash.

## Decrypt failures

When an incoming message envelope cannot be decrypted or decoded, Nullspace persists the raw ciphertext in the `failedEnvelopes` store, records the classified failure code, prevents application crashes, and allows subsequent retries.

### Classification of decryption error codes

The engine classifies errors into seven canonical `DecryptErrorCode` values using observed error texts from `@privacyresearch/libsignal-protocol-typescript` (v0.0.16) and WebCrypto/IndexedDB:

| `DecryptErrorCode` | Real observed error message / condition | Meaning |
|---|---|---|
| `no_session` | `Error: No record for device <peerId>.1`<br>`Error: Missing Signed PreKey for PreKeyWhisperMessage`<br>`Error: No session to encrypt message for <address>` | No active Signal session or matching prekey exists for the sender. |
| `bad_mac` | `Error: Bad MAC`<br>`RangeError: index out of range: ...`<br>`Error: invalid wire type <n> at offset <m>`<br>`Error: Incompatible version number on WhisperMessage <version>` | Ciphertext corruption, authentication tag mismatch, or corrupted protobuf wire bytes. |
| `replayed_or_old` | `Error [MessageCounterError]: Message key not found. The counter was repeated or the key was not filled.` | Counter was repeated, message was previously decrypted, or ratchet counter is expired. |
| `identity_changed` | `IdentityChangedError: Identity key changed for peer: <peerId>` | Peer's public identity key differs from the stored trust record. |
| `payload_invalid` | `MessagePayloadError: ...` | Ciphertext decrypted successfully, but inner JSON payload failed schema or media constraints. |
| `storage` | `DOMException: QuotaExceededError`<br>`Error: ... IndexedDB ...`<br>`Error: ... transaction ...` | Local storage quota exceeded or IndexedDB transaction aborted while persisting state. |
| `unknown` | Any other unrecognized exception | Unexpected runtime error. |

### Auto-retry policy

- **Auto-retried error codes**: Only envelopes with `lastErrorCode: "unknown"` or `lastErrorCode: "storage"` and `attempts < 3`.
  - *Rationale*: Transient errors such as disk contention, temporary storage quota exhaustion, or unclassified runtime anomalies may resolve on subsequent message processing.
- **Excluded from auto-retry**:
  - `bad_mac`: Ciphertext corruption or MAC failure is permanent; waiting cannot repair corrupted bits.
  - `replayed_or_old`: Repeated or expired ratchet counters cannot be decrypted by waiting.
  - `identity_changed`: Requires explicit user verification or acceptance of the new identity key.
  - `payload_invalid`: The decrypted payload violates structural schema rules and will fail every subsequent parse attempt.
- **Trigger**: Executed within the same per-peer mutex lock immediately after any successful decryption from sender $X$ (normal receive or manual retry).
- **Batch limit**: At most 20 envelopes per trigger, processed strictly in `receivedAt` ascending order.

### Ciphertext deletion policy

In accordance with Section 4 of `docs/threat-model.md`, when a message is marked deleted via `MessageStore.markDeleted(id)`:
1. All versions in the `versions` store have their `plaintext` wiped to `""`.
2. Any corresponding record in `failedEnvelopes` is permanently deleted (`deleteFailedEnvelope(id)`).
**Rule**: The raw ciphertext of a deleted message must not stay on the user's device.

## Edit, delete and retract (client side)

### Wire Formats

Message modification and revocation frames are defined in the Nullspace wire protocol:

- **Outgoing Client Frames** (built via `frontend/src/lib/protocol.ts`):
  - `EDIT`: `{ v: 1, type: "EDIT", message_id: UUID, ctype: 1 | 3, body: string }`
  - `DELETE`: `{ v: 1, type: "DELETE", message_id: UUID }`
  - `RETRACT`: `{ v: 1, type: "RETRACT", message_id: UUID }`
- **Incoming Server Frames**:
  - `EDIT`: `{ v: 1, type: "EDIT", message_id: UUID, version_no: number, ctype: 1 | 3, body: string, edited_at: ISO }` (pushed to recipient only; sender does not receive an echo)
  - `DELETE`: `{ v: 1, type: "DELETE", message_id: UUID, at: ISO-8601 UTC }` (pushed to both sender and recipient)
  - `RETRACT`: `{ v: 1, type: "RETRACT", message_id: UUID }` (pushed to both sender and recipient)
  - `DELIVERED`: `{ v: 1, type: "DELIVERED", message_id: UUID, delivered_at: ISO }`
  - `READ`: `{ v: 1, type: "READ", message_id: UUID, read_at: ISO }`

### Authority & Pre-conditions

- **Original Sender Only**: Only the author (`message.senderId === messenger.userId`) has authority to edit, delete, or retract a message. Attempts by the peer to modify a message fail validation locally (`not_sender`) and are rejected.
- **Pre-condition Validation (`canEdit`, `canDelete`, `canRetract`)**:
  - All three checks query local IndexedDB storage and enforce:
    1. Message must exist locally (`not_found`).
    2. Current user must be the sender (`not_sender`).
    3. Status cannot be `SENDING` or `FAILED` without server confirmation (`not_confirmed`).
    4. If already deleted (`deletedAt != null`), returns `deleted`.
    5. If already retracted (`retractedAt != null`), returns `retracted`.
  - Action-specific rules:
    - `canEdit`: The latest version's plaintext must decode to a `TEXT` payload (`not_text` if image/media); text must not be empty/whitespace (`empty`) and must differ from current text (`unchanged`).
    - `canDelete`: Message status must NOT be `READ` (`already_read` if read).
    - `canRetract`: Message status MUST be `READ` (`not_read` if unread or delivered).

### Lifecycle Invariants

1. **Edits Append New Versions**: An edit creates version $n + 1$ with action `EDIT` and never overwrites earlier versions. Plaintext history is preserved in local storage.
2. **Delete Erases Content Permanently**: Allowed only before recipient reads. Erases plaintext across all versions (`plaintext: ""`), sets `deletedAt`, purges any raw ciphertext envelope in `failedEnvelopes`, and leaves a tombstone.
3. **Retract Collapses Presentation**: Allowed only after recipient reads. Sets `retractedAt` timestamp, preserves existing plaintexts, and prevents any further edit or deletion.
4. **Tombstone Permanence**: Once deleted, subsequent `EDIT` frames are ignored. A retracted message can neither be edited nor deleted.
5. **Echo Ordering & Local-First Semantics**:
   - `sendEdit`: Local-first after write. Because the server pushes the `EDIT` frame only to the recipient, the sender stores the new version locally immediately upon successful socket transmission. Concurrent edits acquire the per-peer lock to compute sequential version numbers in send order.
   - `sendDelete` and `sendRetract`: Server-confirmed. The sender does not modify local records on socket send. Deletion and retraction take effect when the server echoes the `DELETE` or `RETRACT` frame back to both participants.
6. **Decryption Failures on EDIT**:
   - Inbound `EDIT` frames from peers are decrypted inside the per-peer lock.
   - If decryption or payload parsing fails, the error is classified via `classifyDecryptError(err)` and emitted as a `decryptFailed` event with `{ kind: "EDIT", messageId, versionNo, code }`.
   - In accordance with the security model, corrupted or failed edits are **never auto-retried** (subsequent valid edits continue normally).
7. **Orphan & Protocol Error Containment**:
   - `EDIT`, `DELETE`, or `RETRACT` frames received for unknown message IDs do not throw or corrupt local state; they emit `orphanEvent` with `{ kind, messageId }`.
   - Server `ERROR` frames lacking a `client_msg_id` correlate to connection-level or protocol errors and emit `protocolError` with `{ code, message }` without throwing.

## History reconciliation

Nullspace uses an end-to-end encrypted history reconciliation protocol to bring the client's local IndexedDB store into synchronization with the server after being offline, upon WebSocket reconnection, or following message-action orphans.

### Triggers

Reconciliation is triggered by the client in three situations:
1. **Conversation Open**: When the user opens or switches to a conversation.
2. **WebSocket Reconnect**: When the WebSocket connection transitions back to `OPEN` after a disconnection.
3. **Orphan Event Handling**: When an `orphanEvent` is raised (e.g. receiving a `DELETE`, `RETRACT`, or `EDIT` frame for a message not yet known locally).

### Reconciliation Algorithm

Reconciliation executes inside the per-peer mutex lock (`withPeerLock(peerId)`), ensuring strictly serialized state transitions with concurrent live WebSocket traffic. The sync runner retrieves server history using keyset pagination (`GET /conversations/{id}/messages?limit=50&before=<id>`) and processes the aggregated messages through the following stages:

1. **Lost ACK Repair**:
   - Outgoing messages sent immediately prior to disconnection may have a local `SENDING` record keyed by `clientMsgId`.
   - The engine checks server messages where `senderId === userId` and `clientMsgId` matches a local `SENDING` record.
   - It re-keys the temporary record to the server's canonical UUID via `confirmSent(clientMsgId, serverId, createdAt)`.

2. **Own-Message Recovery Limits & Placeholders**:
   - Because the Signal Protocol enforces strict forward secrecy and ratchets sending keys forward immediately upon encryption, sending keys are never stored. A client **cannot decrypt its own sent ciphertexts** if the local record was wiped or lost.
   - For server messages authored by this user that do not exist locally, the engine stores a placeholder `MessageRecord` with `decryptFailed: true` and `decryptErrorCode: "own_unavailable"`.
   - Any server tombstones (`DELETE`) or retractions (`RETRACT`) on own messages are applied directly to the placeholder.

3. **Global Chronological Ratchet Decryption**:
   - For peer-authored messages, missing versions (`CREATE` or `EDIT`) with non-empty ciphertext and null `erasedAt` are collected into a unified work list.
   - Messages already marked `deletedAt` locally, messages with existing `failedEnvelopes` (owned by `retryDecrypt`), or messages already marked `decryptFailed` (except `"own_unavailable"`) are excluded.
   - **Critical Ordering**: The work list is sorted globally across all messages by `(version.createdAt ASC, version.id ASC)`. Because the Signal Double Ratchet requires sequential decryption in the exact order the sender encrypted, all interleaved creates and edits across different conversations or threads must be decrypted chronologically.
   - Processing sequentially:
     - On successful decrypt: `CREATE` stores the base message and version 1; `EDIT` appends version $n$ and updates `currentVersion`.
     - On decrypt failure: `classifyDecryptError` categorizes the failure. A failed `CREATE` stores a `failedEnvelope`, marks the message `decryptFailed`, emits `decryptFailed`, and skips subsequent versions of that message. A failed `EDIT` emits `decryptFailed` with `{ kind: "EDIT", versionNo }` without storing the version.

4. **Merge by Version Number (Never by Time)**:
   - Edits are identified and merged strictly by `versionNo` ascending, never by timestamp.
   - Local clocks can drift or skew arbitrarily between peers; version sequences provide monotonic total ordering for each message's lifecycle.

5. **Tombstones & Retractions**:
   - Deletions: If any server version indicates `action === "DELETE"` or `erasedAt !== null`, `markDeleted` is called to erase plaintexts across all local versions and leave a tombstone.
   - Retractions: If any server version indicates `action === "RETRACT"`, `markRetracted` is called on the local record.

6. **Status Alignment**:
   - For own messages, server delivery and read receipts update local status monotonically:
     - `readAt !== null` -> `READ`
     - `deliveredAt !== null` or `status === "DELIVERED"` -> `DELIVERED`
     - Server `QUEUED` -> `QUEUED`, `SENT` -> `SENT`.
   - `setStatus` never moves status backward (e.g. `READ` is never downgraded to `DELIVERED`).

7. **Event Notification**:
   - The engine tracks all mutated message IDs and emits one `"update"` event per changed message, followed by a final `"synced"` event containing the `ReconcileResult` (`decrypted`, `tombstones`, `retracted`, `statusUpdates`, `failures`).

### Paging, Windows & Scalability Limits

- **Keyset Pagination**: Traversed backwards from newest to oldest using `limit` and `before`.
- **Sync Limits**: Routine background sync retrieves up to `MAX_ROUTINE_MESSAGES = 500`. Explicit deep syncs cap at `MAX_TOTAL_MESSAGES = 10,000`.
- **All-or-Nothing Safety**: If any page request fails (network error, HTTP 500, invalid JSON), the entire sync aborts cleanly returning `{ status: "skipped" }` without partially mutating the local store or corrupting the ratchet.
- **Future Delta Endpoint**: To eliminate linear keyset scanning over large histories, a future server enhancement should provide a `GET /conversations/{id}/messages/delta?since_version=...` endpoint returning only revisions modified since the client's last synchronized state (`historyState.lastSyncAt`).
