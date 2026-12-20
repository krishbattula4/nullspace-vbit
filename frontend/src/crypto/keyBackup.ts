/**
 * Encrypted key + history backup and recovery (client only).
 *
 * Reuses PBKDF2-SHA256 / AES-256-GCM container primitives and conversation
 * history validation from `chatExport.ts` without duplicating crypto code.
 * Never logs keys, passphrases, or decrypted contents.
 */

import {
  IndexedDBSignalStore,
  areArrayBuffersEqual,
  type SignalStoreSnapshot,
} from "./IndexedDBSignalStore";
import {
  collectExportConversations,
  decryptPassphraseContainer,
  encryptPassphraseContainer,
  hasExactKeys,
  ImportError,
  isValidIsoDate,
  MAX_FILE_BYTES,
  UUID_REGEX,
  validateExportConversations,
  validatePassphrase,
  type ExportConversation,
} from "./chatExport";
import { ensureKeysPublished } from "./keyPublisher";
import { fromBase64, toBase64 } from "./media";
import { PrekeyState, type PrekeyStateRecord } from "./prekeyMaintenance";
import type { TrustRecord, VerificationState, VerificationStore } from "./verification";
import type {
  ConversationMetaRecord,
  MessageRecord,
  MessageStore,
  MessageStoreSnapshot,
  VersionRecord,
} from "../store/messageStore";

export const BACKUP_FORMAT = "nullspace-backup" as const;
export const BACKUP_HEADER_PREFIX = "NULLSPACE-BACKUP" as const;
export const BACKUP_VERSION = 1 as const;
export { MAX_FILE_BYTES, validatePassphrase };

const MAX_PREKEYS = 10_000;
const MAX_SIGNED_PREKEYS = 1_000;
const MAX_TRUSTED_IDENTITIES = 10_000;
const MAX_SESSIONS = 10_000;
const MAX_TRUST_RECORDS = 10_000;
const MAX_SESSION_STRING_LENGTH = 262_144;
const MAX_META_RECORDS = 10_000;

const ALLOWED_TRUST_STATES = new Set<VerificationState>(["UNVERIFIED", "VERIFIED", "KEY_CHANGED"]);

export type BackupErrorCode =
  | "weak_passphrase"
  | "missing_local_keys"
  | "keys_already_present"
  | "file_too_large"
  | "wrong_passphrase_or_corrupted"
  | "wrong_account"
  | "identity_mismatch"
  | "failed";

export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message?: string) {
    super(message ?? code);
    this.name = "BackupError";
    this.code = code;
    Object.setPrototypeOf(this, BackupError.prototype);
  }
}

export interface BackupConversationMeta {
  conversationId: string;
  oldest: { createdAt: string; id: string } | null;
  historyComplete: boolean;
}

export interface BackupPayload {
  schema: 1;
  userId: string;
  exportedAt: string;
  signal: {
    identityKeyPair: { pubKey: string; privKey: string };
    registrationId: number;
    signedPreKeys: Array<{
      keyId: number;
      pubKey: string;
      privKey: string;
      signature?: string;
    }>;
    preKeys: Array<{ keyId: number; pubKey: string; privKey: string }>;
    trustedIdentities: Record<string, string>;
    sessions: Record<string, string>;
  };
  trust: Array<{
    peerId: string;
    identityKey: string;
    state: VerificationState;
    verifiedAt?: string;
    previousIdentityKey?: string;
    changedAt?: string;
  }>;
  prekeyState: PrekeyStateRecord | null;
  history: {
    conversations: ExportConversation[];
    meta: BackupConversationMeta[];
  };
}

function toArrayBuf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function decodeBase64ExactLength(raw: unknown, expectedBytes: number, fieldName: string): ArrayBuffer {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new BackupError("wrong_passphrase_or_corrupted", "Wrong passphrase or damaged file.");
  }
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(raw);
  } catch {
    throw new BackupError("wrong_passphrase_or_corrupted", `Invalid base64 for ${fieldName}`);
  }
  if (bytes.byteLength !== expectedBytes) {
    throw new BackupError("wrong_passphrase_or_corrupted", `Invalid length for ${fieldName}`);
  }
  return toArrayBuf(bytes);
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function toCorruptedError(): BackupError {
  return new BackupError("wrong_passphrase_or_corrupted", "Wrong passphrase or damaged file.");
}

function validateAndDecodePayload(raw: unknown): {
  userId: string;
  exportedAt: string;
  signalSnapshot: SignalStoreSnapshot;
  trustRecords: TrustRecord[];
  prekeyState: PrekeyStateRecord | null;
  messageSnapshot: MessageStoreSnapshot;
} {
  if (!isPlainObject(raw)) throw toCorruptedError();
  if (!hasExactKeys(raw, ["schema", "userId", "exportedAt", "signal", "trust", "prekeyState", "history"])) {
    throw toCorruptedError();
  }
  if (raw.schema !== 1) throw toCorruptedError();
  if (typeof raw.userId !== "string" || raw.userId.length === 0 || raw.userId.length > 128) {
    throw toCorruptedError();
  }
  if (!isValidIsoDate(raw.exportedAt)) throw toCorruptedError();

  // --- signal ---
  if (!isPlainObject(raw.signal)) throw toCorruptedError();
  const sig = raw.signal;
  if (
    !hasExactKeys(sig, [
      "identityKeyPair",
      "registrationId",
      "signedPreKeys",
      "preKeys",
      "trustedIdentities",
      "sessions",
    ])
  ) {
    throw toCorruptedError();
  }

  if (!isPlainObject(sig.identityKeyPair) || !hasExactKeys(sig.identityKeyPair, ["pubKey", "privKey"])) {
    throw toCorruptedError();
  }
  const identityKeyPair = {
    pubKey: decodeBase64ExactLength(sig.identityKeyPair.pubKey, 33, "identity.pubKey"),
    privKey: decodeBase64ExactLength(sig.identityKeyPair.privKey, 32, "identity.privKey"),
  };

  if (
    typeof sig.registrationId !== "number" ||
    !Number.isInteger(sig.registrationId) ||
    sig.registrationId < 1 ||
    sig.registrationId > 16380
  ) {
    throw toCorruptedError();
  }
  const registrationId = sig.registrationId;

  if (!Array.isArray(sig.signedPreKeys) || sig.signedPreKeys.length > MAX_SIGNED_PREKEYS) {
    throw toCorruptedError();
  }
  const signedPreKeys: SignalStoreSnapshot["signedPreKeys"] = [];
  const seenSignedIds = new Set<number>();
  for (const item of sig.signedPreKeys) {
    if (!isPlainObject(item) || !hasExactKeys(item, ["keyId", "pubKey", "privKey"], ["signature"])) {
      throw toCorruptedError();
    }
    if (typeof item.keyId !== "number" || !Number.isInteger(item.keyId) || item.keyId < 1) {
      throw toCorruptedError();
    }
    if (seenSignedIds.has(item.keyId)) throw toCorruptedError();
    seenSignedIds.add(item.keyId);
    signedPreKeys.push({
      keyId: item.keyId,
      pubKey: decodeBase64ExactLength(item.pubKey, 33, "signedPreKey.pubKey"),
      privKey: decodeBase64ExactLength(item.privKey, 32, "signedPreKey.privKey"),
      ...(item.signature !== undefined
        ? { signature: decodeBase64ExactLength(item.signature, 64, "signedPreKey.signature") }
        : {}),
    });
  }

  if (!Array.isArray(sig.preKeys) || sig.preKeys.length > MAX_PREKEYS) {
    throw toCorruptedError();
  }
  const preKeys: SignalStoreSnapshot["preKeys"] = [];
  const seenPreKeyIds = new Set<number>();
  for (const item of sig.preKeys) {
    if (!isPlainObject(item) || !hasExactKeys(item, ["keyId", "pubKey", "privKey"])) {
      throw toCorruptedError();
    }
    if (typeof item.keyId !== "number" || !Number.isInteger(item.keyId) || item.keyId < 1) {
      throw toCorruptedError();
    }
    if (seenPreKeyIds.has(item.keyId)) throw toCorruptedError();
    seenPreKeyIds.add(item.keyId);
    preKeys.push({
      keyId: item.keyId,
      pubKey: decodeBase64ExactLength(item.pubKey, 33, "preKey.pubKey"),
      privKey: decodeBase64ExactLength(item.privKey, 32, "preKey.privKey"),
    });
  }

  if (!isPlainObject(sig.trustedIdentities)) throw toCorruptedError();
  const tiEntries = Object.entries(sig.trustedIdentities);
  if (tiEntries.length > MAX_TRUSTED_IDENTITIES) throw toCorruptedError();
  const trustedIdentities: Record<string, ArrayBuffer> = {};
  for (const [address, b64] of tiEntries) {
    if (address.length === 0 || address.length > 256) throw toCorruptedError();
    trustedIdentities[address] = decodeBase64ExactLength(b64, 33, "trustedIdentity");
  }

  if (!isPlainObject(sig.sessions)) throw toCorruptedError();
  const sessionEntries = Object.entries(sig.sessions);
  if (sessionEntries.length > MAX_SESSIONS) throw toCorruptedError();
  const sessions: Record<string, string> = {};
  for (const [address, record] of sessionEntries) {
    if (address.length === 0 || address.length > 256) throw toCorruptedError();
    if (typeof record !== "string" || record.length === 0 || record.length > MAX_SESSION_STRING_LENGTH) {
      throw toCorruptedError();
    }
    sessions[address] = record;
  }

  // --- trust ---
  if (!Array.isArray(raw.trust) || raw.trust.length > MAX_TRUST_RECORDS) {
    throw toCorruptedError();
  }
  const trustRecords: TrustRecord[] = [];
  const seenPeers = new Set<string>();
  for (const item of raw.trust) {
    if (
      !isPlainObject(item) ||
      !hasExactKeys(item, ["peerId", "identityKey", "state"], ["verifiedAt", "previousIdentityKey", "changedAt"])
    ) {
      throw toCorruptedError();
    }
    if (typeof item.peerId !== "string" || item.peerId.length === 0 || item.peerId.length > 128) {
      throw toCorruptedError();
    }
    if (seenPeers.has(item.peerId)) throw toCorruptedError();
    seenPeers.add(item.peerId);
    if (typeof item.state !== "string" || !ALLOWED_TRUST_STATES.has(item.state as VerificationState)) {
      throw toCorruptedError();
    }
    if (item.verifiedAt !== undefined && !isValidIsoDate(item.verifiedAt)) throw toCorruptedError();
    if (item.changedAt !== undefined && !isValidIsoDate(item.changedAt)) throw toCorruptedError();
    trustRecords.push({
      peerId: item.peerId,
      identityKey: decodeBase64ExactLength(item.identityKey, 33, "trust.identityKey"),
      state: item.state as VerificationState,
      ...(item.verifiedAt !== undefined ? { verifiedAt: item.verifiedAt as string } : {}),
      ...(item.previousIdentityKey !== undefined
        ? {
            previousIdentityKey: decodeBase64ExactLength(
              item.previousIdentityKey,
              33,
              "trust.previousIdentityKey",
            ),
          }
        : {}),
      ...(item.changedAt !== undefined ? { changedAt: item.changedAt as string } : {}),
    });
  }

  // --- prekeyState ---
  let prekeyState: PrekeyStateRecord | null = null;
  if (raw.prekeyState !== null) {
    if (
      !isPlainObject(raw.prekeyState) ||
      !hasExactKeys(raw.prekeyState, ["nextPreKeyId", "activeSignedPreKeyId", "lastRotatedAt"])
    ) {
      throw toCorruptedError();
    }
    const ps = raw.prekeyState;
    if (
      typeof ps.nextPreKeyId !== "number" ||
      !Number.isInteger(ps.nextPreKeyId) ||
      ps.nextPreKeyId < 1
    ) {
      throw toCorruptedError();
    }
    if (
      ps.activeSignedPreKeyId !== null &&
      (typeof ps.activeSignedPreKeyId !== "number" ||
        !Number.isInteger(ps.activeSignedPreKeyId) ||
        ps.activeSignedPreKeyId < 1)
    ) {
      throw toCorruptedError();
    }
    if (ps.lastRotatedAt !== null && !isValidIsoDate(ps.lastRotatedAt)) {
      throw toCorruptedError();
    }
    prekeyState = {
      nextPreKeyId: ps.nextPreKeyId,
      activeSignedPreKeyId: ps.activeSignedPreKeyId,
      lastRotatedAt: ps.lastRotatedAt as string | null,
    };
  }

  // --- history ---
  if (!isPlainObject(raw.history) || !hasExactKeys(raw.history, ["conversations", "meta"])) {
    throw toCorruptedError();
  }
  let conversations: ExportConversation[];
  try {
    conversations = validateExportConversations(raw.history.conversations);
  } catch {
    throw toCorruptedError();
  }

  if (!Array.isArray(raw.history.meta) || raw.history.meta.length > MAX_META_RECORDS) {
    throw toCorruptedError();
  }
  const meta: ConversationMetaRecord[] = [];
  for (const m of raw.history.meta) {
    if (!isPlainObject(m) || !hasExactKeys(m, ["conversationId", "oldest", "historyComplete"])) {
      throw toCorruptedError();
    }
    if (typeof m.conversationId !== "string" || !UUID_REGEX.test(m.conversationId)) {
      throw toCorruptedError();
    }
    if (typeof m.historyComplete !== "boolean") throw toCorruptedError();
    let oldest: { createdAt: string; id: string } | null = null;
    if (m.oldest !== null) {
      if (!isPlainObject(m.oldest) || !hasExactKeys(m.oldest, ["createdAt", "id"])) {
        throw toCorruptedError();
      }
      if (!isValidIsoDate(m.oldest.createdAt) || typeof m.oldest.id !== "string" || !UUID_REGEX.test(m.oldest.id)) {
        throw toCorruptedError();
      }
      oldest = { createdAt: m.oldest.createdAt as string, id: m.oldest.id };
    }
    meta.push({
      conversationId: m.conversationId,
      oldest,
      historyComplete: m.historyComplete,
    });
  }

  // Convert validated conversations into MessageStoreSnapshot records.
  const messages: MessageRecord[] = [];
  const versions: VersionRecord[] = [];
  for (const conv of conversations) {
    for (const msg of conv.messages) {
      messages.push({
        id: msg.id,
        conversationId: conv.id,
        senderId: msg.senderId,
        createdAt: msg.createdAt,
        status: msg.status,
        currentVersion: msg.currentVersion,
        ...(msg.deletedAt !== undefined ? { deletedAt: msg.deletedAt } : {}),
        ...(msg.deletedBy !== undefined ? { deletedBy: msg.deletedBy } : {}),
        ...(msg.retractedAt !== undefined ? { retractedAt: msg.retractedAt } : {}),
        ...(msg.retractedBy !== undefined ? { retractedBy: msg.retractedBy } : {}),
      });
      for (const v of msg.versions) {
        versions.push({
          messageId: msg.id,
          versionNo: v.versionNo,
          plaintext: v.plaintext,
          action: v.action,
          createdAt: v.createdAt,
        });
      }
    }
  }

  return {
    userId: raw.userId,
    exportedAt: raw.exportedAt as string,
    signalSnapshot: {
      identityKeyPair,
      registrationId,
      trustedIdentities,
      preKeys,
      signedPreKeys,
      sessions,
    },
    trustRecords,
    prekeyState,
    messageSnapshot: {
      messages,
      versions,
      meta,
    },
  };
}

export async function createBackup(args: {
  userId: string;
  signalStore: IndexedDBSignalStore;
  messageStore: MessageStore;
  verificationStore: VerificationStore;
  prekeyState?: PrekeyState;
  conversations: Array<{ id: string; peerId: string; peerName?: string | null }>;
  passphrase: string;
  now?: () => Date;
  testOverrides?: { kdfIterations?: number };
}): Promise<{
  bytes: Uint8Array;
  blob: Blob;
  filename: string;
  exportedAt: string;
  counts: {
    conversations: number;
    messages: number;
    sessions: number;
    trustRecords: number;
  };
}> {
  const passCheck = validatePassphrase(args.passphrase);
  if (!passCheck.ok) {
    throw new BackupError("weak_passphrase", passCheck.reason);
  }

  const ownedPrekeyState = args.prekeyState ?? new PrekeyState(args.userId);
  const shouldClosePrekeyState = !args.prekeyState;

  try {
    const [signalSnap, trustSnap, prekeySnap, msgSnap] = await Promise.all([
      args.signalStore.exportSnapshot(),
      args.verificationStore.exportSnapshot(),
      ownedPrekeyState.exportSnapshot(),
      args.messageStore.exportSnapshot(),
    ]);

    if (!signalSnap.identityKeyPair || signalSnap.registrationId === undefined) {
      throw new BackupError("missing_local_keys", "This browser has no keys to back up.");
    }

    // Ensure every conversation stored locally is included even if omitted by the caller.
    const convById = new Map<string, { id: string; peerId: string; peerName?: string | null }>();
    for (const c of args.conversations) {
      if (UUID_REGEX.test(c.id)) {
        convById.set(c.id, c);
      }
    }
    for (const m of msgSnap.messages) {
      if (!convById.has(m.conversationId) && UUID_REGEX.test(m.conversationId)) {
        convById.set(m.conversationId, {
          id: m.conversationId,
          peerId: m.senderId === args.userId ? "unknown" : m.senderId,
          peerName: null,
        });
      }
    }

    const collected = await collectExportConversations(
      args.messageStore,
      Array.from(convById.values()),
    );

    const trustedIdentities: Record<string, string> = {};
    for (const [address, buf] of Object.entries(signalSnap.trustedIdentities)) {
      trustedIdentities[address] = toBase64(new Uint8Array(buf));
    }

    const nowDate = args.now ? args.now() : new Date();
    const exportedAt = nowDate.toISOString();
    const filename = `nullspace-backup-${exportedAt.slice(0, 10)}.json`;

    const payload: BackupPayload = {
      schema: 1,
      userId: args.userId,
      exportedAt,
      signal: {
        identityKeyPair: {
          pubKey: toBase64(new Uint8Array(signalSnap.identityKeyPair.pubKey)),
          privKey: toBase64(new Uint8Array(signalSnap.identityKeyPair.privKey)),
        },
        registrationId: signalSnap.registrationId,
        signedPreKeys: signalSnap.signedPreKeys.map((spk) => ({
          keyId: spk.keyId,
          pubKey: toBase64(new Uint8Array(spk.pubKey)),
          privKey: toBase64(new Uint8Array(spk.privKey)),
          ...(spk.signature ? { signature: toBase64(new Uint8Array(spk.signature)) } : {}),
        })),
        preKeys: signalSnap.preKeys.map((pk) => ({
          keyId: pk.keyId,
          pubKey: toBase64(new Uint8Array(pk.pubKey)),
          privKey: toBase64(new Uint8Array(pk.privKey)),
        })),
        trustedIdentities,
        sessions: signalSnap.sessions,
      },
      trust: trustSnap.map((rec) => ({
        peerId: rec.peerId,
        identityKey: toBase64(new Uint8Array(rec.identityKey)),
        state: rec.state,
        ...(rec.verifiedAt ? { verifiedAt: rec.verifiedAt } : {}),
        ...(rec.previousIdentityKey
          ? { previousIdentityKey: toBase64(new Uint8Array(rec.previousIdentityKey)) }
          : {}),
        ...(rec.changedAt ? { changedAt: rec.changedAt } : {}),
      })),
      prekeyState: prekeySnap,
      history: {
        conversations: collected.conversations,
        meta: msgSnap.meta.filter((m) => UUID_REGEX.test(m.conversationId)),
      },
    };

    const bytes = await encryptPassphraseContainer({
      format: BACKUP_FORMAT,
      headerPrefix: BACKUP_HEADER_PREFIX,
      version: BACKUP_VERSION,
      passphrase: args.passphrase,
      payload,
      kdfIterations: args.testOverrides?.kdfIterations,
    });

    const blob = new Blob([toArrayBuf(bytes)], { type: "application/json" });

    return {
      bytes,
      blob,
      filename,
      exportedAt,
      counts: {
        conversations: collected.conversations.length,
        messages: collected.totalMessages,
        sessions: Object.keys(signalSnap.sessions).length,
        trustRecords: trustSnap.length,
      },
    };
  } finally {
    if (shouldClosePrekeyState) {
      ownedPrekeyState.close();
    }
  }
}

export async function restoreBackup(args: {
  file: Uint8Array | Blob;
  passphrase: string;
  expectedUserId: string;
  signalStore: IndexedDBSignalStore;
  messageStore: MessageStore;
  verificationStore: VerificationStore;
  prekeyState?: PrekeyState;
  authFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  maxFileBytes?: number;
  testOverrides?: { minKdfIterations?: number };
  onBeforeWrite?: (step: "signal" | "messages" | "trust" | "prekeyState") => void;
}): Promise<{
  exportedAt: string;
  counts: {
    messages: number;
    sessions: number;
    trustRecords: number;
  };
  publishResult: { status: string; published: boolean; reason?: string } | null;
}> {
  const existingIdentity = await args.signalStore.getIdentityKeyPair();
  if (existingIdentity) {
    throw new BackupError("keys_already_present", "This browser already has your keys.");
  }

  const maxBytes = args.maxFileBytes ?? MAX_FILE_BYTES;
  let bytes: Uint8Array;
  if (args.file instanceof Uint8Array) {
    if (args.file.byteLength > maxBytes) {
      throw new BackupError("file_too_large", "This backup file is too large.");
    }
    bytes = args.file;
  } else {
    if (args.file.size > maxBytes) {
      throw new BackupError("file_too_large", "This backup file is too large.");
    }
    bytes = new Uint8Array(await args.file.arrayBuffer());
  }

  // Decrypt and validate container strictly; collapse all tampering/wrong-passphrase errors identically.
  let rawPayload: unknown;
  try {
    rawPayload = await decryptPassphraseContainer({
      file: bytes,
      format: BACKUP_FORMAT,
      headerPrefix: BACKUP_HEADER_PREFIX,
      passphrase: args.passphrase,
      maxFileBytes: maxBytes,
      minKdfIterations: args.testOverrides?.minKdfIterations,
    });
  } catch (err) {
    if (err instanceof ImportError && err.code === "file_too_large") {
      throw new BackupError("file_too_large", "This backup file is too large.");
    }
    throw toCorruptedError();
  }

  const decoded = validateAndDecodePayload(rawPayload);

  if (decoded.userId !== args.expectedUserId) {
    throw new BackupError("wrong_account", "This backup belongs to a different account.");
  }

  const ownedPrekeyState = args.prekeyState ?? new PrekeyState(args.expectedUserId);
  const shouldClosePrekeyState = !args.prekeyState;

  try {
    // Capture pre-restore snapshots so any mid-write failure or server mismatch rolls back cleanly.
    const [prevSignal, prevMessages, prevTrust, prevPrekeyState] = await Promise.all([
      args.signalStore.exportSnapshot(),
      args.messageStore.exportSnapshot(),
      args.verificationStore.exportSnapshot(),
      ownedPrekeyState.exportSnapshot(),
    ]);

    try {
      args.onBeforeWrite?.("signal");
      await args.signalStore.restoreSnapshot(decoded.signalSnapshot);

      args.onBeforeWrite?.("messages");
      await args.messageStore.restoreSnapshot(decoded.messageSnapshot);

      args.onBeforeWrite?.("trust");
      await args.verificationStore.restoreSnapshot(decoded.trustRecords);

      args.onBeforeWrite?.("prekeyState");
      await ownedPrekeyState.restoreSnapshot(decoded.prekeyState);

      // Verify restored identity public key matches the server's key (read-only via /me/audit).
      if (args.authFetch) {
        const auditRes = await args.authFetch("/me/audit", { method: "GET" });
        if (!auditRes.ok) {
          throw new BackupError(
            "failed",
            "Could not verify your keys with the server. Check your connection and try again.",
          );
        }
        const auditBody = (await auditRes.json()) as {
          identity?: { identity_key?: string | null };
        };
        const serverKeyB64 = auditBody?.identity?.identity_key ?? null;
        if (serverKeyB64) {
          let serverKeyBytes: Uint8Array;
          try {
            serverKeyBytes = fromBase64(serverKeyB64);
          } catch {
            throw new BackupError("identity_mismatch", "This backup does not match your account's keys.");
          }
          const matches = areArrayBuffersEqual(
            toArrayBuf(serverKeyBytes),
            decoded.signalSnapshot.identityKeyPair!.pubKey,
          );
          if (!matches) {
            throw new BackupError(
              "identity_mismatch",
              "This backup does not match your account's keys. Nothing was changed.",
            );
          }
        }
      }
    } catch (err) {
      // Roll back all stores atomically to their exact pre-restore snapshots.
      await Promise.allSettled([
        args.signalStore.restoreSnapshot(prevSignal),
        args.messageStore.restoreSnapshot(prevMessages),
        args.verificationStore.restoreSnapshot(prevTrust),
        ownedPrekeyState.restoreSnapshot(prevPrekeyState),
      ]);
      throw err;
    }

    // After verified restore, top up / maintain prekeys without ever changing identity.
    let publishResult: { status: string; published: boolean; reason?: string } | null = null;
    if (args.authFetch) {
      publishResult = await ensureKeysPublished({
        userId: args.expectedUserId,
        store: args.signalStore,
        authFetch: args.authFetch,
        now: args.now,
      });
    }

    return {
      exportedAt: decoded.exportedAt,
      counts: {
        messages: decoded.messageSnapshot.messages.length,
        sessions: Object.keys(decoded.signalSnapshot.sessions).length,
        trustRecords: decoded.trustRecords.length,
      },
      publishResult,
    };
  } finally {
    if (shouldClosePrekeyState) {
      ownedPrekeyState.close();
    }
  }
}
