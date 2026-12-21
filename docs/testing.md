# Cryptographic Test Suite & Verification Matrix

This document catalogs every cryptographic test file in Nullspace (`frontend/src/crypto/`), detailing the scope, invariants, and cryptographic guarantees verified by each test suite.

## Test Environment & Execution

All cryptographic operations execute in standard TypeScript and browser WebCrypto APIs (`globalThis.crypto.subtle`) without native Node crypto polyfills (per ADR-001). Vitest executes tests with `fake-indexeddb` to simulate isolated browser IndexedDB storage per user.

### Running Tests

```bash
cd frontend
npm run lint         # ESLint check for style, undefined variables, and TypeScript rules
npm run typecheck    # Strict TypeScript compile check (tsc -b --noEmit)
npm test             # Vitest test suite execution across all test files
```

To run a single crypto test suite:

```bash
cd frontend
npx vitest run src/crypto/verificationFlows.test.ts
```

---

## Coverage Map (Core Crypto Guarantees)

| Case | Test File | Test Title(s) | What It Proves |
|---|---|---|---|
| 1. Encrypt/decrypt round trip between two users | `frontend/src/crypto/session.test.ts` | `"a. First message: alice has no session with bob; alice.encrypt produces type 3; bob.decrypt returns the plaintext"`, `"b. Reply: bob.encrypt to alice produces a message alice.decrypt returns correctly; after the exchange, alice's next message to bob is type 1"` | Two-user X3DH session initiation (`type: 3`) and Double Ratchet bidirectional reply (`type: 1`) decrypting exact plaintexts. Also covered end-to-end with `SecureMessenger` and `MessageStore` in `frontend/src/crypto/secureMessaging.test.ts` (`"a. Round trip: ..."`). |
| 2. Session survives a reload | `frontend/src/crypto/session.test.ts` | `"e. Persistence: create a NEW IndexedDBSignalStore and SessionManager for bob with the same userId; it decrypts the next type 1 message from alice without any new bundle fetch (assert fetchBundle was not called)"` | Closing and reopening `IndexedDBSignalStore` with a fresh `SessionManager` decrypts subsequent ratcheted `type: 1` messages without calling `fetchBundle`. |
| 3. One-time prekey replenishment below 20 (batch of 100) | `frontend/src/crypto/prekeyMaintenance.test.ts` | `"b. Count 19: exactly 100 new prekeys are generated and uploaded; the new ids continue after the previous counter; nothing private is in any request body"` | Dropping to 19 unconsumed prekeys triggers generation and upload of 100 monotonic prekeys (`101..200`, count `119`) with no private keys in requests. Also exercised by `keyPublisher.test.ts` (`"g. After 85..."`) and `prekeySoak.test.ts` (`"1. 200 iterations..."`, `"2. Burst case..."`). |
| 4. Out-of-order and skipped messages | `frontend/src/crypto/decryptFailures.test.ts` | `"a. Out of order inside an established session: 8 messages delivered in order 3,1,4,2,8,5,7,6 all decrypt without failure"`, `"b. Two prekey messages swapped: m2 delivered before m1; both decrypt"`, `"b2. Skipped message arriving much later: buffered early message decrypts after subsequent messages and multiple DH ratchet turns"` | Handles out-of-order `type: 1` and swapped `type: 3` envelopes, and proves a skipped early message arriving after 13+ subsequent messages and multiple DH ratchet turns still decrypts cleanly. |

---

## Crypto Test Suite Matrix

| Test File | Task ID | Primary Modules Under Test | What It Proves |
|---|---|---|---|
| `frontend/src/crypto/IndexedDBSignalStore.test.ts` | P3.1 | `IndexedDBSignalStore.ts`, `keys.ts` | **IndexedDB Signal protocol storage & key helpers**: CRUD operations across all 5 object stores (`identity`, `trustedIdentities`, `preKeys`, `signedPreKeys`, `sessions`); binary `ArrayBuffer` storage without base64/JSON overhead; persistence across reloads (same `userId`, fresh store instance); strict database isolation between different `userId`s; identity change detection via `identityChanged()` without mutating stored keys; database wiping on logout; and key generation helpers (`ensureIdentity`, `generateSignedPreKey`, `generateOneTimePreKeys`, `buildPreKeyBundle`). |
| `frontend/src/crypto/provision.test.ts` | P3.2 | `provision.ts`, `bundle.ts` | **Key provisioning on initial login & prekey bundle validation**: First-login provisioning generating identity keys, signed prekey 1, and pool of 100 one-time prekeys; idempotent subsequent calls preserving keys; replenishment of depleted one-time prekeys back to 100; Curve25519/Ed25519 signature verification of signed prekey; strict exclusion of private keys from public bundles and JSON serialization; prekey bundle validation (`validatePreKeyBundle`); and compliance with `docs/schemas/prekey-bundle.schema.json` draft 2020-12 via Ajv. |
| `frontend/src/crypto/session.test.ts` | P3.5 | `session.ts`, `bundleProvider.ts` | **X3DH session establishment & Double Ratchet messaging**: Initiation of X3DH sessions yielding type 3 `PreKeyWhisperMessage` envelopes; recipient decryption and ratchet replies transitioning subsequent messages to type 1 `WhisperMessage`; consumption and deletion of one-time prekeys; fallback session setup when one-time prekeys are exhausted (signed prekey only); Double Ratchet session persistence across simulated page reloads; outgoing identity key change rejection (`IdentityChangedError`); Unicode and emoji message encryption/decryption; and `HttpBundleProvider` network fetching, authentication headers, and error handling (404, invalid body, network failure). |
| `frontend/src/crypto/spike.test.ts` | P0.8 / P4.5 | `spike.ts` | **End-to-end Signal protocol integration & spike demonstrations**: Basic Signal protocol handshake and decryption of `'hello'`; 2-way persistent ratchet exchange across persistent `IndexedDBSignalStore` instances; and key change simulation verifying that a peer re-provisioning allows decryption while updating verification status to "Key changed". |
| `frontend/src/crypto/safetyNumber.test.ts` | P4.1 | `safetyNumber.ts` | **60-digit safety number computation & verification**: Generation of 60-digit safety numbers using libsignal `FingerprintGenerator` configured with 5200 SHA-512 iterations (`FINGERPRINT_ITERATIONS = 5200`); formatting into 12 groups of 5 digits; deterministic reproducibility across multiple runs; detection of mismatched identity keys; graceful `null` handling when remote identity key is absent; whitespace-tolerant equality checking via `safetyNumbersMatch`; and symmetry invariance regardless of alphabetical user ID ordering (`alice`/`bob` vs `zed`/`amy`). |
| `frontend/src/crypto/verification.test.ts` | P4.3 | `verification.ts` | **Verification state machine & persistent trust store**: Local trust storage in per-user IndexedDB database (`nullspace-trust-${userId}`); Trust-on-first-use (`recordFirstUse`) establishing `UNVERIFIED` state; manual verification (`markVerified`) transitioning `UNVERIFIED -> VERIFIED` and setting `verifiedAt` timestamp; rejection of `markVerified` on unknown peers; `observeIdentity` preserving state on matching keys; `observeIdentity` transitioning `VERIFIED -> KEY_CHANGED` and `UNVERIFIED -> KEY_CHANGED` on key mismatches while preserving `previousIdentityKey` and setting `changedAt`; `markVerified` from `KEY_CHANGED` transitioning back to `VERIFIED` and clearing previous key metadata; store persistence and user isolation; integration with `SessionManager` via `attachVerification`; and UI status badges and colors via `stateLabel`. |
| `frontend/src/crypto/keyChange.test.ts` | P4.5 | `prekeyMessage.ts`, `session.ts`, `verification.ts` | **Key change detection, delivery policy, & accept flow**: Binary parsing of sender identity public key from raw type 3 protobuf messages via `extractIdentityKeyFromPreKeyMessage` and rejection of malformed envelopes; incoming key change policy (decrypt and deliver message, update VerificationStore to `KEY_CHANGED`, accept key in Signal store, emit single incoming `KeyChangeEvent`); outgoing key change policy (throw `IdentityChangedError`, update VerificationStore to `KEY_CHANGED`, retain old key in Signal store, emit single outgoing `KeyChangeEvent`); `acceptNewIdentity` resetting sessions and allowing resumed communication while keeping `KEY_CHANGED` until user re-verifies; zero false positive events during 20 back-and-forth messages; and idempotency when repeated prekey messages arrive with the same changed key. |
| `frontend/src/crypto/verificationFlows.test.ts` | P4.8 | `session.ts`, `verification.ts`, `safetyNumber.ts`, `IndexedDBSignalStore.ts` | **Complete end-to-end verification lifecycle scenarios**: Multi-party integration exercising the three core verification flows without mocks: (1) `UNVERIFIED -> VERIFIED` after two users exchange messages, compute identical 60-digit safety numbers, and mark verified; (2) `VERIFIED -> KEY_CHANGED` when a peer re-provisions and sends a prekey message, proving message delivery, exactly one `KeyChangeEvent`, and that `attachVerification`'s `onKeyChanged` callback delivers both the event and the updated `TrustRecord` (powering the in-app banner warning); (3) `KEY_CHANGED -> VERIFIED` after `acceptNewIdentity` clears old ratchets, re-establishes encrypted communication, proves new safety numbers match between peers (and differ from pre-change safety numbers), and `markVerified` restores trusted `VERIFIED` status. |
| `frontend/src/crypto/prekeyMaintenance.test.ts` | P3.4 | `prekeyMaintenance.ts`, `provision.ts`, `IndexedDBSignalStore.ts`, `session.ts`, `bundleProvider.ts` | **Prekey replenishment & signed prekey rotation**: No-op when server count is 100; replenishment of 100 monotonic prekeys when count drops to 19 with zero private key bytes in requests; 200-iteration soak test; ID reuse regression after clearing local prekeys; HTTP 409 conflict `+1000` counter skip and second-409 failure; crash-safe counter advance before PUT; `GET /keys/count` network failure skipping without mutating state; 7-day signed prekey rotation schedule (`+6d23h` vs `+7d`), retention of previous signed prekey for late prekey messages, and pruning of two-rotations-old keys; failed rotation upload key reuse; 5-call single-flight deduplication; and `provisionKeys` ID continuity after local prekey deletion. |
| `frontend/src/crypto/prekeySoak.test.ts` | P3.10 | `prekeyMaintenance.ts`, `provision.ts`, `IndexedDBSignalStore.ts`, `session.ts` | **Prekey replenishment soak & late decryption (`FakeKeyServer`)**: 200 iterations of session-style single-key consume (`fetchBundle`) followed by `maintainPrekeys` (never exhausted, count `>= 20` after maintenance, `>= 2` replenishments, zero duplicate key IDs); 200-consume burst soak maintaining only every 10th consume; and verification that all consumed prekey IDs retain their local private keys so late `type: 3` first messages encrypted with pre-replenishment bundles still decrypt after replenishment. |
| `frontend/src/crypto/keyPublisher.test.ts` | P3.6 | `keyPublisher.ts`, `provision.ts`, `prekeyMaintenance.ts`, `IndexedDBSignalStore.ts`, `session.ts` | **Login key publishing (`ensureKeysPublished`)**: Fresh user full bundle PUT and no-op repeat calls; recovery upload when server `signed_prekey_id` is `null` despite existing local keys; `skipped` on `/keys/count` network failure and `failed` on HTTP 500 without throwing; absence of private key material in serialized requests; top-up after 85 consumed keys without 409 conflicts; and re-registration after local wipe (`identity_changed: true`) allowing new peer sessions. |
| `frontend/src/crypto/secureMessaging.test.ts` | P3.6 | `secureMessaging.ts`, `messagePayload.ts`, `session.ts`, `messageStore.ts`, `media.ts` | **Secure messaging engine (`SecureMessenger`)**: Full send/ACK/deliver round trip; wire privacy check (no plaintext or base64 plaintext in recorded frames, `ctype: 3` to `1` transition, unique ciphertexts); 20 alternating messages; 10 concurrent `Promise.all` sends preserving order; duplicate frame replay protection calling `decrypt` once; corrupted ciphertext containment (`decryptFailed: true`, subsequent message recovers); Unicode/emoji, 10,000-char text, and `IMAGE` payload round trips; `IdentityChangedError` blocking send and marking `FAILED`; `ERROR`/duplicate `ACK`/control frame handling; listener unsubscribe and error isolation; strict `MessagePayload` validation; and reload persistence via fresh `MessageStore`. |
| `frontend/src/crypto/secureMessaging.hardening.test.ts` | P3.6 | `secureMessaging.ts`, `messagePayload.ts`, `messageStore.ts` | **Secure messaging concurrency & error hardening**: Marking outgoing messages `FAILED` and rethrowing when socket `send()` throws; serializing cross-tab decrypts for the same peer via `navigator.locks` (`nullspace-peer-${userId}-${peerId}`); and preserving an already-stored message from another tab when a racing tab's decrypt fails. |
| `frontend/src/crypto/localOrdering.test.ts` | P3.6 | `secureMessaging.ts`, `messageStore.ts` | **Monotonic local message ordering**: Preserving exact send order with unique microsecond-precision timestamps when the clock is frozen at a single instant or jumps backwards. |
| `frontend/src/crypto/decryptFailures.test.ts` | P3.8 | `decryptErrors.ts`, `secureMessaging.ts`, `messagePayload.ts`, `session.ts`, `messageStore.ts` | **Out-of-order, skipped, duplicate & decrypt-failure recovery**: 8 out-of-order `type: 1` messages (`3,1,4,2,8,5,7,6`); swapped `type: 3` prekey messages; late arrival of an early skipped message across 13+ messages and multiple DH ratchet turns; 3x replay calling `decrypt` once; corrupted ciphertext (`bad_mac` + `failedEnvelopes` persistence and attempt tracking); `no_session` on `type: 1` without session; manual `retryDecrypt` recovery and `not_found`/already-decrypted cleanup; auto-retry of up to 3 attempts for eligible `unknown` failures while skipping `bad_mac`; `markDeleted` purging `failedEnvelopes`; storage crash containment emitting `code: "storage"`; `listFailed` oldest-first filtering; and `classifyDecryptError` across all 7 error codes. |
| `frontend/src/crypto/messageActions.test.ts` | P5.2 | `secureMessaging.ts`, `messagePayload.ts`, `session.ts`, `messageStore.ts` | **Encrypted edits, deletes, and retracts**: Multi-version edit round trips with wire privacy; `canEdit` validation (`not_sender`, `not_confirmed`, `deleted`, `not_text`, `empty`, `unchanged`); 5 concurrent edits producing sequential versions `2..6`; send failure containment; corrupted `EDIT` containment (`decryptFailed` with `kind: "EDIT"`); `EDIT` replay protection and version gap storage (`[1,2,4]`); server-authoritative `DELETE` (before read, rejecting `already_read`, purging plaintext & `failedEnvelopes`) and `RETRACT` (after read, retaining plaintexts, rejecting `not_read`); tombstone precedence rules; `orphanEvent` for unknown IDs; monotonic `DELIVERED`/`READ` status frames; ignoring self-reflected `EDIT`s; `protocolError` on frames without IDs; and reload persistence. |
| `frontend/src/crypto/protocolRefinements.test.ts` | P5.2 | `lib/protocol.ts`, `secureMessaging.ts`, `messagePayload.ts`, `messageStore.ts` | **Protocol frame refinements & server timestamps**: Validation of `ACK` (`created_at`), `DELETE`/`RETRACT` (`at`), and `ERROR` (`message_id`) wire shapes and rejection of legacy/malformed frames; adopting server `created_at` from `ACK` and `at` from `DELETE`/`RETRACT`; and routing `ERROR` frames with `message_id` to `actionRejected` vs `client_msg_id` to `FAILED` vs generic `protocolError`. |
| `frontend/src/crypto/historySync.test.ts` | P5.7 | `historySync.ts`, `secureMessaging.ts`, `messagePayload.ts`, `session.ts`, `messageStore.ts` | **Offline history sync & reconciliation**: Decrypting offline edits (`1,2,3`) in chronological order; interleaved edits with healthy subsequent live ratchet; offline tombstones without decrypting and offline retractions; idempotent re-sync with zero extra decrypts; filling partial local version gaps; `own_unavailable` placeholders after local data wipe; lost `ACK` repair by `clientMsgId`; monotonic `READ`/`DELIVERED` status updates; keyset paging (`before=<id>`, `maxPages: 2`, single-flight deduplication); all-or-nothing abort (`status: "skipped"`) on network/500/invalid JSON/malformed page; timestamp normalization equivalence; corrupted `CREATE`/`EDIT` containment; orphan `DELETE` repair; and concurrent live frame + sync locking without double decrypt or deadlock. |
| `frontend/src/crypto/reconcileHardening.test.ts` | P5.7 | `lib/history.ts`, `secureMessaging.ts`, `messageStore.ts` | **History timestamp precision & status counting**: `normalizeTimestamp` 6-digit microsecond preservation/truncation, timezone offset conversion to UTC, and lexicographic ordering within the same millisecond; and `reconcileHistory` counting only real status changes (`statusUpdates: 1`, then `0` on idempotent repeat). |
| `frontend/src/crypto/registrationId.test.ts` | P3.1 / P3.2 | `keys.ts`, `provision.ts`, `IndexedDBSignalStore.ts`, `prekeyMaintenance.ts` | **Registration ID server-range enforcement (`1..16380`)**: Redrawing out-of-range libsignal registration IDs (`0`, `16381..16383`) in `ensureIdentity` and `provisionKeys`, repairing an already-stored unusable registration ID while preserving the identity key, and keeping valid IDs intact. |
| `frontend/src/crypto/media.test.ts` | P6.1 | `media.ts` | **Client-side AES-GCM media encryption & validation**: Byte-exact round trips for PNG/JPEG covering `0..255`; fresh 256-bit key and 96-bit IV per call with `ciphertext.length = plaintext.length + 16`; independent SHA-256 verification; pre-decrypt `MediaIntegrityError` on tampered hash/bytes without calling `crypto.subtle.decrypt` and `MediaDecryptError` on wrong key/IV; `MAX_MEDIA_BYTES` limit, empty rejection, MIME allowlist, and magic-byte validation; `uploadMedia` FormData isolation (no key/IV/plaintext) and 413/403 error mapping; strict `buildMediaPayload`/`parseMediaPayload` checks; and 20 parallel encryptions generating distinct IVs. |
| `frontend/src/crypto/chatExport.test.ts` | P7.5 / P7.6 | `chatExport.ts`, `messagePayload.ts`, `media.ts`, `secureMessaging.ts`, `messageStore.ts` | **Passphrase-encrypted chat export & import**: Multi-conversation round trip with edits, tombstones, retractions, media, and Unicode; authenticated AES-GCM header tampering, wrong-passphrase, and KDF downgrade rejection; zero network calls; fresh salt/IV per export; NFKC passphrase validation; wrong-account rejection (`wrong_account`); idempotent merge; deletion-wins merge priority; read-only `imported` flag enforcement in `canEdit`/`canDelete`/`canRetract`; malformed payload rejection; exclusion of `SENDING`/`FAILED`/`decryptFailed` records and source-audit verifying no Signal store import; `maxFileBytes` cap and 1,500-message scale test; `nothing_to_export` error; `triggerBrowserDownload` cleanup; and 450-message export pagination. |
| `frontend/src/store/messageStore.test.ts` | P3.7 | `messageStore.ts` | **Persistent IndexedDB message store**: Persistence across store reloads; idempotent `wipe()`; strict cross-user database isolation; atomic `addVersion` idempotency across 50 parallel calls; version ordering (`3,1,2 -> 1,2,3`); 120-message cursor pagination across 3 pages with tied timestamps; conversation filtering; monotonic `setStatus` (`FAILED` only from `SENDING`); transactional `confirmSent` rekeying and early-arrival merging; `markDeleted` plaintext erasure (including late versions); `markRetracted` plaintext retention; history state, `getLatestMessage`, and `countMessages`; 10,000-char Unicode/emoji round trip; and `markDecryptFailed`. |
| `frontend/src/store/messageStoreMigration.test.ts` | P3.8 | `messageStore.ts` | **MessageStore v1 -> v2 schema migration & `failedEnvelopes` CRUD**: Opening a hand-crafted v1 database, upgrading cleanly to v2 while preserving existing `messages`, `versions`, and `meta` rows, and verifying `failedEnvelopes` CRUD, filtering, ordering, `incrementFailedAttempts`, `deleteFailedEnvelope`, and `markDeleted` cleanup. |

---

## Detailed Suite Summaries

### 1. `IndexedDBSignalStore.test.ts`
Tests the IndexedDB implementation of libsignal's `StorageType`.
- Verifies storage, loading, and deletion for identity keys, registration IDs, prekeys, signed prekeys, sessions, and trusted identity records.
- Simulates page refresh by opening new store instances on the same database name.
- Verifies database sandboxing: writes by user A never leak to user B.
- Verifies TOFU behavior in `isTrustedIdentity` and mismatch detection in `identityChanged`.
- Verifies database destruction via `wipe()`.
- Validates key generation helper functions (`keys.ts`).

### 2. `provision.test.ts`
Tests client key provisioning on initial registration or login.
- Verifies creation of identity key pair, signed prekey, and batch of 100 one-time prekeys.
- Verifies idempotency: calling provisioning repeatedly for an existing user reuses existing identity and signed prekey.
- Verifies one-time prekey replenishment: when store prekey count drops (e.g. after consumption), subsequent provisioning generates only enough prekeys to restore the pool to 100.
- Verifies cryptographic validity of the signed prekey signature against the identity public key.
- Asserts that private keys never enter public bundle objects or serialized JSON.
- Validates prekey bundles against JSON Schema draft 2020-12 using Ajv.

### 3. `session.test.ts`
Tests `SessionManager` and Double Ratchet session setup via X3DH.
- Verifies that initial message from Alice to Bob produces type 3 `PreKeyWhisperMessage` and decrypts successfully.
- Verifies that Bob's reply encrypts as type 1 `WhisperMessage` or type 3, and subsequent messages ratchet with type 1 envelopes.
- Verifies one-time prekey consumption: Bob's store removes the consumed prekey, reducing store count from 100 to 99.
- Verifies session establishment succeeds even when prekey bundles contain no one-time prekeys (signed prekey fallback).
- Verifies session persistence: creating a new `SessionManager` on the same user store decrypts subsequent messages without refetching prekey bundles.
- Verifies `IdentityChangedError` on outbound session creation when the recipient's bundle identity key differs from the trusted key.
- Verifies round-trip encryption of multi-byte UTF-8 strings and emojis (`'नमस्ते 🔐'`).
- Tests `HttpBundleProvider` network fetching, authentication headers, 404 handling, and malformed body detection.

### 4. `spike.test.ts`
Validates end-to-end flows against the spike demonstration code.
- Verifies basic in-memory libsignal spike flow (`runSpike`).
- Verifies persistent 2-way ratchet spike flow (`runPersistentSpike`).
- Verifies key change spike flow (`runKeyChangeSpike`), confirming Alice decrypts Bob's message after re-provisioning while Alice's verification status changes to "Key changed".

### 5. `safetyNumber.test.ts`
Tests safety number generation and comparison.
- Generates 60-digit fingerprints with 5200 iterations of SHA-512 via `FingerprintGenerator`.
- Validates formatting into 12 groups of 5 digits separated by spaces.
- Asserts deterministic generation (calling twice produces identical output).
- Validates mismatch detection when remote identity keys differ.
- Validates `safetyNumbersMatch` handling of whitespace and differing strings.
- Verifies symmetry invariant: safety numbers match regardless of which user ID is lexicographically first.
- Asserts `FINGERPRINT_ITERATIONS === 5200`.

### 6. `verification.test.ts`
Tests `VerificationStore`, state transitions, and session wiring.
- Tests `recordFirstUse` TOFU semantics.
- Tests `markVerified` transition from `UNVERIFIED` to `VERIFIED` and setting `verifiedAt`.
- Tests `observeIdentity` preserving state on identical keys.
- Tests `observeIdentity` transitioning `VERIFIED -> KEY_CHANGED` and `UNVERIFIED -> KEY_CHANGED` on mismatched keys, storing `previousIdentityKey` and `changedAt`.
- Tests `markVerified` from `KEY_CHANGED` transitioning back to `VERIFIED` and clearing previous key metadata.
- Tests store persistence and multi-user isolation in IndexedDB.
- Tests `attachVerification` integration with `SessionManager`.
- Tests `stateLabel` badge texts and colors ("Unverified" / amber, "Verified" / green, "Key changed" / red).

### 7. `keyChange.test.ts`
Tests key change handling policies and event emission.
- Tests `extractIdentityKeyFromPreKeyMessage` extracting sender identity key from raw type 3 envelopes.
- Tests incoming key change: Bob re-provisions and sends prekey message; Alice decrypts message; Alice's store records `KEY_CHANGED`; Alice's Signal store accepts key; exactly one incoming `KeyChangeEvent` is emitted.
- Tests outgoing key change: Alice attempts to encrypt to re-provisioned Bob; throws `IdentityChangedError`; Alice's store records `KEY_CHANGED`; Alice's Signal store retains old key; exactly one outgoing `KeyChangeEvent` is emitted.
- Tests `acceptNewIdentity`: Alice accepts new key; encryption succeeds; state stays `KEY_CHANGED`; re-verifying marks `VERIFIED` and safety numbers match.
- Tests absence of false positive events across 20 alternating messages.
- Tests idempotency when receiving repeated prekey messages with the same new key.

### 8. `verificationFlows.test.ts`
Comprehensive end-to-end verification lifecycle tests covering complete multi-step scenarios:
- **Scenario 1 (`UNVERIFIED -> VERIFIED`)**: Alice and Bob establish a session, verify initial `UNVERIFIED` state, compute matching 60-digit safety numbers, and mark each other `VERIFIED`.
- **Scenario 2 (`VERIFIED -> KEY_CHANGED`)**: Bob re-provisions with a fresh store and sends a prekey message to Alice. Verifies that Alice successfully decrypts and delivers the message, exactly one `KeyChangeEvent` is emitted, and `attachVerification`'s `onKeyChanged` callback receives both the `KeyChangeEvent` and the updated `TrustRecord` (powering the in-app banner warning).
- **Scenario 3 (`KEY_CHANGED -> VERIFIED`)**: Following outgoing key change detection (`IdentityChangedError`), Alice invokes `acceptNewIdentity` to resume communication (state remains `KEY_CHANGED`). Alice and Bob verify matching new safety numbers (which differ from pre-change numbers), and invoke `markVerified` to transition to `VERIFIED` with cleared history and active Double Ratchet.

### 9. `encryptedTransport.test.ts` & `MessagingProvider.test.tsx`
Tests the E2EE chat transport layer wired into React (`P3.6b`):
- Offline send blocking & draft preservation, sync validation, optimistic `SENDING` insert, ciphertext-only wire frames without plaintext/base64 leaks.
- Strict fail-closed policy: no plaintext fallback on encrypt error and `"Message can't be displayed"` for undecryptable or plain-base64 server payloads; zero console/error leaks of keys, ciphertext, or message text.
- Startup key publication ordering, pre-ready frame buffering, own sent history hydration from `MessageStore`, `missing_local_keys` guard, and `KEY_CHANGED` alert propagation without auto-accept.
- ACK timeout (`FAILED`), `ERROR` / disconnect recovery, late ACK reconciliation, idempotent `client_msg_id` Retry with fresh ratchet ciphertext, serialized concurrent `historySync` + live frames, cross-tab Web Locks + `BroadcastChannel` coordination, pagination, unread isolation, and StrictMode / user-switch isolation.

---

## Backend tests

The backend test suite (`backend/tests/`) verifies API endpoints, authentication flows, WebSocket connections, password security, database models, schema constraints, and Alembic migrations. Tests execute against SQLite in memory or temporary files by default for local development, and against PostgreSQL 16 in continuous integration.

### Running Backend Tests & Coverage

```bash
cd backend
python -m ruff check .                                           # Linting and style verification
python -m pytest -q                                              # Quick test suite execution
python -m pytest -q --cov=app --cov-report=term-missing          # Full test suite with coverage enforcement gate
```

### Coverage Rule

Task P1.7 establishes and enforces a strict code coverage gate on the backend's core authentication and connection management modules.

- **Configuration**: Defined in `backend/pyproject.toml` under `[tool.coverage.run]` and `[tool.coverage.report]`.
- **Branch Coverage**: `branch = true` enforces condition and branch decision tracking.
- **Concurrency**: `concurrency = ["greenlet", "thread"]` enables accurate async execution context tracking across SQLAlchemy async session greenlets and thread pools.
- **Modules Covered**:
  - `app/api/auth.py` (Registration, login, refresh rotation, and logout endpoints)
  - `app/core/security.py` (Bcrypt password hashing, length bounds, and verification)
  - `app/core/tokens.py` (Access and refresh JWT creation, validation, and claims decoding)
  - `app/core/deps.py` (FastAPI `get_current_user` Bearer authentication dependency)
  - `app/api/ws.py` (Authenticated WebSocket handshake, timeout enforcement, and disconnect handling)
  - `app/ws/registry.py` (In-memory WebSocket connection registry)
- **Gate Threshold**: `fail_under = 90` requires at least 90% combined branch coverage across the specified modules. If coverage falls below 90%, `pytest` exits with code 1.
- **CI Enforcement**: Configured in `.github/workflows/ci.yml` under the `Tests against PostgreSQL` step using `pytest -q -rs --cov=app --cov-report=term-missing`.

### Backend Test File Matrix

| Test File | Primary Modules Under Test | What It Proves |
|---|---|---|
| `backend/tests/test_auth_tokens.py` | `app/api/auth.py`, `app/core/tokens.py` | **JWT access and refresh lifecycle & endpoints**: Login credential verification; access and refresh JWT creation with expected claims; refresh token rotation issuing new pairs; reuse detection triggering revocation of all user tokens; database token expiration handling (`401 token_expired`); unknown JTI rejection (`401 invalid_token`); non-UUID claims validation; decode claims checking (missing/empty `sub`, missing `jti`, falsy `exp`); `jwt.decode` unexpected exception handling; token generation with custom expiration deltas and string user IDs; idempotent logout with/without JTI; concurrent registration `IntegrityError` rollback; constant-time dummy password hash caching across unknown user logins; log redaction (secrets never logged); and concurrent refresh atomicity. |
| `backend/tests/test_deps.py` | `app/core/deps.py`, `app/api/auth.py` | **FastAPI authentication dependency & profile endpoint**: `get_current_user` Bearer token authentication for `GET /auth/me`; rejection of missing headers (`401 not_authenticated` + `WWW-Authenticate: Bearer`); malformed/non-Bearer authorization headers; garbage JWTs; expired access tokens; refresh tokens presented in place of access tokens; access tokens with non-UUID subjects; and deleted or nonexistent users in database. |
| `backend/tests/test_ws_auth.py` | `app/api/ws.py`, `app/ws/registry.py` | **WebSocket handshake authentication & connection registry**: Immediate connection acceptance followed by first-frame `AUTH` requirement within timeout; handshake validation returning `AUTH_OK` and registering socket; registry tracking and automatic unregistering on socket close; multi-socket support for same user; timeout closure (`4401 auth_timeout`); invalid frame rejection (`4401 invalid_token` / `token_expired`) across non-JSON, JSON arrays, wrong action type, missing token, empty token string, non-string token, expired token, refresh token, garbage token, unknown user token, and non-UUID subject token; rejection of token in URL query parameter; immediate client disconnect before frame transmission; and `ConnectionRegistry` unit methods (invalid UUID error handling, unknown user removal, duplicate add deduplication, removal of unknown sockets for known users, and cleanup on last socket removal). All socket disconnects verified with `wait_until` polling helper. |
| `backend/tests/test_security.py` | `app/core/security.py` | **Cryptographic password hashing and verification**: Bcrypt password hashing using configured or default rounds; 72 UTF-8 byte boundary enforcement preventing silent truncation (raising `ValueError` in `hash_password`); password verification for matching and mismatched passwords; graceful rejection (> 72 byte passwords, malformed hashes, empty strings, `None` inputs returning `False` without raising); and threadpool async wrappers (`hash_password_async`, `verify_password_async`). |
| `backend/tests/test_register.py` | `app/api/auth.py`, `app/core/security.py` | **User registration endpoint**: User account creation (`POST /auth/register`) returning 201 and `UserPublic` schema; exclusion of password hashes from responses; password verification against stored bcrypt hashes; duplicate username conflict detection (`409 username_taken`, case-insensitive); payload validation (username length, allowed characters, minimum password length, max 72 bytes, password != username); display name defaulting and whitespace trimming; log redaction; and concurrent registration conflict handling. |
| `backend/tests/test_health.py` | `app/api/health.py` | **System health endpoint**: `GET /health` returning status 200 and application health status. |
| `backend/tests/test_users_model.py` | `app/models/user.py` | **SQLAlchemy User model**: UUID primary key default generation; username and display name column constraints; lowercase username storage invariant; and timestamp auto-generation. |
| `backend/tests/test_schema.py` | `app/models/` | **Database schema, tables, and constraints**: Table definitions for users, refresh tokens, prekeys, conversations, messages, message versions, and attachments; CHECK constraints (`ck_conversations_user_order`, `ck_users_username_lowercase`); foreign keys with cascade behaviors; and SQLite/PostgreSQL cross-compatibility. |
| `backend/tests/test_migrations.py` | `alembic/` | **Alembic database migrations**: Clean application of all migration revisions from empty database to head; downgrade verification; and synchronization check ensuring ORM model definitions match migration revisions without unhandled schema drift. |


## Integration check (real client engine against the real backend)

From the repository root, with the backend virtualenv active and Node 22 or newer:

    python scripts/integration_check.py

It migrates a temporary SQLite database, starts the backend on a free port, runs
`frontend/src/integration/realBackend.itest.ts` (register, publish keys, X3DH and ratchet over the
real WebSocket, offline recovery from history, outsider rejection, key change after a new device,
and end-to-end delivery through `createEncryptedTransport` + `createWsClient`),
then scans every database value and the server log for the plaintext marker. It is not part of
`npm test` or CI. It does not cover PostgreSQL, a real browser, or features whose server half is not
built yet (delivery and read receipts, edit, delete, retract, offline flush, media).

- `frontend/src/integration/realBackendEdit.itest.ts`: real-backend message editing (`E1`–`E5`, with `E5` marked `it.fails` pending P5.3).

---

## Frontend coverage

Measured with `@vitest/coverage-v8` (`4.1.12`, pinned to match `vitest` `4.1.12`) on **2026-12-19**.

### How to run

```bash
cd frontend
npm run coverage
```

Reports are written to `frontend/coverage/` (git-ignored via `frontend/.gitignore`) using `text-summary`, `text`, `json-summary`, and `html` reporters.

### Before and after (per folder)

| Folder | Metric | Before (baseline) | After | Change |
|---|---|---:|---:|---:|
| `src/crypto` | Lines | 88.95% (1923/2162) | 93.02% (2011/2162) | +4.07% |
| `src/crypto` | Branches | 78.08% (1179/1510) | 85.76% (1295/1510) | +7.68% |
| `src/crypto` | Functions | 95.24% (220/231) | 95.24% (220/231) | 0.00% |
| `src/crypto` | Statements | 88.15% (1972/2237) | 92.67% (2073/2237) | +4.52% |
| `src/store` | Lines | 93.54% (246/263) | 93.92% (247/263) | +0.38% |
| `src/store` | Branches | 75.18% (106/141) | 75.18% (106/141) | 0.00% |
| `src/store` | Functions | 96.77% (30/31) | 96.77% (30/31) | 0.00% |
| `src/store` | Statements | 93.21% (247/265) | 93.58% (248/265) | +0.37% |
| `src/lib` | Lines | 86.29% (1359/1575) | 87.62% (1380/1575) | +1.33% |
| `src/lib` | Branches | 79.38% (928/1169) | 80.33% (939/1169) | +0.95% |
| `src/lib` | Functions | 94.76% (199/210) | 94.76% (199/210) | 0.00% |
| `src/lib` | Statements | 85.32% (1383/1621) | 86.61% (1404/1621) | +1.29% |
| **Combined** | **Lines** | **88.20% (3528/4000)** | **90.95% (3638/4000)** | **+2.75%** |
| **Combined** | **Branches** | **78.47% (2213/2820)** | **82.97% (2340/2820)** | **+4.50%** |

### Enforced thresholds

Configured in `frontend/vite.config.ts` under `test.coverage.thresholds`:

- `src/crypto/**`: **lines >= 85%**, **branches >= 85%** (enforced in CI via `npm run coverage` in `.github/workflows/ci.yml`).
- `src/store` and `src/lib` are reported without an enforcement threshold (neither currently exceeds 85% branch coverage).

### Deliberately excluded or uncovered

- `src/crypto/spike.ts`: Excluded from coverage because it is a throwaway protocol spike rather than production code.
- `src/lib/immediateShim.ts` (0%): Browser-only `MessageChannel` polyfill installed only when `globalThis.setImmediate === "undefined"`. Node.js (used by Vitest) always defines `globalThis.setImmediate`, so the shim never runs in unit tests.
- Defensive runtime guards and browser storage failure branches in `src/crypto/session.ts` (e.g. missing cipher output body / unsupported cipher type from libsignal), `src/crypto/IndexedDBSignalStore.ts`, `src/crypto/secureMessaging.ts`, and `src/lib/AuthContext.tsx`. No `/* v8 ignore */` comments were added.
