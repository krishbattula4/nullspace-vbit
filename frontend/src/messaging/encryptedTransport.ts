import { BundleFetchError } from "../crypto/bundleProvider";
import { decodeMessagePayload, encodeMessagePayload, MessagePayloadError } from "../crypto/messagePayload";
import { IdentityChangedError } from "../crypto/session";
import type { VerificationState } from "../crypto/verification";
import { ChatApiError, createChatApi, DEFAULT_HISTORY_PAGE_SIZE as CHAT_API_DEFAULT_PAGE_SIZE, type ConversationApiRecord } from "../lib/chatApi";
import {
  createDraftStore,
  getUnreadSessionEpoch,
  getUnreadStorageKey,
  registerUnreadCleanup,
  resolveStorage,
  UNREAD_STORAGE_PREFIX,
  type DraftStorageKind,
  type DraftStore,
  type StorageLike,
} from "../lib/draftStore";
import { normalizeTimestamp, type ServerHistoryMessage } from "../lib/history";
import {
  MAX_BODY_BYTES,
  deliveredFrame,
  encodeClientFrame,
  type ClientFrame,
  type ServerFrame,
  type ServerMessageFrame,
} from "../lib/protocol";
import { loadUnreadMapForUser, persistUnreadMapForUser, type StoredUnreadEntry } from "../lib/unreadStore";
import { MAX_WIRE_FRAME_BYTES } from "../lib/wsClient";
import type { MessageRecord, VersionRecord } from "../store/messageStore";
import type { MessagingSession } from "./session";
import {
  EMPTY_TIMELINE_STATE,
  UNDISPLAYABLE_MESSAGE_TEXT,
  type ConnectionStatus,
  type ConversationItem,
  type ConversationPreview,
  type ConversationTimelineState,
  type MessagingApi,
  type MessagingTransport,
  type MessagingTransportSnapshot,
  type SendMessageResult,
  type TimelineMessage,
} from "./transport";
import type { KeysStatus } from "./useMessaging";

export type { ConversationApiRecord };

export { UNDISPLAYABLE_MESSAGE_TEXT };
export const MAX_PREVIEW_CHARS = 160;
export const PREVIEW_CLOCK_SKEW_MS = 5_000;
export const DEFAULT_ACK_TIMEOUT_MS = 10_000;
export const DEFAULT_HISTORY_PAGE_SIZE = CHAT_API_DEFAULT_PAGE_SIZE;
export const DEFAULT_MAX_SYNC_PAGES = 10;
export const RECEIPT_BURST_LIMIT = 5;
export const RECEIPT_PACE_MS = 500;
export const RECEIPT_MAX_RETRIES = 3;
export const RECEIPT_RETRY_BASE_MS = 1_000;
export { UNREAD_STORAGE_PREFIX };

const textEncoder = new TextEncoder();

export interface EncryptedTransportTimer {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

const defaultTransportTimer: EncryptedTransportTimer = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
};

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

export interface EncryptedTransportOptions {
  userId: string;
  session: MessagingSession;
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
  api?: MessagingApi;
  draftStorage?: StorageLike | null;
  storageKind?: DraftStorageKind;
  timer?: EncryptedTransportTimer;
  ackTimeoutMs?: number;
  pageSize?: number;
  maxSyncPages?: number;
  now?: () => Date;
  newId?: () => string;
  initialSessionReady?: boolean;
  initialKeysStatus?: KeysStatus;
  broadcastChannelFactory?: (name: string) => BroadcastChannelLike | null;
  sendFrame?: (frame: ClientFrame) => void | Promise<void>;
  receiptBurstLimit?: number;
  receiptPaceMs?: number;
  receiptMaxRetries?: number;
  receiptRetryBaseMs?: number;
}

export interface EncryptedTransport extends MessagingTransport {
  markSessionReady(keysStatus: KeysStatus): void;
  setKeysStatus(keysStatus: KeysStatus): void;
  dispatchClientFrame(
    frame: ClientFrame,
    send: (frame: ClientFrame) => void | Promise<void>,
  ): Promise<void>;
}

interface PendingAck {
  conversationId: string;
  timerId: unknown;
}

interface PendingConversationActivity {
  lastMessageAt: string | null;
  unreadDelta: number;
}

interface FailedSendReason {
  errorCode: string;
  errorMessage: string;
}

function defaultBroadcastChannelFactory(name: string): BroadcastChannelLike | null {
  if (typeof globalThis.BroadcastChannel === "function") {
    try {
      return new globalThis.BroadcastChannel(name);
    } catch {
      return null;
    }
  }
  return null;
}

function sortableTimestamp(ts: string): string {
  try {
    return normalizeTimestamp(ts);
  } catch {
    return ts;
  }
}

function compareTimelineMessages(a: TimelineMessage, b: TimelineMessage): number {
  const tsA = sortableTimestamp(a.createdAt);
  const tsB = sortableTimestamp(b.createdAt);
  if (tsA < tsB) return -1;
  if (tsA > tsB) return 1;
  const keyA = a.id ?? a.localKey;
  const keyB = b.id ?? b.localKey;
  if (keyA < keyB) return -1;
  if (keyA > keyB) return 1;
  return 0;
}

function compareConversationsNewestFirst(a: ConversationItem, b: ConversationItem): number {
  const timeA = a.lastMessageAt ?? a.createdAt;
  const timeB = b.lastMessageAt ?? b.createdAt;
  if (timeA > timeB) return -1;
  if (timeA < timeB) return 1;
  if (a.id > b.id) return -1;
  if (a.id < b.id) return 1;
  return 0;
}

function formatServerErrorMessage(code: string, detail?: string): string {
  if (code === "rate_limited") {
    return "You're sending messages too quickly. Please wait a few seconds and try again.";
  }
  if (detail && detail.trim().length > 0) {
    return detail;
  }
  return "Message could not be sent.";
}

function mapEncryptOrSendFailure(err: unknown): FailedSendReason {
  if (err instanceof IdentityChangedError || (err instanceof Error && err.name === "IdentityChangedError")) {
    return {
      errorCode: "identity_changed",
      errorMessage: "Contact's encryption key changed. Message was not sent.",
    };
  }
  if (err instanceof BundleFetchError) {
    if (err.status === 404) {
      return {
        errorCode: "bundle_not_found",
        errorMessage:
          "This user hasn't set up encryption keys yet. Ask them to log in once before messaging.",
      };
    }
    return {
      errorCode: "bundle_fetch_failed",
      errorMessage: "Couldn't reach this person's secure keys. Check your connection and try again.",
    };
  }
  if (err instanceof MessagePayloadError) {
    return {
      errorCode: "invalid_payload",
      errorMessage: err.message,
    };
  }
  return {
    errorCode: "send_failed",
    errorMessage: "Message could not be sent.",
  };
}

function maxTimestamp(...timestamps: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const ts of timestamps) {
    if (typeof ts === "string" && (best === null || ts > best)) {
      best = ts;
    }
  }
  return best;
}

/**
 * Collapses line breaks and whitespace runs into a single line of plain text
 * and truncates by Unicode code points with "..." when exceeding `MAX_PREVIEW_CHARS`.
 */
export function formatPreviewText(raw: string): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  const codePoints = Array.from(singleLine);
  if (codePoints.length > MAX_PREVIEW_CHARS) {
    return `${codePoints.slice(0, MAX_PREVIEW_CHARS).join("").trimEnd()}...`;
  }
  return singleLine;
}

function parseIsoMs(ts: string): number | null {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? null : ms;
}

function isUnconfirmedOwnRecord(userId: string, record: MessageRecord): boolean {
  if (record.senderId !== userId) {
    return false;
  }
  if (record.status === "SENDING" || record.status === "FAILED") {
    return true;
  }
  return record.clientMsgId !== undefined && record.id === record.clientMsgId;
}

function recordToPreview(
  userId: string,
  record: MessageRecord,
  latestVersion?: VersionRecord,
): ConversationPreview {
  const isOwn = record.senderId === userId;
  const createdAt = record.createdAt;
  if (record.deletedAt) {
    return { kind: "deleted", text: "", isOwn, createdAt };
  }
  if (record.retractedAt) {
    return { kind: "retracted", text: "", isOwn, createdAt };
  }
  if (record.decryptFailed) {
    return { kind: "decrypt_failed", text: "", isOwn, createdAt };
  }
  if (!latestVersion || !latestVersion.plaintext) {
    return { kind: "decrypt_failed", text: "", isOwn, createdAt };
  }
  try {
    const payload = decodeMessagePayload(latestVersion.plaintext);
    if (payload.type === "TEXT") {
      const formatted = formatPreviewText(payload.text);
      if (formatted.length === 0) {
        return { kind: "decrypt_failed", text: "", isOwn, createdAt };
      }
      return {
        kind: "message",
        text: formatted,
        isOwn,
        isFailed: isOwn && record.status === "FAILED",
        createdAt,
      };
    }
    return { kind: "decrypt_failed", text: "", isOwn, createdAt };
  } catch {
    return { kind: "decrypt_failed", text: "", isOwn, createdAt };
  }
}

function resolveConversationPreview(
  convLastMessageAt: string | null,
  localPreview: ConversationPreview | null,
  localIsUnconfirmedOwn: boolean,
  pendingOptimisticPreview: ConversationPreview | null,
): ConversationPreview | null {
  if (
    pendingOptimisticPreview &&
    (!localPreview ||
      sortableTimestamp(pendingOptimisticPreview.createdAt) >=
        sortableTimestamp(localPreview.createdAt))
  ) {
    return pendingOptimisticPreview;
  }

  if (localPreview && localIsUnconfirmedOwn) {
    return localPreview;
  }

  if (convLastMessageAt !== null) {
    if (!localPreview) {
      return { kind: "pending", text: "", isOwn: false, createdAt: convLastMessageAt };
    }
    const serverMs = parseIsoMs(convLastMessageAt);
    const localMs = parseIsoMs(localPreview.createdAt);
    if (serverMs !== null && localMs !== null) {
      if (serverMs - localMs > PREVIEW_CLOCK_SKEW_MS) {
        return { kind: "pending", text: "", isOwn: false, createdAt: convLastMessageAt };
      }
    } else if (sortableTimestamp(convLastMessageAt) > sortableTimestamp(localPreview.createdAt)) {
      return { kind: "pending", text: "", isOwn: false, createdAt: convLastMessageAt };
    }
  }

  return localPreview;
}

function previewsEqual(
  a: ConversationPreview | null | undefined,
  b: ConversationPreview | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.text === b.text &&
    a.isOwn === b.isOwn &&
    Boolean(a.isFailed) === Boolean(b.isFailed) &&
    a.createdAt === b.createdAt
  );
}

/**
 * End-to-end encrypted `MessagingTransport` built on `SecureMessenger`, `MessageStore`,
 * `VerificationStore`, and `syncConversationHistory`.
 */
export function createEncryptedTransport(
  options: EncryptedTransportOptions,
): EncryptedTransport {
  const {
    userId,
    session,
    authFetch,
    api = createChatApi(authFetch),
    draftStorage,
    storageKind = "local",
    timer = defaultTransportTimer,
    ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
    pageSize = DEFAULT_HISTORY_PAGE_SIZE,
    maxSyncPages = DEFAULT_MAX_SYNC_PAGES,
    now = () => new Date(),
    newId = () => crypto.randomUUID(),
    initialSessionReady = false,
    initialKeysStatus = "idle",
    broadcastChannelFactory = defaultBroadcastChannelFactory,
    sendFrame,
    receiptBurstLimit = RECEIPT_BURST_LIMIT,
    receiptPaceMs = RECEIPT_PACE_MS,
    receiptMaxRetries = RECEIPT_MAX_RETRIES,
    receiptRetryBaseMs = RECEIPT_RETRY_BASE_MS,
  } = options;

  const resolvedStorage =
    draftStorage === undefined ? resolveStorage(storageKind) : draftStorage;
  const draftStore: DraftStore = createDraftStore(userId, resolvedStorage);
  const createdUnreadEpoch = getUnreadSessionEpoch(userId);
  let unreadMap: Record<string, StoredUnreadEntry> = loadUnreadMapForUser(
    userId,
    resolvedStorage,
  );

  const listeners = new Set<(snapshot: MessagingTransportSnapshot) => void>();
  const pendingAcks = new Map<string, PendingAck>();
  const pendingConversationActivity = new Map<string, PendingConversationActivity>();
  const failedSendReasons = new Map<string, FailedSendReason>();
  const pendingOptimistic = new Map<string, Map<string, TimelineMessage>>();
  const displayLimits = new Map<string, number>();
  const hydrateSeq = new Map<string, number>();
  const previewSeq = new Map<string, number>();
  const initialRequestSeq = new Map<string, number>();
  const olderRequestSeq = new Map<string, number>();
  const syncedConversations = new Set<string>();
  const historyRefreshNeeded = new Set<string>();
  const processedLiveMessageIds = new Set<string>();
  const pendingFrames: ServerFrame[] = [];
  const continuingIdentityMsgIds = new Set<string>();
  const retriedIdentityMsgIds = new Set<string>();
  const sentDeliveredIds = new Set<string>();
  const broadcastedDeliveredIds = new Set<string>();
  const sentDeliveredConversations = new Map<string, string>();
  const receiptSendTokens = new Map<string, number>();
  const receiptRetryAttempts = new Map<string, number>();
  const receiptRetryTimers = new Map<string, unknown>();
  const queuedDeliveredIds = new Map<string, string>();
  const deliveredQueue: Array<{ messageId: string; conversationId: string }> = [];
  const pendingDelivered = new Map<string, string>();
  const suppressUpdateHydrate = new Set<string>();

  let disposed = false;
  let loggedOut = false;
  let lastMicros = 0;
  let keyChangeSeq = 0;
  let conversationsRefreshSeq = 0;
  let inFlightConversationsRefresh: Promise<void> | null = null;
  let sessionReady = initialSessionReady;
  let keysStatus: KeysStatus = initialKeysStatus;
  let frameChain: Promise<void> = Promise.resolve();
  let burstUsed = 0;
  let paceTimerId: unknown = null;
  let receiptEpoch = 0;
  let nextReceiptSendToken = 0;

  let resolveSessionReady!: () => void;
  const sessionReadyPromise = initialSessionReady
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        resolveSessionReady = resolve;
      });

  let snapshot: MessagingTransportSnapshot = {
    connectionStatus: "disconnected",
    conversations: [],
    conversationsLoading: false,
    conversationsError: null,
    activeConversationId: null,
    timelines: {},
    drafts: draftStore.getAll(),
    peerTrustStates: {},
    peerKeyChangeTokens: {},
  };

  function emit(): void {
    if (disposed) return;
    for (const listener of Array.from(listeners)) {
      listener(snapshot);
    }
  }

  function updateSnapshot(patch: Partial<MessagingTransportSnapshot>): void {
    snapshot = { ...snapshot, ...patch };
    emit();
  }

  function nextCreatedAt(): string {
    const micros = Math.max(now().getTime() * 1000, lastMicros + 1);
    lastMicros = micros;
    const iso = new Date(Math.floor(micros / 1000)).toISOString();
    const extra = String(micros % 1000).padStart(3, "0");
    return `${iso.slice(0, 23)}${extra}Z`;
  }

  function getTimeline(conversationId: string): ConversationTimelineState {
    return snapshot.timelines[conversationId] ?? EMPTY_TIMELINE_STATE;
  }

  function setTimeline(conversationId: string, next: ConversationTimelineState): void {
    updateSnapshot({
      timelines: {
        ...snapshot.timelines,
        [conversationId]: next,
      },
    });
  }

  function getDisplayLimit(conversationId: string): number {
    return displayLimits.get(conversationId) ?? pageSize;
  }

  function bumpDisplayLimit(conversationId: string, delta: number): void {
    displayLimits.set(conversationId, getDisplayLimit(conversationId) + delta);
  }

  function getPeerIdForConversation(conversationId: string): string | null {
    const conv = snapshot.conversations.find((c) => c.id === conversationId);
    return conv?.peer.user_id ?? null;
  }

  function clearPendingAck(clientMsgId: string): void {
    const pending = pendingAcks.get(clientMsgId);
    if (!pending) return;
    timer.clearTimeout(pending.timerId);
    pendingAcks.delete(clientMsgId);
  }

  function updateOptimisticInSnapshot(
    conversationId: string,
    clientMsgId: string,
    updater: (msg: TimelineMessage) => TimelineMessage,
  ): void {
    const optMap = pendingOptimistic.get(conversationId);
    const opt = optMap?.get(clientMsgId);
    if (opt) {
      optMap!.set(clientMsgId, updater(opt));
    }

    const timeline = getTimeline(conversationId);
    let changed = false;
    const nextMessages = timeline.messages.map((m) => {
      if (m.clientMsgId === clientMsgId) {
        changed = true;
        return updater(m);
      }
      return m;
    });
    if (changed) {
      setTimeline(conversationId, { ...timeline, messages: nextMessages });
    }
  }

  function bumpPreviewSeq(conversationId: string): number {
    const next = (previewSeq.get(conversationId) ?? 0) + 1;
    previewSeq.set(conversationId, next);
    return next;
  }

  function getNewestPendingOptimisticPreview(
    conversationId: string,
  ): ConversationPreview | null {
    const optMap = pendingOptimistic.get(conversationId);
    if (!optMap || optMap.size === 0) {
      return null;
    }
    let newest: TimelineMessage | null = null;
    for (const msg of optMap.values()) {
      if (
        !newest ||
        sortableTimestamp(msg.createdAt) >= sortableTimestamp(newest.createdAt)
      ) {
        newest = msg;
      }
    }
    if (!newest) {
      return null;
    }
    const formatted = formatPreviewText(newest.text);
    return {
      kind: "message",
      text: formatted,
      isOwn: true,
      isFailed: newest.status === "FAILED",
      createdAt: newest.createdAt,
    };
  }

  function syncPreviewForOwnMessage(
    conversationId: string,
    message: { text: string; createdAt: string; isFailed: boolean },
  ): void {
    if (disposed) return;
    bumpPreviewSeq(conversationId);
    const idx = snapshot.conversations.findIndex((c) => c.id === conversationId);
    if (idx === -1) return;
    const current = snapshot.conversations[idx];
    const existing = current.lastMessagePreview;
    if (
      existing &&
      sortableTimestamp(message.createdAt) < sortableTimestamp(existing.createdAt)
    ) {
      return;
    }
    const preview: ConversationPreview = {
      kind: "message",
      text: formatPreviewText(message.text),
      isOwn: true,
      isFailed: message.isFailed,
      createdAt: message.createdAt,
    };
    if (previewsEqual(existing, preview)) {
      return;
    }
    const nextConversations = [...snapshot.conversations];
    nextConversations[idx] = { ...current, lastMessagePreview: preview };
    updateSnapshot({ conversations: nextConversations });
  }

  async function refreshPreviewsForConversations(
    conversationIds: string[],
  ): Promise<void> {
    if (disposed || conversationIds.length === 0) return;
    const seqByConv = new Map<string, number>();
    for (const cid of conversationIds) {
      seqByConv.set(cid, bumpPreviewSeq(cid));
    }
    let entries: Awaited<ReturnType<typeof session.messageStore.getLatestMessageEntries>>;
    try {
      entries = await session.messageStore.getLatestMessageEntries(conversationIds);
    } catch {
      return;
    }
    if (disposed) return;

    let changed = false;
    const nextConversations = snapshot.conversations.map((conv) => {
      const capturedSeq = seqByConv.get(conv.id);
      if (capturedSeq === undefined || previewSeq.get(conv.id) !== capturedSeq) {
        return conv;
      }
      const entry = entries.get(conv.id);
      const localPreview = entry
        ? recordToPreview(userId, entry.message, entry.latestVersion)
        : null;
      const localIsUnconfirmedOwn = entry
        ? isUnconfirmedOwnRecord(userId, entry.message)
        : false;
      const nextPreview = resolveConversationPreview(
        conv.lastMessageAt,
        localPreview,
        localIsUnconfirmedOwn,
        getNewestPendingOptimisticPreview(conv.id),
      );
      if (previewsEqual(conv.lastMessagePreview, nextPreview)) {
        return conv;
      }
      changed = true;
      return { ...conv, lastMessagePreview: nextPreview };
    });

    if (changed) {
      updateSnapshot({ conversations: nextConversations });
    }
  }

  async function refreshPreviewForConversation(conversationId: string): Promise<void> {
    await refreshPreviewsForConversations([conversationId]);
  }

  function markPendingBubbleFailed(
    conversationId: string,
    clientMsgId: string,
    errorCode: string,
    errorMessage: string,
  ): void {
    failedSendReasons.set(clientMsgId, { errorCode, errorMessage });
    void session.messageStore
      .setSendFailure(clientMsgId, { errorCode, errorMessage })
      .catch(() => {});
    let failedMsg: TimelineMessage | null = null;
    updateOptimisticInSnapshot(conversationId, clientMsgId, (msg) => {
      if (msg.id !== null || msg.status !== "SENDING") {
        return msg;
      }
      failedMsg = {
        ...msg,
        status: "FAILED",
        errorCode,
        errorMessage,
      };
      return failedMsg;
    });
    if (failedMsg !== null) {
      const target = failedMsg as TimelineMessage;
      syncPreviewForOwnMessage(conversationId, {
        text: target.text,
        createdAt: target.createdAt,
        isFailed: true,
      });
    }
  }

  function armAckTimeout(conversationId: string, clientMsgId: string): void {
    clearPendingAck(clientMsgId);
    const timerId = timer.setTimeout(() => {
      if (disposed || !pendingAcks.has(clientMsgId)) {
        return;
      }
      pendingAcks.delete(clientMsgId);
      markPendingBubbleFailed(
        conversationId,
        clientMsgId,
        "ack_timeout",
        "Message timed out waiting for confirmation.",
      );
    }, ackTimeoutMs);
    pendingAcks.set(clientMsgId, { conversationId, timerId });
  }

  function getStoredUnreadCount(conversationId: string): number {
    return unreadMap[conversationId]?.unreadCount ?? 0;
  }

  function isUnreadPersistenceActive(): boolean {
    return !disposed && !loggedOut && getUnreadSessionEpoch(userId) === createdUnreadEpoch;
  }

  function saveUnreadEntry(
    conversationId: string,
    unreadCount: number,
    lastReadAt?: string | null,
  ): void {
    if (!isUnreadPersistenceActive()) {
      return;
    }
    const prev = unreadMap[conversationId];
    const nextLastReadAt =
      lastReadAt !== undefined
        ? maxTimestamp(prev?.lastReadAt, lastReadAt)
        : (prev?.lastReadAt ?? null);
    if (unreadCount === 0 && nextLastReadAt === null) {
      if (conversationId in unreadMap) {
        const next = { ...unreadMap };
        delete next[conversationId];
        unreadMap = next;
        persistUnreadMapForUser(userId, unreadMap, resolvedStorage);
      }
      return;
    }
    unreadMap = {
      ...unreadMap,
      [conversationId]: { unreadCount, lastReadAt: nextLastReadAt },
    };
    persistUnreadMapForUser(userId, unreadMap, resolvedStorage);
  }

  function touchConversationActivity(
    conversationId: string,
    timestamp: string,
    incrementUnread: boolean,
  ): void {
    const idx = snapshot.conversations.findIndex((c) => c.id === conversationId);
    if (idx === -1) {
      const existingPending = pendingConversationActivity.get(conversationId);
      pendingConversationActivity.set(conversationId, {
        lastMessageAt: maxTimestamp(existingPending?.lastMessageAt, timestamp),
        unreadDelta: (existingPending?.unreadDelta ?? 0) + (incrementUnread ? 1 : 0),
      });
      return;
    }

    const current = snapshot.conversations[idx];
    const nextLastMessageAt = maxTimestamp(current.lastMessageAt, timestamp);
    const nextUnread = incrementUnread ? current.unreadCount + 1 : current.unreadCount;

    if (incrementUnread) {
      saveUnreadEntry(conversationId, nextUnread);
    }

    if (nextLastMessageAt === current.lastMessageAt && nextUnread === current.unreadCount) {
      return;
    }

    const updated: ConversationItem = {
      ...current,
      lastMessageAt: nextLastMessageAt,
      unreadCount: nextUnread,
    };
    const nextConversations = [...snapshot.conversations];
    nextConversations[idx] = updated;
    nextConversations.sort(compareConversationsNewestFirst);
    updateSnapshot({ conversations: nextConversations });
  }

  async function refreshPeerTrustState(peerId: string): Promise<void> {
    if (disposed) return;
    try {
      const rec = await session.verificationStore.get(peerId);
      if (disposed) return;
      const nextState: VerificationState = rec ? rec.state : "UNVERIFIED";
      const prevState = snapshot.peerTrustStates?.[peerId];
      const prevToken = snapshot.peerKeyChangeTokens?.[peerId];
      const nextToken =
        nextState === "KEY_CHANGED"
          ? (rec?.changedAt ?? prevToken ?? `changed#${++keyChangeSeq}`)
          : undefined;

      if (prevState !== nextState || prevToken !== nextToken) {
        const nextTokens = { ...(snapshot.peerKeyChangeTokens ?? {}) };
        if (nextToken !== undefined) {
          nextTokens[peerId] = nextToken;
        } else {
          delete nextTokens[peerId];
        }
        updateSnapshot({
          peerTrustStates: {
            ...(snapshot.peerTrustStates ?? {}),
            [peerId]: nextState,
          },
          peerKeyChangeTokens: nextTokens,
        });
      }
    } catch {
      // VerificationStore read errors must not disrupt messaging.
    }
  }

  async function refreshAllPeerTrustStates(peerIds: string[]): Promise<void> {
    if (disposed) return;
    try {
      const records = await session.verificationStore.list();
      if (disposed) return;

      const nextStates: Record<string, VerificationState> = {
        ...(snapshot.peerTrustStates ?? {}),
      };
      const nextTokens: Record<string, string> = {
        ...(snapshot.peerKeyChangeTokens ?? {}),
      };

      for (const peerId of peerIds) {
        if (!(peerId in nextStates)) {
          nextStates[peerId] = "UNVERIFIED";
        }
      }

      for (const rec of records) {
        nextStates[rec.peerId] = rec.state;
        if (rec.state === "KEY_CHANGED") {
          nextTokens[rec.peerId] =
            rec.changedAt ?? nextTokens[rec.peerId] ?? `changed#${++keyChangeSeq}`;
        } else {
          delete nextTokens[rec.peerId];
        }
      }

      const prevStates = snapshot.peerTrustStates ?? {};
      const prevTokens = snapshot.peerKeyChangeTokens ?? {};
      const statesChanged =
        Object.keys(nextStates).length !== Object.keys(prevStates).length ||
        Object.entries(nextStates).some(([k, v]) => prevStates[k] !== v);
      const tokensChanged =
        Object.keys(nextTokens).length !== Object.keys(prevTokens).length ||
        Object.entries(nextTokens).some(([k, v]) => prevTokens[k] !== v);

      if (statesChanged || tokensChanged) {
        updateSnapshot({
          peerTrustStates: nextStates,
          peerKeyChangeTokens: nextTokens,
        });
      }
    } catch {
      // VerificationStore read errors must not disrupt messaging.
    }
  }

  async function recordToTimelineMessage(record: MessageRecord): Promise<TimelineMessage> {
    const clientMsgId = record.clientMsgId ?? null;
    const isConfirmed = clientMsgId === null || record.id !== clientMsgId;
    const serverId = isConfirmed ? record.id : null;
    const localKey = clientMsgId ?? record.id;
    const isOwn = record.senderId === userId;

    let text = "";
    let decodeFailed = false;

    if (record.deletedAt || record.retractedAt || record.decryptFailed) {
      text = UNDISPLAYABLE_MESSAGE_TEXT;
      decodeFailed = true;
    } else {
      const versions = await session.messageStore.getVersions(record.id);
      const latest = versions[versions.length - 1];
      if (!latest || !latest.plaintext) {
        text = UNDISPLAYABLE_MESSAGE_TEXT;
        decodeFailed = true;
      } else {
        try {
          const payload = decodeMessagePayload(latest.plaintext);
          if (payload.type === "TEXT") {
            text = payload.text;
          } else {
            text = UNDISPLAYABLE_MESSAGE_TEXT;
            decodeFailed = true;
          }
        } catch {
          text = UNDISPLAYABLE_MESSAGE_TEXT;
          decodeFailed = true;
        }
      }
    }

    const inMemoryReason =
      record.status === "FAILED"
        ? failedSendReasons.get(clientMsgId ?? record.id)
        : undefined;
    const errorCode =
      record.status === "FAILED"
        ? (inMemoryReason?.errorCode ?? record.sendErrorCode)
        : undefined;
    const errorMessage =
      record.status === "FAILED"
        ? (inMemoryReason?.errorMessage ?? record.sendErrorMessage)
        : undefined;

    if (isConfirmed && clientMsgId) {
      failedSendReasons.delete(clientMsgId);
      clearPendingAck(clientMsgId);
    }

    return {
      localKey,
      id: serverId,
      clientMsgId,
      conversationId: record.conversationId,
      senderId: record.senderId,
      isOwn,
      text,
      decodeFailed,
      createdAt: record.createdAt,
      deliveredAt: record.deliveredAt,
      status: record.status,
      errorCode,
      errorMessage,
    };
  }

  async function hydrateTimeline(
    conversationId: string,
    overrides?: Partial<
      Pick<ConversationTimelineState, "isLoadingInitial" | "isLoadingOlder" | "error">
    >,
  ): Promise<void> {
    if (disposed) return;
    const seq = (hydrateSeq.get(conversationId) ?? 0) + 1;
    hydrateSeq.set(conversationId, seq);
    const capturedPreviewSeq = bumpPreviewSeq(conversationId);

    const limit = getDisplayLimit(conversationId);
    let storedRecords: MessageRecord[];
    let historyState: Awaited<ReturnType<typeof session.messageStore.getHistoryState>>;
    try {
      [storedRecords, historyState] = await Promise.all([
        session.messageStore.listMessages(conversationId, { limit: limit + 1 }),
        session.messageStore.getHistoryState(conversationId),
      ]);
    } catch {
      return;
    }

    if (disposed || hydrateSeq.get(conversationId) !== seq) {
      return;
    }

    const hasMoreLocal = storedRecords.length > limit;
    const visibleRecords = hasMoreLocal ? storedRecords.slice(0, limit) : storedRecords;
    const mapped = await Promise.all(visibleRecords.map(recordToTimelineMessage));

    if (disposed || hydrateSeq.get(conversationId) !== seq) {
      return;
    }

    // Merge any synchronous optimistic bubbles not yet flushed into MessageStore.
    const seenClientIds = new Set(
      mapped.map((m) => m.clientMsgId).filter((v): v is string => v !== null),
    );
    const optMap = pendingOptimistic.get(conversationId);
    if (optMap) {
      for (const [cid, opt] of Array.from(optMap.entries())) {
        if (seenClientIds.has(cid)) {
          optMap.delete(cid);
        } else {
          mapped.push(opt);
        }
      }
      if (optMap.size === 0) {
        pendingOptimistic.delete(conversationId);
      }
    }

    mapped.sort(compareTimelineMessages);

    const current = getTimeline(conversationId);
    const hasMoreRemote = historyState ? !historyState.historyComplete : false;

    const latestRecord = visibleRecords[0];
    let nextPreview: ConversationPreview | null | undefined;
    if (previewSeq.get(conversationId) === capturedPreviewSeq) {
      let localPreview: ConversationPreview | null = null;
      let localIsUnconfirmedOwn = false;
      if (latestRecord) {
        localIsUnconfirmedOwn = isUnconfirmedOwnRecord(userId, latestRecord);
        const isOwn = latestRecord.senderId === userId;
        if (latestRecord.deletedAt) {
          localPreview = { kind: "deleted", text: "", isOwn, createdAt: latestRecord.createdAt };
        } else if (latestRecord.retractedAt) {
          localPreview = { kind: "retracted", text: "", isOwn, createdAt: latestRecord.createdAt };
        } else if (latestRecord.decryptFailed) {
          localPreview = {
            kind: "decrypt_failed",
            text: "",
            isOwn,
            createdAt: latestRecord.createdAt,
          };
        } else {
          const latestKey = latestRecord.clientMsgId ?? latestRecord.id;
          const latestMapped = mapped.find((m) => m.localKey === latestKey);
          if (!latestMapped || latestMapped.decodeFailed) {
            localPreview = {
              kind: "decrypt_failed",
              text: "",
              isOwn,
              createdAt: latestRecord.createdAt,
            };
          } else {
            const formatted = formatPreviewText(latestMapped.text);
            localPreview =
              formatted.length > 0
                ? {
                    kind: "message",
                    text: formatted,
                    isOwn,
                    isFailed: isOwn && latestRecord.status === "FAILED",
                    createdAt: latestRecord.createdAt,
                  }
                : {
                    kind: "decrypt_failed",
                    text: "",
                    isOwn,
                    createdAt: latestRecord.createdAt,
                  };
          }
        }
      }
      const conv = snapshot.conversations.find((c) => c.id === conversationId);
      if (conv) {
        const resolved = resolveConversationPreview(
          conv.lastMessageAt,
          localPreview,
          localIsUnconfirmedOwn,
          getNewestPendingOptimisticPreview(conversationId),
        );
        if (!previewsEqual(conv.lastMessagePreview, resolved)) {
          nextPreview = resolved;
        }
      }
    }

    const nextTimelines = {
      ...snapshot.timelines,
      [conversationId]: {
        messages: mapped,
        isLoadingInitial: overrides?.isLoadingInitial ?? current.isLoadingInitial,
        isLoadingOlder: overrides?.isLoadingOlder ?? current.isLoadingOlder,
        hasMoreOlder: hasMoreLocal || hasMoreRemote,
        error: overrides?.error !== undefined ? overrides.error : current.error,
      },
    };
    if (nextPreview !== undefined) {
      const idx = snapshot.conversations.findIndex((c) => c.id === conversationId);
      if (idx !== -1) {
        const nextConversations = [...snapshot.conversations];
        nextConversations[idx] = {
          ...nextConversations[idx],
          lastMessagePreview: nextPreview,
        };
        updateSnapshot({ timelines: nextTimelines, conversations: nextConversations });
        return;
      }
    }
    updateSnapshot({ timelines: nextTimelines });
  }

  // Cross-tab BroadcastChannel for updating inactive/sibling tab timelines from MessageStore.
  const channel = broadcastChannelFactory(`nullspace-sync-${userId}`);
  if (channel) {
    channel.onmessage = (event: MessageEvent) => {
      if (disposed) return;
      const data = event?.data as {
        type?: unknown;
        conversationId?: unknown;
        messageId?: unknown;
      } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "conv_updated" && typeof data.conversationId === "string") {
        void hydrateTimeline(data.conversationId);
      } else if (data.type === "delivered_sent" && typeof data.messageId === "string") {
        sentDeliveredIds.add(data.messageId);
        removeQueuedDelivered(data.messageId);
      } else if (data.type === "delivered_retry" && typeof data.messageId === "string") {
        if (!sentDeliveredConversations.has(data.messageId)) {
          sentDeliveredIds.delete(data.messageId);
        }
      }
    };
  }

  function notifyOtherTabs(conversationId: string): void {
    if (disposed || !channel) return;
    try {
      channel.postMessage({ type: "conv_updated", conversationId });
    } catch {
      // Ignore closed or unsupported channel errors.
    }
  }

  function notifyDeliveredSent(messageId: string): void {
    if (disposed || !channel) return;
    try {
      channel.postMessage({ type: "delivered_sent", messageId });
      broadcastedDeliveredIds.add(messageId);
    } catch {
      // Ignore closed or unsupported channel errors.
    }
  }

  function notifyDeliveredRetry(messageId: string): void {
    if (disposed || !channel) return;
    try {
      channel.postMessage({ type: "delivered_retry", messageId });
    } catch {
      // Ignore closed or unsupported channel errors.
    }
  }

  function removeQueuedDelivered(messageId: string): void {
    if (!queuedDeliveredIds.delete(messageId)) {
      return;
    }
    const idx = deliveredQueue.findIndex((item) => item.messageId === messageId);
    if (idx !== -1) {
      deliveredQueue.splice(idx, 1);
    }
  }

  function clearReceiptPaceTimer(): void {
    if (paceTimerId !== null) {
      timer.clearTimeout(paceTimerId);
      paceTimerId = null;
    }
  }

  function clearReceiptRetryTimer(messageId: string): void {
    const timerId = receiptRetryTimers.get(messageId);
    if (timerId !== undefined) {
      timer.clearTimeout(timerId);
      receiptRetryTimers.delete(messageId);
    }
  }

  function resetReceiptTracking(): void {
    receiptEpoch += 1;
    clearReceiptPaceTimer();
    for (const timerId of receiptRetryTimers.values()) {
      timer.clearTimeout(timerId);
    }
    receiptRetryTimers.clear();
    receiptRetryAttempts.clear();
    sentDeliveredConversations.clear();
    receiptSendTokens.clear();
    broadcastedDeliveredIds.clear();
    burstUsed = 0;
    sentDeliveredIds.clear();
    queuedDeliveredIds.clear();
    deliveredQueue.length = 0;
  }

  function dequeueNextReceipt(): { messageId: string; conversationId: string } | null {
    if (deliveredQueue.length === 0) {
      return null;
    }
    const activeId = snapshot.activeConversationId;
    let pickIdx = 0;
    if (activeId) {
      const openChatIdx = deliveredQueue.findIndex((item) => item.conversationId === activeId);
      if (openChatIdx !== -1) {
        pickIdx = openChatIdx;
      }
    }
    const [picked] = deliveredQueue.splice(pickIdx, 1);
    queuedDeliveredIds.delete(picked.messageId);
    return picked;
  }

  async function dispatchClientFrameImpl(
    frame: ClientFrame,
    send: (frame: ClientFrame) => void | Promise<void>,
  ): Promise<void> {
    if (disposed) {
      throw new Error("Messaging transport is closed.");
    }
    const wireBytes = textEncoder.encode(encodeClientFrame(frame)).byteLength;
    if (wireBytes > MAX_WIRE_FRAME_BYTES) {
      throw new Error(`Message size exceeds maximum ${MAX_WIRE_FRAME_BYTES} bytes.`);
    }
    if (frame.type === "MESSAGE") {
      armAckTimeout(frame.conversation_id, frame.client_msg_id);
      try {
        await send(frame);
      } catch (err) {
        clearPendingAck(frame.client_msg_id);
        throw err;
      }
      return;
    }
    await send(frame);
  }

  function sendReceiptFrame(item: { messageId: string; conversationId: string }): void {
    if (disposed || !sendFrame || snapshot.connectionStatus !== "authenticated") {
      return;
    }
    if (sentDeliveredIds.has(item.messageId)) {
      return;
    }
    let frame: ClientFrame;
    try {
      frame = deliveredFrame(item.messageId);
    } catch {
      return;
    }
    const sendEpoch = receiptEpoch;
    const sendToken = ++nextReceiptSendToken;
    sentDeliveredIds.add(item.messageId);
    sentDeliveredConversations.set(item.messageId, item.conversationId);
    receiptSendTokens.set(item.messageId, sendToken);
    void dispatchClientFrameImpl(frame, sendFrame)
      .then(() => {
        if (
          !disposed &&
          sendEpoch === receiptEpoch &&
          receiptSendTokens.get(item.messageId) === sendToken
        ) {
          notifyDeliveredSent(item.messageId);
        }
      })
      .catch(() => {
        // Failed send must not be treated as delivered; keep eligible for retry/sync.
        if (
          sendEpoch === receiptEpoch &&
          receiptSendTokens.get(item.messageId) === sendToken
        ) {
          receiptSendTokens.delete(item.messageId);
          sentDeliveredConversations.delete(item.messageId);
          sentDeliveredIds.delete(item.messageId);
        }
      });
  }

  function handleRateLimitedReceipt(messageId: string, conversationId: string): void {
    clearReceiptRetryTimer(messageId);
    receiptSendTokens.delete(messageId);
    sentDeliveredConversations.delete(messageId);
    sentDeliveredIds.delete(messageId);
    if (broadcastedDeliveredIds.delete(messageId)) {
      notifyDeliveredRetry(messageId);
    }

    const attempts = receiptRetryAttempts.get(messageId) ?? 0;
    if (
      disposed ||
      snapshot.connectionStatus !== "authenticated" ||
      attempts >= receiptMaxRetries
    ) {
      return;
    }

    receiptRetryAttempts.set(messageId, attempts + 1);
    const delayMs = receiptRetryBaseMs * 2 ** attempts;
    const retryEpoch = receiptEpoch;
    const timerId = timer.setTimeout(() => {
      receiptRetryTimers.delete(messageId);
      if (
        disposed ||
        retryEpoch !== receiptEpoch ||
        snapshot.connectionStatus !== "authenticated" ||
        sentDeliveredIds.has(messageId) ||
        queuedDeliveredIds.has(messageId)
      ) {
        return;
      }
      deliveredQueue.push({ messageId, conversationId });
      queuedDeliveredIds.set(messageId, conversationId);
      pumpReceiptQueue();
    }, delayMs);
    receiptRetryTimers.set(messageId, timerId);
  }

  function onReceiptPaceTick(): void {
    paceTimerId = null;
    if (disposed || !sendFrame || snapshot.connectionStatus !== "authenticated") {
      return;
    }
    while (deliveredQueue.length > 0) {
      const next = dequeueNextReceipt();
      if (!next) break;
      if (sentDeliveredIds.has(next.messageId)) continue;
      sendReceiptFrame(next);
      scheduleReceiptPaceTimer();
      return;
    }
    burstUsed = 0;
  }

  function scheduleReceiptPaceTimer(): void {
    if (paceTimerId !== null || disposed) {
      return;
    }
    paceTimerId = timer.setTimeout(onReceiptPaceTick, receiptPaceMs);
  }

  function pumpReceiptQueue(): void {
    if (disposed || !sendFrame || snapshot.connectionStatus !== "authenticated") {
      return;
    }
    while (deliveredQueue.length > 0 && burstUsed < receiptBurstLimit) {
      const next = dequeueNextReceipt();
      if (!next) break;
      if (sentDeliveredIds.has(next.messageId)) continue;
      burstUsed += 1;
      sendReceiptFrame(next);
    }
    if (deliveredQueue.length > 0 || burstUsed > 0) {
      scheduleReceiptPaceTimer();
    }
  }

  async function isMessageDurablyStored(messageId: string): Promise<boolean> {
    try {
      const versions = await session.messageStore.getVersions(messageId);
      if (versions.some((v) => v.versionNo === 1)) {
        return true;
      }
      const [failedEnv, record] = await Promise.all([
        session.messageStore.getFailedEnvelope(messageId),
        session.messageStore.getMessage(messageId),
      ]);
      return Boolean(failedEnv && record);
    } catch {
      return false;
    }
  }

  async function enqueueReceiptIfEligible(
    conversationId: string,
    messageId: string,
    senderId: string,
    serverMeta?: { serverDeliveredAt?: string | null; serverStatus?: string },
  ): Promise<boolean> {
    if (disposed || !sendFrame) return false;
    if (senderId === userId) return false;
    if (
      serverMeta?.serverDeliveredAt !== undefined &&
      serverMeta.serverDeliveredAt !== null
    ) {
      return false;
    }
    if (serverMeta?.serverStatus === "DELIVERED") {
      return false;
    }
    if (sentDeliveredIds.has(messageId) || queuedDeliveredIds.has(messageId)) {
      return false;
    }
    if (snapshot.connectionStatus !== "authenticated") {
      return false;
    }
    const stored = await isMessageDurablyStored(messageId);
    if (!stored) {
      return false;
    }
    if (
      disposed ||
      snapshot.connectionStatus !== "authenticated" ||
      sentDeliveredIds.has(messageId) ||
      queuedDeliveredIds.has(messageId)
    ) {
      return false;
    }
    deliveredQueue.push({ messageId, conversationId });
    queuedDeliveredIds.set(messageId, conversationId);
    return true;
  }

  async function applyHistoryDeliveryMetadata(
    messages: ServerHistoryMessage[],
  ): Promise<void> {
    for (const m of messages) {
      if (disposed) return;
      if (m.senderId === userId && m.deliveredAt !== null) {
        await session.messageStore.setDeliveredAt(m.id, m.deliveredAt).catch(() => {});
      }
    }
    if (pendingDelivered.size === 0) {
      return;
    }
    for (const [messageId, deliveredAt] of Array.from(pendingDelivered.entries())) {
      if (disposed) return;
      let exists = false;
      try {
        exists = Boolean(await session.messageStore.getMessage(messageId));
      } catch {
        exists = false;
      }
      if (exists) {
        pendingDelivered.delete(messageId);
        await session.messageStore.setStatus(messageId, "DELIVERED").catch(() => {});
        await session.messageStore.setDeliveredAt(messageId, deliveredAt).catch(() => {});
      }
    }
  }

  async function queueReceiptsForHistoryMessages(
    conversationId: string,
    messages: ServerHistoryMessage[],
  ): Promise<void> {
    if (disposed || !sendFrame || snapshot.connectionStatus !== "authenticated") {
      return;
    }
    let queuedAny = false;
    for (const m of messages) {
      if (disposed) return;
      if (m.senderId === userId) continue;
      if (m.deliveredAt !== null || m.readAt !== null || m.status === "DELIVERED") continue;
      const isDeleted = m.versions.some((v) => v.action === "DELETE" || v.erasedAt !== null);
      if (isDeleted) continue;
      const queued = await enqueueReceiptIfEligible(conversationId, m.id, m.senderId, {
        serverDeliveredAt: m.deliveredAt,
        serverStatus: m.status,
      });
      if (queued) {
        queuedAny = true;
      }
    }
    if (queuedAny) {
      pumpReceiptQueue();
    }
  }

  async function findConversationIdForMessage(
    messageId?: string,
    clientMsgId?: string,
  ): Promise<string | null> {
    if (messageId) {
      try {
        const rec = await session.messageStore.getMessage(messageId);
        if (rec) return rec.conversationId;
      } catch {
        // Ignore IDB lookup errors.
      }
    }
    if (clientMsgId) {
      try {
        const rec = await session.messageStore.getByClientMsgId(clientMsgId);
        if (rec) return rec.conversationId;
      } catch {
        // Ignore IDB lookup errors.
      }
    }
    for (const [cid, tl] of Object.entries(snapshot.timelines)) {
      if (
        tl.messages.some(
          (m) =>
            (messageId && m.id === messageId) ||
            (clientMsgId && m.clientMsgId === clientMsgId),
        )
      ) {
        return cid;
      }
    }
    return null;
  }

  // Subscribe to SecureMessenger and Verification events.
  const unsubMessage = session.messenger.on("message", (record) => {
    if (disposed) return;
    if (record.senderId === userId) {
      // Own outgoing message persisted into MessageStore.
      void hydrateTimeline(record.conversationId);
    } else {
      // Incoming message decrypted outside processIncomingMessageFrame (e.g. failed envelope retry).
      void refreshPreviewForConversation(record.conversationId);
    }
  });

  const unsubUpdate = session.messenger.on("update", (data) => {
    if (disposed || !data) return;
    if (data.status === "FAILED" && data.clientMsgId && !failedSendReasons.has(data.clientMsgId)) {
      const reason = {
        errorCode: data.code ?? "send_failed",
        errorMessage: data.code
          ? formatServerErrorMessage(data.code, data.detail)
          : "Message could not be sent.",
      };
      failedSendReasons.set(data.clientMsgId, reason);
      if (data.code) {
        void session.messageStore
          .setSendFailure(data.clientMsgId, reason)
          .catch(() => {});
      }
    }
    if (data.messageId && suppressUpdateHydrate.has(data.messageId)) {
      return;
    }
    void (async () => {
      const cid = await findConversationIdForMessage(data.messageId, data.clientMsgId);
      if (cid && !disposed) {
        await hydrateTimeline(cid);
      }
    })();
  });

  const unsubDecryptFailed = session.messenger.on("decryptFailed", (data) => {
    if (disposed || !data) return;
    void (async () => {
      const cid = data.conversationId ?? (await findConversationIdForMessage(data.messageId));
      if (cid && !disposed) {
        await hydrateTimeline(cid);
      }
    })();
  });

  const unsubOrphan = session.messenger.on("orphanEvent", (data) => {
    if (disposed || !data) return;
    const activeId = snapshot.activeConversationId;
    if (activeId) {
      historyRefreshNeeded.add(activeId);
      void loadInitialMessages(activeId);
    }
  });

  const unsubKeyChanged = session.onKeyChanged((event, record) => {
    if (disposed) return;
    keyChangeSeq += 1;
    const token = `${record.changedAt ?? "changed"}#${keyChangeSeq}`;
    updateSnapshot({
      peerTrustStates: {
        ...(snapshot.peerTrustStates ?? {}),
        [event.peerId]: record.state,
      },
      peerKeyChangeTokens: {
        ...(snapshot.peerKeyChangeTokens ?? {}),
        [event.peerId]: token,
      },
    });
  });

  async function processServerFrame(frame: ServerFrame): Promise<void> {
    if (disposed) return;

    if (frame.type === "MESSAGE") {
      await processIncomingMessageFrame(frame);
      return;
    }

    if (frame.type === "ACK") {
      clearPendingAck(frame.client_msg_id);
      failedSendReasons.delete(frame.client_msg_id);
      const hasBufferedDelivered = pendingDelivered.has(frame.message_id);
      if (hasBufferedDelivered) {
        suppressUpdateHydrate.add(frame.message_id);
      }
      try {
        await session.handleServerFrame(frame);
      } finally {
        if (hasBufferedDelivered) {
          suppressUpdateHydrate.delete(frame.message_id);
        }
      }
      if (disposed) return;
      const bufferedDeliveredAt = pendingDelivered.get(frame.message_id);
      if (bufferedDeliveredAt !== undefined) {
        pendingDelivered.delete(frame.message_id);
        await session.messageStore.setStatus(frame.message_id, "DELIVERED").catch(() => {});
        await session.messageStore
          .setDeliveredAt(frame.message_id, bufferedDeliveredAt)
          .catch(() => {});
        if (disposed) return;
      }
      const cid = await findConversationIdForMessage(frame.message_id, frame.client_msg_id);
      if (cid) {
        await hydrateTimeline(cid);
        touchConversationActivity(cid, frame.created_at, false);
        notifyOtherTabs(cid);
      }
      return;
    }

    if (frame.type === "ERROR") {
      if (frame.code === "rate_limited" && frame.message_id && !frame.client_msg_id) {
        const receiptConversationId = sentDeliveredConversations.get(frame.message_id);
        if (receiptConversationId) {
          handleRateLimitedReceipt(frame.message_id, receiptConversationId);
          return;
        }
      }
      if (frame.client_msg_id) {
        clearPendingAck(frame.client_msg_id);
        const reason = {
          errorCode: frame.code,
          errorMessage: formatServerErrorMessage(frame.code, frame.detail),
        };
        failedSendReasons.set(frame.client_msg_id, reason);
        await session.messageStore
          .setSendFailure(frame.client_msg_id, reason)
          .catch(() => {});
      }
      await session.handleServerFrame(frame);
      if (disposed) return;
      if (frame.client_msg_id) {
        const cid = await findConversationIdForMessage(undefined, frame.client_msg_id);
        if (cid) {
          await hydrateTimeline(cid);
        }
      }
      return;
    }

    if (frame.type === "DELIVERED") {
      let existing: MessageRecord | undefined;
      try {
        existing = await session.messageStore.getMessage(frame.message_id);
      } catch {
        existing = undefined;
      }
      if (!existing) {
        pendingDelivered.set(frame.message_id, frame.delivered_at);
        return;
      }
      suppressUpdateHydrate.add(frame.message_id);
      try {
        await session.handleServerFrame(frame);
      } finally {
        suppressUpdateHydrate.delete(frame.message_id);
      }
      if (disposed) return;
      await session.messageStore
        .setDeliveredAt(frame.message_id, frame.delivered_at)
        .catch(() => {});
      if (disposed) return;
      const cid =
        existing.conversationId ?? (await findConversationIdForMessage(frame.message_id));
      if (cid) {
        await hydrateTimeline(cid);
        notifyOtherTabs(cid);
      }
      return;
    }

    if (
      frame.type === "READ" ||
      frame.type === "EDIT" ||
      frame.type === "DELETE" ||
      frame.type === "RETRACT"
    ) {
      await session.handleServerFrame(frame);
      if (disposed) return;
      const cid = await findConversationIdForMessage(frame.message_id);
      if (cid) {
        await hydrateTimeline(cid);
        notifyOtherTabs(cid);
      }
      return;
    }

    await session.handleServerFrame(frame);
  }

  async function processIncomingMessageFrame(frame: ServerMessageFrame): Promise<void> {
    const knownConversation = snapshot.conversations.some((c) => c.id === frame.conversation_id);
    if (!knownConversation) {
      void refreshConversations();
    }

    const alreadyInTimeline =
      processedLiveMessageIds.has(frame.message_id) ||
      getTimeline(frame.conversation_id).messages.some((m) => m.id === frame.message_id);
    processedLiveMessageIds.add(frame.message_id);

    let existedInStoreBefore = false;
    try {
      existedInStoreBefore = Boolean(await session.messageStore.getMessage(frame.message_id));
    } catch {
      existedInStoreBefore = false;
    }

    await session.handleServerFrame(frame);
    if (disposed) return;

    if (frame.sender_id !== userId) {
      const queued = await enqueueReceiptIfEligible(
        frame.conversation_id,
        frame.message_id,
        frame.sender_id,
      );
      if (queued) {
        pumpReceiptQueue();
      }
    }

    if (!existedInStoreBefore) {
      bumpDisplayLimit(frame.conversation_id, 1);
    }

    await hydrateTimeline(frame.conversation_id);
    if (disposed) return;

    if (frame.sender_id !== userId) {
      await refreshPeerTrustState(frame.sender_id);
    }

    const isNewForThisTab = !alreadyInTimeline;
    const isUnread =
      isNewForThisTab &&
      frame.sender_id !== userId &&
      frame.conversation_id !== snapshot.activeConversationId;

    if (
      isNewForThisTab &&
      frame.sender_id !== userId &&
      frame.conversation_id === snapshot.activeConversationId
    ) {
      saveUnreadEntry(frame.conversation_id, 0, frame.created_at);
    }
    if (isNewForThisTab) {
      touchConversationActivity(frame.conversation_id, frame.created_at, isUnread);
    }
    notifyOtherTabs(frame.conversation_id);
  }

  function enqueueFrame(frame: ServerFrame): void {
    frameChain = frameChain
      .then(() => processServerFrame(frame))
      .catch(() => {
        // Never allow one frame error to break the incoming frame chain.
      });
  }

  async function resolvePeerIdForSync(conversationId: string): Promise<string | null> {
    const existing = getPeerIdForConversation(conversationId);
    if (existing) return existing;

    if (inFlightConversationsRefresh) {
      await inFlightConversationsRefresh;
      const afterWait = getPeerIdForConversation(conversationId);
      if (afterWait) return afterWait;
    }

    await refreshConversations();
    return getPeerIdForConversation(conversationId);
  }

  async function loadInitialMessages(conversationId: string): Promise<void> {
    if (disposed) return;
    const seq = (initialRequestSeq.get(conversationId) ?? 0) + 1;
    initialRequestSeq.set(conversationId, seq);

    await hydrateTimeline(conversationId, { isLoadingInitial: true, error: null });
    if (disposed || initialRequestSeq.get(conversationId) !== seq) return;

    await sessionReadyPromise;
    if (disposed || initialRequestSeq.get(conversationId) !== seq) return;

    const peerId = await resolvePeerIdForSync(conversationId);
    if (disposed || initialRequestSeq.get(conversationId) !== seq) return;

    if (!peerId) {
      const current = getTimeline(conversationId);
      setTimeline(conversationId, {
        ...current,
        isLoadingInitial: false,
      });
      return;
    }

    void refreshPeerTrustState(peerId);

    const fetchedMessages: ServerHistoryMessage[] = [];
    const syncRes = await session.syncConversation(conversationId, peerId, {
      fetchPage: async (cid, opts) => {
        const page = await api.fetchMessages(cid, opts);
        fetchedMessages.push(...page);
        return page;
      },
      pageSize,
      maxPages: maxSyncPages,
    });

    if (disposed || initialRequestSeq.get(conversationId) !== seq) {
      return;
    }

    if (syncRes.status === "skipped") {
      await hydrateTimeline(conversationId, {
        isLoadingInitial: false,
        error: syncRes.reason || "Unable to load messages.",
      });
      return;
    }

    syncedConversations.add(conversationId);
    historyRefreshNeeded.delete(conversationId);

    await applyHistoryDeliveryMetadata(fetchedMessages);
    if (disposed || initialRequestSeq.get(conversationId) !== seq) {
      return;
    }

    await refreshPeerTrustState(peerId);
    await hydrateTimeline(conversationId, {
      isLoadingInitial: false,
      isLoadingOlder: false,
      error: null,
    });

    if (disposed || initialRequestSeq.get(conversationId) !== seq) {
      return;
    }

    await queueReceiptsForHistoryMessages(conversationId, fetchedMessages);
    if (disposed || initialRequestSeq.get(conversationId) !== seq) {
      return;
    }

    const timeline = getTimeline(conversationId);
    const newestServer = [...timeline.messages].reverse().find((m) => m.id !== null);
    if (newestServer) {
      if (conversationId === snapshot.activeConversationId) {
        saveUnreadEntry(conversationId, 0, newestServer.createdAt);
      }
      touchConversationActivity(conversationId, newestServer.createdAt, false);
    }
  }

  async function refreshConversations(): Promise<void> {
    if (disposed) return;

    const seq = ++conversationsRefreshSeq;
    updateSnapshot({
      conversationsLoading: snapshot.conversations.length === 0,
      conversationsError: null,
    });

    const run = (async () => {
      try {
        const records = await api.listConversations();
        if (disposed || seq !== conversationsRefreshSeq) return;

        const existingById = new Map(snapshot.conversations.map((c) => [c.id, c]));
        const items: ConversationItem[] = records.map((rec) => {
          const prev = existingById.get(rec.id);
          const pending = pendingConversationActivity.get(rec.id);
          if (pending) {
            pendingConversationActivity.delete(rec.id);
          }
          // Backend `unread_count` is intentionally ignored; unread counts are maintained locally per user.
          const baseUnread = prev ? prev.unreadCount : getStoredUnreadCount(rec.id);
          const unreadCount =
            rec.id === snapshot.activeConversationId
              ? 0
              : baseUnread + (pending?.unreadDelta ?? 0);
          if (pending && rec.id !== snapshot.activeConversationId) {
            saveUnreadEntry(rec.id, unreadCount);
          }
          return {
            id: rec.id,
            peer: rec.peer,
            createdAt: rec.createdAt,
            lastMessageAt: maxTimestamp(rec.lastMessageAt, prev?.lastMessageAt, pending?.lastMessageAt),
            unreadCount,
            lastMessagePreview: prev?.lastMessagePreview ?? null,
          };
        });
        items.sort(compareConversationsNewestFirst);
        updateSnapshot({
          conversations: items,
          conversationsLoading: false,
          conversationsError: null,
        });

        await Promise.all([
          refreshPreviewsForConversations(items.map((item) => item.id)),
          refreshAllPeerTrustStates(items.map((item) => item.peer.user_id)),
        ]);
      } catch (err) {
        if (disposed || seq !== conversationsRefreshSeq) return;
        updateSnapshot({
          conversationsLoading: false,
          conversationsError:
            err instanceof ChatApiError
              ? err.message
              : "Unable to load conversations.",
        });
      }
    })();

    inFlightConversationsRefresh = run;
    try {
      await run;
    } finally {
      if (inFlightConversationsRefresh === run) {
        inFlightConversationsRefresh = null;
      }
    }
  }

  function markConversationRead(conversationId: string): void {
    if (disposed) return;
    const pending = pendingConversationActivity.get(conversationId);
    if (pending && pending.unreadDelta > 0) {
      pendingConversationActivity.set(conversationId, { ...pending, unreadDelta: 0 });
    }
    const conv = snapshot.conversations.find((c) => c.id === conversationId);
    const timeline = getTimeline(conversationId);
    const newestServerMsg = [...timeline.messages].reverse().find((m) => m.id !== null);
    const readCursor = maxTimestamp(conv?.lastMessageAt, newestServerMsg?.createdAt);
    saveUnreadEntry(conversationId, 0, readCursor);

    const idx = snapshot.conversations.findIndex((c) => c.id === conversationId);
    if (idx === -1 || snapshot.conversations[idx].unreadCount === 0) {
      return;
    }
    const nextConversations = [...snapshot.conversations];
    nextConversations[idx] = { ...nextConversations[idx], unreadCount: 0 };
    updateSnapshot({ conversations: nextConversations });
  }

  function markConversationForRefresh(conversationId: string): void {
    const timeline = getTimeline(conversationId);
    const hasSynced = syncedConversations.has(conversationId);
    if (!hasSynced && timeline.messages.length === 0) {
      return;
    }
    historyRefreshNeeded.add(conversationId);
  }

  function cleanupTimersAndListeners(): void {
    disposed = true;
    for (const pending of pendingAcks.values()) {
      timer.clearTimeout(pending.timerId);
    }
    pendingAcks.clear();
    pendingConversationActivity.clear();
    pendingOptimistic.clear();
    failedSendReasons.clear();
    pendingFrames.length = 0;
    pendingDelivered.clear();
    previewSeq.clear();
    resetReceiptTracking();
    listeners.clear();
    unsubMessage();
    unsubUpdate();
    unsubDecryptFailed();
    unsubOrphan();
    unsubKeyChanged();
    if (channel) {
      channel.onmessage = null;
      channel.close();
    }
  }

  const unregisterUnreadCleanup = registerUnreadCleanup(userId, () => {
    loggedOut = true;
    unreadMap = {};
    previewSeq.clear();
    pendingOptimistic.clear();
    snapshot = { ...snapshot, drafts: {}, conversations: [] };
    if (userId && resolvedStorage) {
      try {
        resolvedStorage.removeItem(getUnreadStorageKey(userId));
      } catch {
        // Best-effort cleanup.
      }
    }
    cleanupTimersAndListeners();
  });

  function sendOptimisticViaMessenger(
    conversationId: string,
    peerId: string,
    clientMsgId: string,
    text: string,
    isRetry: boolean,
  ): void {
    const promise = isRetry
      ? session.messenger.retrySend(clientMsgId, peerId)
      : session.messenger.sendText(conversationId, peerId, text, { clientMsgId });

    void promise
      .then(() => {
        if (!disposed) {
          notifyOtherTabs(conversationId);
          void refreshPeerTrustState(peerId);
        }
      })
      .catch((err) => {
        clearPendingAck(clientMsgId);
        if (disposed) return;
        const mapped = mapEncryptOrSendFailure(err);
        markPendingBubbleFailed(conversationId, clientMsgId, mapped.errorCode, mapped.errorMessage);
        if (mapped.errorCode === "identity_changed") {
          void refreshPeerTrustState(peerId);
        }
      });
  }

  return {
    getSnapshot(): MessagingTransportSnapshot {
      return snapshot;
    },

    subscribe(listener: (s: MessagingTransportSnapshot) => void): () => void {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    markSessionReady(nextKeysStatus: KeysStatus): void {
      keysStatus = nextKeysStatus;
      if (disposed || sessionReady) return;
      sessionReady = true;
      resolveSessionReady();
      if (pendingFrames.length > 0) {
        const queued = pendingFrames.splice(0, pendingFrames.length);
        for (const frame of queued) {
          enqueueFrame(frame);
        }
      }
    },

    setKeysStatus(nextKeysStatus: KeysStatus): void {
      keysStatus = nextKeysStatus;
    },

    dispatchClientFrame: dispatchClientFrameImpl,

    handleServerFrame(frame: ServerFrame): void {
      if (disposed) return;
      if (
        sessionReady &&
        frame.type === "ERROR" &&
        frame.code === "rate_limited" &&
        frame.message_id &&
        !frame.client_msg_id
      ) {
        const receiptConversationId = sentDeliveredConversations.get(frame.message_id);
        if (receiptConversationId) {
          handleRateLimitedReceipt(frame.message_id, receiptConversationId);
          return;
        }
      }
      if (!sessionReady) {
        pendingFrames.push(frame);
        return;
      }
      enqueueFrame(frame);
    },

    handleConnectionStatus(nextStatus: ConnectionStatus): void {
      if (disposed) return;
      const prevStatus = snapshot.connectionStatus;
      if (prevStatus !== nextStatus) {
        updateSnapshot({ connectionStatus: nextStatus });
      }

      if (nextStatus !== "authenticated") {
        resetReceiptTracking();
        for (const [clientMsgId, pending] of Array.from(pendingAcks.entries())) {
          clearPendingAck(clientMsgId);
          markPendingBubbleFailed(
            pending.conversationId,
            clientMsgId,
            "connection_lost",
            "Connection lost before confirmation. Retry when connected.",
          );
        }
        return;
      }

      if (prevStatus !== "authenticated") {
        const knownConversationIds = new Set<string>([
          ...syncedConversations,
          ...Object.keys(snapshot.timelines),
          ...snapshot.conversations.map((c) => c.id),
        ]);
        for (const convId of knownConversationIds) {
          if (convId === snapshot.activeConversationId) continue;
          markConversationForRefresh(convId);
          const tl = snapshot.timelines[convId];
          if (tl?.isLoadingInitial) {
            initialRequestSeq.set(convId, (initialRequestSeq.get(convId) ?? 0) + 1);
            setTimeline(convId, { ...tl, isLoadingInitial: false });
          }
        }

        void refreshConversations();
        if (snapshot.activeConversationId) {
          markConversationForRefresh(snapshot.activeConversationId);
          void loadInitialMessages(snapshot.activeConversationId);
        }
      }
    },

    setActiveConversation(conversationId: string | null): void {
      if (disposed) return;
      if (snapshot.activeConversationId !== conversationId) {
        updateSnapshot({ activeConversationId: conversationId });
      }
      if (!conversationId) return;

      const peerId = getPeerIdForConversation(conversationId);
      if (peerId) {
        void refreshPeerTrustState(peerId);
      }

      markConversationRead(conversationId);
      const timeline = getTimeline(conversationId);
      const needsHistory =
        !syncedConversations.has(conversationId) || historyRefreshNeeded.has(conversationId);
      if (needsHistory && !timeline.isLoadingInitial) {
        void loadInitialMessages(conversationId);
      } else {
        void hydrateTimeline(conversationId);
      }
    },

    refreshConversations,

    async startConversation(peerId: string): Promise<ConversationItem> {
      const record = await api.createConversation(peerId);
      if (disposed) {
        return {
          id: record.id,
          peer: record.peer,
          createdAt: record.createdAt,
          lastMessageAt: record.lastMessageAt,
          unreadCount: 0,
        };
      }
      const prev = snapshot.conversations.find((c) => c.id === record.id);
      const pending = pendingConversationActivity.get(record.id);
      if (pending) {
        pendingConversationActivity.delete(record.id);
      }
      const baseUnread = prev ? prev.unreadCount : getStoredUnreadCount(record.id);
      const unreadCount =
        record.id === snapshot.activeConversationId
          ? 0
          : baseUnread + (pending?.unreadDelta ?? 0);
      if (pending && record.id !== snapshot.activeConversationId) {
        saveUnreadEntry(record.id, unreadCount);
      }
      const item: ConversationItem = {
        id: record.id,
        peer: record.peer,
        createdAt: record.createdAt,
        lastMessageAt: maxTimestamp(record.lastMessageAt, prev?.lastMessageAt, pending?.lastMessageAt),
        unreadCount,
        lastMessagePreview: prev?.lastMessagePreview ?? null,
      };
      const filtered = snapshot.conversations.filter((c) => c.id !== item.id);
      const nextConversations = [item, ...filtered].sort(compareConversationsNewestFirst);
      updateSnapshot({ conversations: nextConversations });
      void refreshPreviewForConversation(item.id);
      void refreshPeerTrustState(record.peer.user_id);
      return item;
    },

    async loadOlderMessages(conversationId: string): Promise<void> {
      if (disposed) return;
      const current = getTimeline(conversationId);
      if (current.isLoadingOlder || current.isLoadingInitial || !current.hasMoreOlder) {
        return;
      }

      const seq = (olderRequestSeq.get(conversationId) ?? 0) + 1;
      olderRequestSeq.set(conversationId, seq);
      setTimeline(conversationId, { ...current, isLoadingOlder: true, error: null });

      try {
        const currentLimit = getDisplayLimit(conversationId);
        const probe = await session.messageStore.listMessages(conversationId, {
          limit: currentLimit + 1,
        });
        if (disposed || olderRequestSeq.get(conversationId) !== seq) return;

        if (probe.length > currentLimit) {
          displayLimits.set(conversationId, currentLimit + pageSize);
          await hydrateTimeline(conversationId, { isLoadingOlder: false, error: null });
          return;
        }

        const historyState = await session.messageStore.getHistoryState(conversationId);
        const peerId = getPeerIdForConversation(conversationId);
        const oldestServerId =
          historyState?.oldest?.id ?? current.messages.find((m) => m.id !== null)?.id;

        if (!peerId || !oldestServerId || historyState?.historyComplete) {
          await hydrateTimeline(conversationId, { isLoadingOlder: false, error: null });
          return;
        }

        const page = await api.fetchMessages(conversationId, {
          before: oldestServerId,
          limit: pageSize,
        });
        if (disposed || olderRequestSeq.get(conversationId) !== seq) return;

        if (page.length > 0) {
          await session.messenger.reconcileHistory(peerId, page);
          if (disposed || olderRequestSeq.get(conversationId) !== seq) return;
          await applyHistoryDeliveryMetadata(page);
          if (disposed || olderRequestSeq.get(conversationId) !== seq) return;
          let oldest = page[0];
          for (const m of page) {
            if (
              m.createdAt < oldest.createdAt ||
              (m.createdAt === oldest.createdAt && m.id < oldest.id)
            ) {
              oldest = m;
            }
          }
          await session.messageStore.setHistoryState(conversationId, {
            oldest: { createdAt: oldest.createdAt, id: oldest.id },
            historyComplete: page.length < pageSize,
          });
          displayLimits.set(conversationId, currentLimit + page.length);
        } else {
          await session.messageStore.setHistoryState(conversationId, {
            oldest: historyState?.oldest ?? null,
            historyComplete: true,
          });
        }

        await hydrateTimeline(conversationId, { isLoadingOlder: false, error: null });
        if (page.length > 0 && !disposed && olderRequestSeq.get(conversationId) === seq) {
          await queueReceiptsForHistoryMessages(conversationId, page);
        }
      } catch (err) {
        if (disposed || olderRequestSeq.get(conversationId) !== seq) return;
        const latest = getTimeline(conversationId);
        setTimeline(conversationId, {
          ...latest,
          isLoadingOlder: false,
          error: err instanceof ChatApiError ? err.message : "Unable to load older messages.",
        });
      }
    },

    async retryLoadMessages(conversationId: string): Promise<void> {
      await loadInitialMessages(conversationId);
    },

    sendMessage(conversationId: string, text: string): SendMessageResult {
      if (disposed) {
        return { ok: false, error: "Messaging transport is closed." };
      }
      if (keysStatus === "missing_local_keys") {
        return {
          ok: false,
          error: "Encryption keys are missing on this browser. Sending is disabled.",
        };
      }
      if (!sessionReady) {
        return { ok: false, error: "Encryption session is initializing. Please wait." };
      }
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, error: "Not connected. Wait for connection to send." };
      }

      const peerId = getPeerIdForConversation(conversationId);
      if (!peerId) {
        return { ok: false, error: "Conversation peer is not available yet." };
      }

      try {
        const json = encodeMessagePayload({ type: "TEXT", text });
        if (textEncoder.encode(json).byteLength > MAX_BODY_BYTES) {
          return {
            ok: false,
            error: `Message size exceeds maximum ${MAX_BODY_BYTES} bytes.`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof MessagePayloadError
              ? err.message
              : "Message cannot be encoded.",
        };
      }

      const clientMsgId = newId();
      const optimistic: TimelineMessage = {
        localKey: clientMsgId,
        id: null,
        clientMsgId,
        conversationId,
        senderId: userId,
        isOwn: true,
        text,
        decodeFailed: false,
        createdAt: nextCreatedAt(),
        status: "SENDING",
      };

      let optMap = pendingOptimistic.get(conversationId);
      if (!optMap) {
        optMap = new Map();
        pendingOptimistic.set(conversationId, optMap);
      }
      optMap.set(clientMsgId, optimistic);
      bumpDisplayLimit(conversationId, 1);

      bumpPreviewSeq(conversationId);
      const optimisticPreview: ConversationPreview = {
        kind: "message",
        text: formatPreviewText(text),
        isOwn: true,
        isFailed: false,
        createdAt: optimistic.createdAt,
      };
      const nextConversations = snapshot.conversations.map((conv) =>
        conv.id === conversationId
          ? { ...conv, lastMessagePreview: optimisticPreview }
          : conv,
      );
      const timeline = getTimeline(conversationId);
      const nextMessages = [...timeline.messages, optimistic].sort(compareTimelineMessages);
      const nextDrafts = draftStore.clear(conversationId);
      updateSnapshot({
        drafts: nextDrafts,
        conversations: nextConversations,
        timelines: {
          ...snapshot.timelines,
          [conversationId]: { ...timeline, messages: nextMessages },
        },
      });

      sendOptimisticViaMessenger(conversationId, peerId, clientMsgId, text, false);
      return { ok: true, clientMsgId };
    },

    retryMessage(conversationId: string, clientMsgId: string): SendMessageResult {
      if (disposed) {
        return { ok: false, error: "Messaging transport is closed." };
      }
      if (keysStatus === "missing_local_keys") {
        return {
          ok: false,
          error: "Encryption keys are missing on this browser. Sending is disabled.",
        };
      }
      if (!sessionReady) {
        return { ok: false, error: "Encryption session is initializing. Please wait." };
      }
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, error: "Not connected. Wait for connection to retry." };
      }

      const peerId = getPeerIdForConversation(conversationId);
      if (!peerId) {
        return { ok: false, error: "Conversation peer is not available yet." };
      }

      const timeline = getTimeline(conversationId);
      const target = timeline.messages.find(
        (m) => m.clientMsgId === clientMsgId && m.status === "FAILED" && m.id === null,
      );
      if (!target) {
        return { ok: false, error: "Failed message not found for retry." };
      }

      failedSendReasons.delete(clientMsgId);
      updateOptimisticInSnapshot(conversationId, clientMsgId, (msg) => ({
        ...msg,
        status: "SENDING",
        errorCode: undefined,
        errorMessage: undefined,
      }));
      syncPreviewForOwnMessage(conversationId, {
        text: target.text,
        createdAt: target.createdAt,
        isFailed: false,
      });

      sendOptimisticViaMessenger(conversationId, peerId, clientMsgId, target.text, true);
      return { ok: true, clientMsgId };
    },

    async markPeerVerified(peerId: string, conversationId?: string): Promise<void> {
      if (disposed) {
        throw new Error("Messaging transport is closed.");
      }
      const record = await session.verificationStore.markVerified(peerId);
      if (disposed) return;

      const nextTokens = { ...(snapshot.peerKeyChangeTokens ?? {}) };
      delete nextTokens[peerId];
      updateSnapshot({
        peerTrustStates: {
          ...(snapshot.peerTrustStates ?? {}),
          [peerId]: record.state,
        },
        peerKeyChangeTokens: nextTokens,
      });

      const targetConversationId =
        conversationId ?? snapshot.conversations.find((c) => c.peer.user_id === peerId)?.id;
      if (targetConversationId && api.verifyConversation) {
        try {
          await api.verifyConversation(targetConversationId);
        } catch {
          // Server verification flag is informational metadata only; local VERIFIED state remains.
        }
      }
    },

    async continueWithNewKey(
      conversationId: string,
      clientMsgId: string,
    ): Promise<SendMessageResult> {
      if (disposed) {
        return { ok: false, error: "Messaging transport is closed." };
      }
      if (keysStatus === "missing_local_keys") {
        return {
          ok: false,
          error: "Encryption keys are missing on this browser. Sending is disabled.",
        };
      }
      if (!sessionReady) {
        return { ok: false, error: "Encryption session is initializing. Please wait." };
      }
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, error: "Not connected. Wait for connection to send." };
      }
      if (continuingIdentityMsgIds.has(clientMsgId)) {
        return { ok: false, error: "Key confirmation is already in progress." };
      }
      if (retriedIdentityMsgIds.has(clientMsgId)) {
        return { ok: false, error: "Retry after key change was already attempted." };
      }

      const peerId = getPeerIdForConversation(conversationId);
      if (!peerId) {
        return { ok: false, error: "Conversation peer is not available yet." };
      }

      const timeline = getTimeline(conversationId);
      const target = timeline.messages.find(
        (m) =>
          m.clientMsgId === clientMsgId &&
          m.status === "FAILED" &&
          m.id === null &&
          m.errorCode === "identity_changed",
      );
      if (!target) {
        return { ok: false, error: "Message is not waiting for key confirmation." };
      }

      continuingIdentityMsgIds.add(clientMsgId);
      retriedIdentityMsgIds.add(clientMsgId);
      failedSendReasons.delete(clientMsgId);
      updateOptimisticInSnapshot(conversationId, clientMsgId, (msg) => ({
        ...msg,
        status: "SENDING",
        errorCode: undefined,
        errorMessage: undefined,
      }));
      syncPreviewForOwnMessage(conversationId, {
        text: target.text,
        createdAt: target.createdAt,
        isFailed: false,
      });

      try {
        await session.sessions.acceptNewIdentity(peerId);
        if (disposed) {
          return { ok: false, error: "Messaging transport is closed." };
        }
        await refreshPeerTrustState(peerId);
        await session.messenger.retrySend(clientMsgId, peerId);
        if (!disposed) {
          notifyOtherTabs(conversationId);
          void refreshPeerTrustState(peerId);
        }
        return { ok: true, clientMsgId };
      } catch (err) {
        clearPendingAck(clientMsgId);
        const mapped = mapEncryptOrSendFailure(err);
        if (!disposed) {
          // Never re-enter the identity_changed continue button after a one-shot retry fails.
          const finalErrorCode =
            mapped.errorCode === "identity_changed"
              ? "identity_changed_retry_failed"
              : mapped.errorCode;
          markPendingBubbleFailed(
            conversationId,
            clientMsgId,
            finalErrorCode,
            mapped.errorMessage,
          );
          void refreshPeerTrustState(peerId);
        }
        return { ok: false, error: mapped.errorMessage };
      } finally {
        continuingIdentityMsgIds.delete(clientMsgId);
      }
    },

    setDraft(conversationId: string, text: string): void {
      if (disposed) return;
      const nextDrafts = draftStore.set(conversationId, text);
      updateSnapshot({ drafts: nextDrafts });
    },

    markConversationRead,

    dispose(): void {
      if (disposed) return;
      unregisterUnreadCleanup();
      draftStore.dispose?.();
      cleanupTimersAndListeners();
    },
  };
}
