# Nullspace Database Schema

This document details the database architecture, entity relationships, integrity constraints, and cryptographic design invariants for Nullspace.

## Entity-Relationship Diagram

```mermaid
erDiagram
    users ||--o{ refresh_tokens : "issues"
    users ||--o{ prekeys : "publishes"
    users ||--o{ conversations : "participates_as_user_a"
    users ||--o{ conversations : "participates_as_user_b"
    users ||--o{ messages : "sends"
    users ||--o{ message_versions : "authors"
    users ||--o{ media : "uploads"
    conversations ||--o{ messages : "contains"
    conversations ||--o{ media : "scopes"
    messages ||--o{ message_versions : "tracks"
    messages ||--o{ media : "references"

    users {
        Uuid user_id PK
        String username UK "unique, min length 3"
        String password_hash
        String display_name
        LargeBinary identity_key "nullable, 33-byte Curve25519"
        Integer registration_id "nullable, 1..16380"
        DateTime created_at
    }

    refresh_tokens {
        Uuid jti PK
        Uuid user_id FK "CASCADE on delete"
        DateTime expires_at
        DateTime revoked_at "nullable"
        Uuid replaced_by_jti "nullable"
        DateTime created_at
    }

    prekeys {
        Uuid id PK
        Uuid user_id FK "CASCADE on delete"
        Enum kind "SIGNED | ONE_TIME"
        Integer key_id
        LargeBinary public_key "33-byte Curve25519"
        LargeBinary signature "nullable, 64-byte XEdDSA signature over the Curve25519 signed prekey"
        DateTime created_at
        DateTime consumed_at "nullable"
    }

    conversations {
        Uuid id PK
        Uuid user_a_id FK "CASCADE on delete, user_a_id < user_b_id"
        Uuid user_b_id FK "CASCADE on delete"
        Boolean verified_a "default false"
        Boolean verified_b "default false"
        DateTime created_at
    }

    messages {
        Uuid id PK
        Uuid conversation_id FK "CASCADE on delete"
        Uuid sender_id FK
        Uuid client_msg_id "idempotency key"
        Integer current_version "default 1"
        Enum status "SENT | QUEUED | DELIVERED | READ"
        DateTime created_at
        DateTime delivered_at "nullable"
        DateTime read_at "nullable"
    }

    message_versions {
        Uuid id PK
        Uuid message_id FK "CASCADE on delete"
        Integer version_no
        SmallInteger ctype "1 = Whisper, 3 = PreKey"
        LargeBinary ciphertext "Signal encrypted blob"
        Enum action "CREATE | EDIT | DELETE | RETRACT"
        Uuid actor_id FK
        DateTime created_at
        DateTime erased_at "nullable, tombstone timestamp"
    }

    media {
        Uuid id PK
        Uuid conversation_id FK "RESTRICT on delete, not null"
        Uuid message_id FK "SET NULL on delete, nullable"
        Uuid uploader_id FK
        Text storage_path
        String mime_type
        Integer size_bytes "0 < size <= 5242896 (5 MiB + 16 B tag)"
        LargeBinary sha256 "32-byte blob hash"
        DateTime created_at
        DateTime expires_at "nullable, indexed"
    }
```

---

## Integrity Constraints

| Constraint Name | Table | Type | Expression / Columns | Description / Purpose |
|---|---|---|---|---|
| `pk_users` | `users` | Primary Key | `user_id` | Unique UUID primary key. |
| `uq_users_username` | `users` | Unique | `username` | Unique username; usernames are stored lowercase, so uniqueness is effectively case-insensitive. |
| `ck_users_username_length` | `users` | Check | `length(username) >= 3` | Enforces minimum username length of 3 characters. |
| `pk_refresh_tokens` | `refresh_tokens` | Primary Key | `jti` | JWT ID unique identifier. |
| `fk_refresh_tokens_user_id_users` | `refresh_tokens` | Foreign Key | `user_id -> users.user_id` | Cascades deletion when user account is deleted. |
| `pk_prekeys` | `prekeys` | Primary Key | `id` | Unique prekey identifier. |
| `fk_prekeys_user_id_users` | `prekeys` | Foreign Key | `user_id -> users.user_id` | Cascades deletion when owner user account is deleted. |
| `uq_prekeys_user_id_kind_key_id` | `prekeys` | Unique | `(user_id, kind, key_id)` | Prevents duplicate key IDs per kind for a user. |
| `ck_prekeys_signature_rule` | `prekeys` | Check | `(kind = 'SIGNED' AND signature IS NOT NULL) OR (kind = 'ONE_TIME' AND signature IS NULL)` | Signed prekeys must have a cryptographic signature; one-time keys must not. |
| `pk_conversations` | `conversations` | Primary Key | `id` | Unique conversation identifier. |
| `fk_conversations_user_a_id_users` | `conversations` | Foreign Key | `user_a_id -> users.user_id` | Cascades deletion when participant A is deleted. |
| `fk_conversations_user_b_id_users` | `conversations` | Foreign Key | `user_b_id -> users.user_id` | Cascades deletion when participant B is deleted. |
| `ck_conversations_ordered_pair` | `conversations` | Check | `user_a_id < user_b_id` | Canonical pair sorting invariant. Eliminates duplicate conversation channels. |
| `uq_conversations_user_a_id_user_b_id` | `conversations` | Unique | `(user_a_id, user_b_id)` | Enforces exactly one conversation per pair of users. |
| `pk_messages` | `messages` | Primary Key | `id` | Unique message identifier. |
| `fk_messages_conversation_id_conversations` | `messages` | Foreign Key | `conversation_id -> conversations.id` | Cascades deletion when conversation is removed. |
| `fk_messages_sender_id_users` | `messages` | Foreign Key | `sender_id -> users.user_id` | Sender reference. |
| `uq_messages_sender_id_client_msg_id` | `messages` | Unique | `(sender_id, client_msg_id)` | Client-generated message UUID ensures idempotent transmission and retries. |
| `ck_messages_message_status` | `messages` | Check | `status IN ('SENT', 'QUEUED', 'DELIVERED', 'READ')` | Persisted message lifecycle state; `READ` added in P5.1. |
| `pk_message_versions` | `message_versions` | Primary Key | `id` | Unique version identifier. |
| `fk_message_versions_message_id_messages` | `message_versions` | Foreign Key | `message_id -> messages.id` | Cascades deletion when parent message is removed. |
| `fk_message_versions_actor_id_users` | `message_versions` | Foreign Key | `actor_id -> users.user_id` | Actor who performed the create/edit/delete/retract action. |
| `ck_message_versions_ctype_values` | `message_versions` | Check | `ctype IN (1, 3)` | Ciphertext type: `1` (`WhisperMessage` ratchet) or `3` (`PreKeyWhisperMessage` handshake). |
| `uq_message_versions_message_id_version_no` | `message_versions` | Unique | `(message_id, version_no)` | Monotonically ascending version sequence per message. |
| `pk_media` | `media` | Primary Key | `id` | Unique media identifier. |
| `fk_media_conversation_id_conversations` | `media` | Foreign Key | `conversation_id -> conversations.id` | Non-null restrictive FK (`ON DELETE RESTRICT`) scoping media access to conversation participants and preventing silent blob orphaning. |
| `fk_media_message_id_messages` | `media` | Foreign Key | `message_id -> messages.id` | Nullable FK; sets to `NULL` on message deletion (`ON DELETE SET NULL`). |
| `fk_media_uploader_id_users` | `media` | Foreign Key | `uploader_id -> users.user_id` | Account that uploaded the encrypted blob. |
| `ck_media_size_range` | `media` | Check | `0 < size_bytes AND size_bytes <= 5242896` | Encrypted attachment size limit (`> 0` and `<= 5 MiB + 16-byte AES-GCM authentication tag`). |
| `ck_media_sha256_length` | `media` | Check | `length(sha256) = 32` | Binary SHA-256 digest of ciphertext blob must be exactly 32 bytes. |
| `ix_media_conversation_id` | `media` | Index | `conversation_id` | Supports conversation-scoped media lookups. |
| `ix_media_expires_at` | `media` | Index | `expires_at` | Supports bounded hourly expiry cleanup queries. |

---

## Design Rules

### 1. Ciphertext Only
The Nullspace backend operates under a strict zero-knowledge confidentiality model:
- Every column holding message payloads or cryptographic keys (`message_versions.ciphertext`, `prekeys.public_key`, `prekeys.signature`, `users.identity_key`, `media.sha256`) uses `LargeBinary` (`BYTEA` on PostgreSQL, `BLOB` on SQLite).
- Plaintext columns (such as `body`, `content`, or `text`) are forbidden in `messages` and `message_versions`. The only textual / enum columns permitted in messaging tables are metadata columns (`status` and `action`).
- Within the `messages`, `message_versions`, and `media` tables, the only permitted non-enum text columns are `media.storage_path` (a server-generated canonical `<uuid>.bin` relative filename, never client-supplied) and `media.mime_type` (metadata fixed to `application/octet-stream` by the P6.2 media relay).
- This invariant is enforced by an automated reflection test in `backend/tests/test_schema.py:test_no_plaintext_columns`.

### 2. Ordered Pair Invariant (`ordered_pair`)
Every direct conversation between two users is governed by `user_a_id < user_b_id`:
- The application guarantees lexicographical sorting of user UUIDs prior to database lookup or creation (`ua, ub = sorted([user1_id, user2_id])`).
- The database enforces `CheckConstraint("user_a_id < user_b_id", name="ordered_pair")` and `UniqueConstraint("user_a_id", "user_b_id")`.
- This ensures exactly one conversation row exists between any two users, eliminating race conditions when two users attempt to start a conversation concurrently.
- Key verification flags are tracked directionally: `verified_a` indicates user A has verified user B's safety number; `verified_b` indicates user B has verified user A's safety number.

### 3. Tombstones and `erased_at`
Nullspace models message lifecycle transitions across four explicit actions (`CREATE`, `EDIT`, `DELETE`, `RETRACT`):
- **Delete Before Read (`DELETE`)**: If the sender deletes a message before the recipient has marked it as read (`read_at IS NULL`), the ciphertext is permanently purged and replaced with empty bytes (`b""`), `erased_at` is set to the current timestamp, and the action is recorded as `DELETE`. The server stores no remaining message data.
- **Retract After Read (`RETRACT`)**: If the sender retracts a message after it has already been delivered and read (`read_at IS NOT NULL`), the server keeps the ciphertext so that both participants can still open the retracted message; retraction means taken back but still visible, unlike DELETE before read, which purges it.
- **Read Timestamp Invariant (P5.1)**: `status = 'READ'` is persisted with a non-null UTC `read_at` and non-null `delivered_at` (populated only if previously `NULL`; existing `delivered_at` is preserved). New `READ` transitions guarantee `read_at >= delivered_at` even under concurrent `DELIVERED` receipts. `read_at` is never overwritten once set, and `unread_count` counts incoming messages where `read_at IS NULL`.
- **Migration & Downgrade Safety (P5.1, revision `c4a8e2f91d05`)**: Coordinate schema migrations with application deployment. On PostgreSQL, downgrade acquires `ACCESS EXCLUSIVE` lock before checking for `READ` rows and fails closed without DDL if any exist. On SQLite, batch table recreation disables `PRAGMA foreign_keys` outside the transaction, validates `PRAGMA foreign_key_check`, and restores enforcement; because SQLite DDL rebuilds are not fully atomic across process crashes or power loss, back up SQLite databases before migrating and never silently `alembic stamp` past an interrupted migration. Offline `--sql` generation is supported on PostgreSQL (downgrade emits an executable `LOCK TABLE` + PL/pgSQL `READ`-row guard) and explicitly rejected on SQLite because batch table reflection requires a live connection.

### 4. Why `identity_key` Lives on `users`
The Curve25519 identity key (`0x05` prefix, 33 bytes raw) is stored directly on `users`:
- **Long-term vs Ephemeral Keys**: One-time prekeys are consumed on session initiation, and signed prekeys are rotated periodically. In contrast, the identity key is the user's permanent cryptographic identity.
- **Out-of-band Verification**: Trust On First Use (TOFU), safety number computation (5200 iterations of SHA-512 via libsignal's `FingerprintGenerator`), and key change alerts require direct access to the stable identity public key.

### 5. Key Directory and Prekey Lifecycle
The `prekeys` table models published public keys for Double Ratchet / X3DH session establishment:
- **Relationship**: Prekeys belong to `users` via `user_id` foreign key with `ON DELETE CASCADE`.
- **Key Kinds**: `SIGNED` (medium-term signed prekey with 64-byte XEdDSA signature) and `ONE_TIME` (ephemeral prekey, `signature` must be NULL, enforced by `ck_prekeys_signature_rule`).
- **Atomic Consumption**: When peers request a prekey bundle (`GET /keys/bundle/{user_id}`), at most one unconsumed one-time prekey (`consumed_at IS NULL`) is atomically marked consumed (`consumed_at = now`) via conditional update with optimistic concurrency control. Once consumed, an OTPK is never offered again.
- **Re-registration**: When a user uploads a bundle with a new identity key, the server treats it as re-registration and purges all existing unconsumed one-time prekeys, preventing stale prekeys from being paired with the new identity.

### 6. Encrypted Media Storage, Expiry, and Migration Rules (P6.2)
- **Opaque Ciphertext Relay**: `media` stores metadata only (`id`, `conversation_id`, `message_id`, `uploader_id`, `storage_path`, `mime_type`, `size_bytes`, `sha256`, `created_at`, `expires_at`). Encrypted bytes live on disk in `MEDIA_DIR/<media_id>.bin` with `mime_type = "application/octet-stream"` and up to `5242896` bytes (`5 MiB + 16-byte` AES-GCM tag). Original image MIME type, key, and IV stay inside the Signal message.
- **What the Server Knows and Cannot Prove**: The server cannot prove uploaded bytes are encrypted (a malicious client could upload plaintext bytes), `sha256` alone does not establish authenticity, and metadata (`size_bytes`, `uploader_id`, `conversation_id`, `created_at`, `expires_at`) remains visible to the server.
- **Expiry & Non-Atomic Persistence**: Proposed default TTL is `168` hours (7 days) with hourly cleanup (`3600` s) using keyset pagination and PostgreSQL `FOR UPDATE SKIP LOCKED`. Expiry removes live server copies only (not client/backup copies), and already-authorized open downloads may complete. Filesystem and DB operations are not jointly atomic: uncertain commit outcomes preserve the blob as a recoverable orphan rather than risking deletion of a committed row's file.
- **Migration & Downgrade Restrictions**: Upgrading to revision `b7c4e91f2a30` runs preflight checks before DDL and fails closed if any legacy `media` row has `message_id IS NULL`, a missing message/conversation, an ambiguous association, or an `uploader_id` who is not a participant. Downgrading drops `media.conversation_id` and fails closed before DDL without deleting or reassigning data if any row has `message_id IS NULL` (preventing irreversible loss of its only conversation association), references a missing message/conversation, has `media.conversation_id` differing from its linked `messages.conversation_id`, has an `uploader_id` who is not a participant in the associated conversation, or has `size_bytes > 5242880`.
