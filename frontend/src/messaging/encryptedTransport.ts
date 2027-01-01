import { BundleFetchError } from "../crypto/bundleProvider";
import {
  buildMediaPayload,
  encryptMedia,
  MediaUploadError,
  uploadMedia,
  type EncryptedMedia,
  type MediaPayload,
} from "../crypto/media";
import { decodeMessagePayload, encodeMessagePayload, MessagePayloadError, type MessagePayload } from "../crypto/messagePayload";
import { MessageActionError } from "../crypto/secureMessaging";
import { IdentityChangedError } from "../crypto/session";
import type { VerificationState } from "../crypto/verification";
import { formatEditError } from "../components/messageEditUtils";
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
import type { PreparedImage } from "../lib/imagePrep";
import { getMessageMediaKind, type MediaKind } from "../lib/mediaKind";
import { isKnownStickerId } from "../lib/stickers";
import type { RecordedVoice } from "../lib/voiceRecorder";
import {
  clearMediaCache,
  deleteCachedMediaBlob,
  getMediaCacheEpoch,
  setCachedMediaBlob,
} from "../lib/mediaCache";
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
import type { MessageRecord, PendingEditRecord, VersionRecord } from "../store/messageStore";
import type { MessagingSession } from "./session";
import {
  EMPTY_TIMELINE_STATE,
  UNDISPLAYABLE_MESSAGE_TEXT,
  type ConnectionStatus,
  type ConversationItem,
  type ConversationPreview,
  type ConversationTimelineState,
  type EditErrorState,
  type EditingTarget,
  type MessagingApi,
  type MessagingTransport,
  type MessagingTransportSnapshot,
  type SaveEditResult,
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
export const DEFAULT_EDIT_CONFIRM_RETRY_DELAYS_MS = [250, 750, 2_000] as const;
export const DEFAULT_EDIT_CONFIRM_POLL_MS = 15_000;
export const DEFAULT_EDIT_MIN_REJECT_AGE_MS = 15_000;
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
  editConfirmRetryDelaysMs?: readonly number[];
  editConfirmPollMs?: number;
  editMinRejectAgeMs?: number;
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

function mapUploadFailure(err: unknown, kind: MediaKind = "photo"): FailedSendReason {
  const isVoice = kind === "voice";
  const singular = isVoice ? "this voice message" : "this photo";
  const plural = isVoice ? "voice messages" : "photos";
  if (err instanceof MediaUploadError) {
    if (err.status === 413) {
      return {
        errorCode: "media_too_large",
        errorMessage: isVoice
          ? "This voice message is too large to upload (max 5 MB)."
          : "This photo is too large to upload (max 5 MB).",
      };
    }
    if (err.status === 429) {
      return {
        errorCode: "rate_limited",
        errorMessage: `You're uploading ${plural} too quickly. Please wait a moment and try again.`,
      };
    }
    if (err.status === 403) {
      return {
        errorCode: "forbidden",
        errorMessage: `You don't have permission to upload ${plural} to this chat.`,
      };
    }
    if (err.status && err.status >= 500) {
      return {
        errorCode: "server_error",
        errorMessage: `The server couldn't save ${singular} right now. Please try again.`,
      };
    }
    return {
      errorCode: "upload_failed",
      errorMessage: `Couldn't upload ${singular}. Check your connection and try again.`,
    };
  }
  return {
    errorCode: "upload_failed",
    errorMessage: `Couldn't encrypt or upload ${singular}. Please try again.`,
  };
}

const MEDIA_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

interface PendingMediaEntry {
  clientMsgId: string;
  conversationId: string;
  peerId: string;
  createdAt: string;
  kind: MediaKind;
  prepared: { bytes: Uint8Array; blob: Blob; mime: string };
  durationMs?: number;
  localPreviewUrl: string;
  encrypted?: EncryptedMedia;
  mediaId?: string;
  stage: "encrypting" | "uploading" | "upload_failed" | "send_failed";
  inFlight: boolean;
  releasedAfterSwap: boolean;
  cancelled: boolean;
}

function isMediaBlobExpired(createdAt: string, nowMs: number): boolean {
  const createdMs = Date.parse(sortableTimestamp(createdAt));
  if (Number.isNaN(createdMs)) return false;
  return nowMs - createdMs > MEDIA_EXPIRY_MS;
}

function buildOwnOutgoingPreview(input: {
  mediaKind?: MediaKind | null;
  isSticker?: boolean;
  text: string;
  isFailed: boolean;
  createdAt: string;
  isOwn?: boolean;
}): ConversationPreview | null {
  const isOwn = input.isOwn ?? true;
  if (input.isSticker) {
    return {
      kind: "sticker",
      text: "",
      isOwn,
      isFailed: input.isFailed,
      createdAt: input.createdAt,
    };
  }
  if (input.mediaKind === "photo" || input.mediaKind === "voice") {
    return {
      kind: input.mediaKind,
      text: "",
      isOwn,
      isFailed: input.isFailed,
      createdAt: input.createdAt,
    };
  }
  const formatted = formatPreviewText(input.text);
  if (formatted.length === 0) {
    return null;
  }
  return {
    kind: "message",
    text: formatted,
    isOwn,
    isFailed: input.isFailed,
    createdAt: input.createdAt,
  };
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
      return (
        buildOwnOutgoingPreview({
          mediaKind: null,
          text: payload.text,
          isOwn,
          isFailed: isOwn && record.status === "FAILED",
          createdAt,
        }) ?? { kind: "decrypt_failed", text: "", isOwn, createdAt }
      );
    }
    if (payload.type === "STICKER") {
      return (
        buildOwnOutgoingPreview({
          mediaKind: null,
          isSticker: true,
          text: "",
          isOwn,
          isFailed: isOwn && record.status === "FAILED",
          createdAt,
        }) as ConversationPreview
      );
    }
    if (payload.type === "IMAGE" || payload.type === "AUDIO") {
      return (
        buildOwnOutgoingPreview({
          mediaKind: payload.type === "AUDIO" ? "voice" : "photo",
          text: "",
          isOwn,
          isFailed: isOwn && record.status === "FAILED",
          createdAt,
        }) as ConversationPreview
      );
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
    editConfirmRetryDelaysMs = DEFAULT_EDIT_CONFIRM_RETRY_DELAYS_MS,
    editConfirmPollMs = DEFAULT_EDIT_CONFIRM_POLL_MS,
    editMinRejectAgeMs = DEFAULT_EDIT_MIN_REJECT_AGE_MS,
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
  const pendingMedia = new Map<string, PendingMediaEntry>();
  const previousMediaByConv = new Map<string, Map<string, string>>();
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
  const handledDeleteIds = new Set<string>();
  const suppressUpdateHydrate = new Set<string>();
  const editConfirmTimers = new Map<string, unknown>();
  const editConfirmSeq = new Map<string, number>();
  const editConfirmInFlight = new Set<string>();

  let disposed = false;
  let loggedOut = false;
  let lastMicros = 0;
  let keyChangeSeq = 0;
  let editTargetSeq = 0;
  let editPollTimerId: unknown = null;
  let visibilityListenerAttached = false;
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
    editingTarget: null,
    editErrors: {},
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
    const mediaKind =
      pendingMedia.get(newest.clientMsgId ?? newest.localKey)?.kind ??
      getMessageMediaKind(newest);
    return buildOwnOutgoingPreview({
      mediaKind,
      isSticker: Boolean(newest.stickerId),
      text: newest.text,
      isFailed: newest.status === "FAILED",
      createdAt: newest.createdAt,
    });
  }

  function syncPreviewForOwnMessage(
    conversationId: string,
    message: {
      text: string;
      createdAt: string;
      isFailed: boolean;
      mediaKind?: MediaKind | null;
      isSticker?: boolean;
    },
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
    const preview = buildOwnOutgoingPreview({
      mediaKind: message.mediaKind ?? null,
      isSticker: Boolean(message.isSticker),
      text: message.text,
      isFailed: message.isFailed,
      createdAt: message.createdAt,
    });
    if (!preview || previewsEqual(existing, preview)) {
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

  function revokeLocalPreviewUrl(url: string): void {
    if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors.
      }
    }
  }

  /** Called only when hydrateTimeline swaps an optimistic photo for the persisted IMAGE record. */
  function releasePendingMediaAfterSwap(clientMsgId: string): void {
    const entry = pendingMedia.get(clientMsgId);
    if (!entry) return;
    entry.releasedAfterSwap = true;
    pendingMedia.delete(clientMsgId);
    revokeLocalPreviewUrl(entry.localPreviewUrl);
  }

  /** Called only on logout, dispose, or message deletion to abort in-flight work. */
  function cancelPendingMedia(clientMsgId: string): void {
    const entry = pendingMedia.get(clientMsgId);
    if (!entry) return;
    entry.cancelled = true;
    pendingMedia.delete(clientMsgId);
    revokeLocalPreviewUrl(entry.localPreviewUrl);
  }

  function markPendingBubbleFailed(
    conversationId: string,
    clientMsgId: string,
    errorCode: string,
    errorMessage: string,
    options?: {
      skipStoreWrite?: boolean;
      mediaStage?: "upload_failed" | "send_failed";
      overwriteGenericFailure?: boolean;
    },
  ): void {
    failedSendReasons.set(clientMsgId, { errorCode, errorMessage });
    if (!options?.skipStoreWrite) {
      void session.messageStore
        .setSendFailure(clientMsgId, { errorCode, errorMessage })
        .catch(() => {});
    }
    let failedMsg: TimelineMessage | null = null;
    updateOptimisticInSnapshot(conversationId, clientMsgId, (msg) => {
      const canOverwriteGeneric =
        Boolean(options?.overwriteGenericFailure) &&
        msg.status === "FAILED" &&
        msg.errorCode === "send_failed";
      if (msg.id !== null || (msg.status !== "SENDING" && !canOverwriteGeneric)) {
        return msg;
      }
      failedMsg = {
        ...msg,
        status: "FAILED",
        errorCode,
        errorMessage,
        ...(options?.mediaStage ? { mediaStage: options.mediaStage } : {}),
      };
      return failedMsg;
    });
    if (failedMsg !== null) {
      const target = failedMsg as TimelineMessage;
      const mediaKind =
        pendingMedia.get(clientMsgId)?.kind ?? getMessageMediaKind(target);
      syncPreviewForOwnMessage(conversationId, {
        mediaKind,
        isSticker: Boolean(target.stickerId),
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

  function decrementUnreadForDeletedMessage(
    messageId: string,
    msg: Pick<MessageRecord, "conversationId" | "senderId" | "createdAt">,
  ): void {
    // Track handled DELETE ids per tab (never rely on deletedAt, since two tabs share IndexedDB).
    if (handledDeleteIds.has(messageId)) {
      return;
    }
    handledDeleteIds.add(messageId);

    // Same inactive-conversation rule that increments the badge.
    if (msg.senderId === userId || msg.conversationId === snapshot.activeConversationId) {
      return;
    }

    const lastReadAt = unreadMap[msg.conversationId]?.lastReadAt ?? null;
    if (
      lastReadAt !== null &&
      sortableTimestamp(msg.createdAt) <= sortableTimestamp(lastReadAt)
    ) {
      return;
    }

    const idx = snapshot.conversations.findIndex((c) => c.id === msg.conversationId);
    if (idx === -1) {
      const existingPending = pendingConversationActivity.get(msg.conversationId);
      if (existingPending && existingPending.unreadDelta > 0) {
        pendingConversationActivity.set(msg.conversationId, {
          ...existingPending,
          unreadDelta: Math.max(0, existingPending.unreadDelta - 1),
        });
      }
      return;
    }

    const current = snapshot.conversations[idx];
    const nextUnread = Math.max(0, current.unreadCount - 1);
    saveUnreadEntry(msg.conversationId, nextUnread);
    if (nextUnread === current.unreadCount) {
      return;
    }

    const nextConversations = [...snapshot.conversations];
    nextConversations[idx] = { ...current, unreadCount: nextUnread };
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
    const isDeleted = Boolean(record.deletedAt);
    const isRetracted = Boolean(record.retractedAt);

    let text = "";
    let decodeFailed = false;
    let versionCount = 0;
    let latestVersionNo = 1;
    let canEdit = false;
    let isEditPending = false;
    let stickerId: string | undefined;
    let mediaPayload: MediaPayload | undefined;
    let mediaMime: string | undefined;

    if (isDeleted || isRetracted || record.decryptFailed) {
      text = UNDISPLAYABLE_MESSAGE_TEXT;
      decodeFailed = true;
    } else {
      const [versions, pendingEdit] = await Promise.all([
        session.messageStore.getVersions(record.id),
        isOwn && isConfirmed
          ? session.messageStore.getPendingEdit(record.id)
          : Promise.resolve(undefined),
      ]);
      versionCount = versions.length;
      const latest = versions[versions.length - 1];
      latestVersionNo = Math.max(
        latest?.versionNo ?? 1,
        record.currentVersion ?? 1,
      );
      isEditPending = Boolean(pendingEdit);

      if (!latest || !latest.plaintext) {
        text = UNDISPLAYABLE_MESSAGE_TEXT;
        decodeFailed = true;
      } else {
        try {
          const payload = decodeMessagePayload(latest.plaintext);
          if (payload.type === "TEXT") {
            text = payload.text;
            canEdit =
              isOwn &&
              isConfirmed &&
              !record.importedAt &&
              record.status !== "SENDING" &&
              record.status !== "FAILED";
          } else if (payload.type === "STICKER") {
            stickerId = payload.id;
            text = "";
            canEdit = false;
          } else if (payload.type === "IMAGE" || payload.type === "AUDIO") {
            mediaPayload = payload;
            mediaMime = payload.mime;
            text = "";
            canEdit = false;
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
      isDeleted,
      deletedAt: record.deletedAt,
      isRetracted,
      versionCount,
      latestVersionNo,
      canEdit,
      isEditPending,
      ...(stickerId ? { stickerId } : {}),
      ...(mediaPayload
        ? {
            mediaPayload,
            mediaMime,
            ...(mediaPayload.type === "AUDIO" ? { mediaDurationMs: mediaPayload.duration_ms } : {}),
          }
        : {}),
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
          // Safe swap: the real IMAGE record is now hydrated and cache-seeded, so revoke the local URL without marking cancelled.
          releasePendingMediaAfterSwap(cid);
        } else {
          mapped.push(opt);
        }
      }
      if (optMap.size === 0) {
        pendingOptimistic.delete(conversationId);
      }
    }

    // Single place for deleted photo cache & pending-media cleanup (covers live DELETE, other tabs, and sync).
    let prevMediaMap = previousMediaByConv.get(conversationId);
    if (!prevMediaMap) {
      prevMediaMap = new Map();
      previousMediaByConv.set(conversationId, prevMediaMap);
    }
    const nextMediaMap = new Map<string, string>();
    for (const m of mapped) {
      if (m.isDeleted) {
        const knownMediaId = prevMediaMap.get(m.localKey) ?? m.mediaPayload?.media_id;
        if (knownMediaId) {
          deleteCachedMediaBlob(knownMediaId);
        }
        if (m.clientMsgId && pendingMedia.has(m.clientMsgId)) {
          cancelPendingMedia(m.clientMsgId);
        }
        if (pendingMedia.has(m.localKey)) {
          cancelPendingMedia(m.localKey);
        }
      } else if (m.mediaPayload?.media_id) {
        nextMediaMap.set(m.localKey, m.mediaPayload.media_id);
      }
    }
    previousMediaByConv.set(conversationId, nextMediaMap);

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
            const mediaKind = getMessageMediaKind(latestMapped);
            localPreview =
              buildOwnOutgoingPreview({
                mediaKind,
                isSticker: Boolean(latestMapped.stickerId),
                text: latestMapped.text,
                isOwn,
                isFailed: isOwn && latestRecord.status === "FAILED",
                createdAt: latestRecord.createdAt,
              }) ?? {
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
    const activeTarget = snapshot.editingTarget;
    const clearDeletedTarget =
      activeTarget &&
      activeTarget.conversationId === conversationId &&
      mapped.some(
        (m) => m.id === activeTarget.messageId && (m.isDeleted || m.isRetracted),
      );
    const targetPatch = clearDeletedTarget ? { editingTarget: null } : {};
    if (nextPreview !== undefined) {
      const idx = snapshot.conversations.findIndex((c) => c.id === conversationId);
      if (idx !== -1) {
        const nextConversations = [...snapshot.conversations];
        nextConversations[idx] = {
          ...nextConversations[idx],
          lastMessagePreview: nextPreview,
        };
        updateSnapshot({ timelines: nextTimelines, conversations: nextConversations, ...targetPatch });
        return;
      }
    }
    updateSnapshot({ timelines: nextTimelines, ...targetPatch });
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

  function clearEditConfirmTimer(messageId: string): void {
    const timerId = editConfirmTimers.get(messageId);
    if (timerId !== undefined) {
      timer.clearTimeout(timerId);
      editConfirmTimers.delete(messageId);
    }
  }

  function stopEditPollAndVisibility(): void {
    if (editPollTimerId !== null) {
      timer.clearTimeout(editPollTimerId);
      editPollTimerId = null;
    }
    if (
      visibilityListenerAttached &&
      typeof document !== "undefined" &&
      typeof document.removeEventListener === "function"
    ) {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      visibilityListenerAttached = false;
    }
  }

  function clearAllEditConfirmTimers(): void {
    for (const timerId of editConfirmTimers.values()) {
      timer.clearTimeout(timerId);
    }
    editConfirmTimers.clear();
    editConfirmInFlight.clear();
    stopEditPollAndVisibility();
  }

  function handleVisibilityChange(): void {
    if (
      disposed ||
      snapshot.connectionStatus !== "authenticated" ||
      typeof document === "undefined" ||
      document.visibilityState !== "visible"
    ) {
      return;
    }
    void checkAllPendingEdits();
  }

  function ensureEditVisibilityListener(): void {
    if (
      visibilityListenerAttached ||
      disposed ||
      typeof document === "undefined" ||
      typeof document.addEventListener !== "function"
    ) {
      return;
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);
    visibilityListenerAttached = true;
  }

  function scheduleEditPoll(): void {
    if (disposed || editPollTimerId !== null || snapshot.connectionStatus !== "authenticated") {
      return;
    }
    ensureEditVisibilityListener();
    editPollTimerId = timer.setTimeout(() => {
      editPollTimerId = null;
      if (disposed || snapshot.connectionStatus !== "authenticated") {
        return;
      }
      void checkAllPendingEdits();
    }, editConfirmPollMs);
  }

  function setEditError(error: EditErrorState): void {
    if (disposed) return;
    updateSnapshot({
      editErrors: {
        ...(snapshot.editErrors ?? {}),
        [error.messageId]: error,
      },
    });
  }

  function clearEditError(messageId: string): void {
    if (disposed) return;
    const existing = snapshot.editErrors;
    if (!existing || !(messageId in existing)) return;
    const next = { ...existing };
    delete next[messageId];
    updateSnapshot({ editErrors: next });
  }

  function bumpKeyChangeBanner(peerId: string): void {
    keyChangeSeq += 1;
    const token = `key_changed#${keyChangeSeq}`;
    updateSnapshot({
      peerTrustStates: {
        ...(snapshot.peerTrustStates ?? {}),
        [peerId]: "KEY_CHANGED",
      },
      peerKeyChangeTokens: {
        ...(snapshot.peerKeyChangeTokens ?? {}),
        [peerId]: token,
      },
    });
  }

  /**
   * Fetches only the target message from the server history endpoint using
   * `before = next newer confirmed id, limit = 1` (or `limit = 1` when newest).
   */
  async function fetchSingleHistoryMessage(
    conversationId: string,
    messageId: string,
  ): Promise<{ found: true; message: ServerHistoryMessage } | { found: false }> {
    let beforeId = await session.messageStore.getNextNewerConfirmedId(conversationId, messageId);
    for (let hop = 0; hop < 3; hop++) {
      const page = await api.fetchMessages(
        conversationId,
        beforeId ? { before: beforeId, limit: 1 } : { limit: 1 },
      );
      if (page.length === 0) {
        return { found: false };
      }
      const match = page.find((m) => m.id === messageId);
      if (match) {
        return { found: true, message: match };
      }
      const nextBefore = page[0].id;
      if (nextBefore === beforeId) {
        return { found: false };
      }
      beforeId = nextBefore;
    }
    return { found: false };
  }

  async function finalizeNotSavedEdit(pending: PendingEditRecord): Promise<void> {
    const rejected = await session.messageStore.rejectPendingEdit(pending.messageId);
    if (!rejected || disposed) return;
    clearEditConfirmTimer(pending.messageId);
    setEditError({
      conversationId: pending.conversationId,
      messageId: pending.messageId,
      code: "not_saved",
      message: formatEditError("not_saved"),
      rejectedText: rejected.newText,
    });
    await hydrateTimeline(pending.conversationId);
    await refreshPreviewForConversation(pending.conversationId);
    notifyOtherTabs(pending.conversationId);
  }

  async function runEditConfirmCheck(
    messageId: string,
    attemptIndex: number,
  ): Promise<void> {
    if (disposed || snapshot.connectionStatus !== "authenticated") {
      return;
    }
    if (editConfirmInFlight.has(messageId)) {
      return;
    }

    const seq = (editConfirmSeq.get(messageId) ?? 0) + 1;
    editConfirmSeq.set(messageId, seq);
    clearEditConfirmTimer(messageId);

    let pending: PendingEditRecord | undefined;
    try {
      pending = await session.messageStore.getPendingEdit(messageId);
    } catch {
      return;
    }
    if (disposed || editConfirmSeq.get(messageId) !== seq) {
      return;
    }
    if (!pending) {
      clearEditConfirmTimer(messageId);
      clearEditError(messageId);
      void stopPollIfNoPendingEdits();
      return;
    }

    editConfirmInFlight.add(messageId);
    let outcome: "confirmed" | "deleted" | "retracted" | "not_found_yet" | "network_error" =
      "not_found_yet";
    let serverReturnedTarget = false;

    try {
      const fetchResult = await fetchSingleHistoryMessage(
        pending.conversationId,
        pending.messageId,
      );
      if (disposed || editConfirmSeq.get(messageId) !== seq) {
        return;
      }
      if (fetchResult.found) {
        serverReturnedTarget = true;
        outcome = await session.messenger.confirmEditFromHistory(pending, fetchResult.message);
      } else {
        outcome = "not_found_yet";
      }
    } catch {
      // A network or HTTP error NEVER counts as not saved.
      outcome = "network_error";
    } finally {
      editConfirmInFlight.delete(messageId);
    }

    if (disposed || editConfirmSeq.get(messageId) !== seq) {
      return;
    }

    if (outcome === "confirmed") {
      clearEditConfirmTimer(messageId);
      clearEditError(messageId);
      await hydrateTimeline(pending.conversationId);
      await refreshPreviewForConversation(pending.conversationId);
      notifyOtherTabs(pending.conversationId);
      await stopPollIfNoPendingEdits();
      return;
    }

    if (outcome === "deleted") {
      // Stop quietly with no error and no "Try again" once the message is deleted.
      clearEditConfirmTimer(messageId);
      clearEditError(messageId);
      await hydrateTimeline(pending.conversationId);
      await refreshPreviewForConversation(pending.conversationId);
      notifyOtherTabs(pending.conversationId);
      await stopPollIfNoPendingEdits();
      return;
    }

    if (outcome === "retracted") {
      clearEditConfirmTimer(messageId);
      setEditError({
        conversationId: pending.conversationId,
        messageId: pending.messageId,
        code: outcome,
        message: formatEditError(outcome),
        rejectedText: pending.newText,
      });
      await hydrateTimeline(pending.conversationId);
      await refreshPreviewForConversation(pending.conversationId);
      notifyOtherTabs(pending.conversationId);
      await stopPollIfNoPendingEdits();
      return;
    }

    // Two-tabs & freshness guard: ONLY reject as not saved if a fresh server response
    // actually returned the message without sentBody AND the pending edit is >= editMinRejectAgeMs old.
    const sentAtMs = Date.parse(pending.sentAt);
    const ageMs = Number.isNaN(sentAtMs) ? 0 : now().getTime() - sentAtMs;
    if (outcome === "not_found_yet" && serverReturnedTarget && ageMs >= editMinRejectAgeMs) {
      await finalizeNotSavedEdit(pending);
      await stopPollIfNoPendingEdits();
      return;
    }

    // Still not confirmed (or network error): run quick retries first, then keep polling every 15s + visibilitychange.
    if (attemptIndex < editConfirmRetryDelaysMs.length) {
      const delayMs = editConfirmRetryDelaysMs[attemptIndex];
      ensureEditVisibilityListener();
      const timerId = timer.setTimeout(() => {
        editConfirmTimers.delete(messageId);
        void runEditConfirmCheck(messageId, attemptIndex + 1);
      }, delayMs);
      editConfirmTimers.set(messageId, timerId);
    } else {
      scheduleEditPoll();
    }
  }

  async function stopPollIfNoPendingEdits(): Promise<void> {
    if (disposed) return;
    try {
      const remaining = await session.messageStore.listPendingEdits();
      if (remaining.length === 0) {
        stopEditPollAndVisibility();
      }
    } catch {
      // Ignore IDB errors while checking poll state.
    }
  }

  async function checkAllPendingEdits(): Promise<void> {
    if (disposed || snapshot.connectionStatus !== "authenticated") {
      return;
    }
    let pendingList: PendingEditRecord[];
    try {
      pendingList = await session.messageStore.listPendingEdits();
    } catch {
      return;
    }
    if (disposed || pendingList.length === 0) {
      stopEditPollAndVisibility();
      return;
    }
    ensureEditVisibilityListener();
    for (const pending of pendingList) {
      void runEditConfirmCheck(pending.messageId, 0);
    }
  }

  const unsubActionRejected = session.messenger.on("actionRejected", (data) => {
    if (disposed || !data || data.action !== "EDIT") return;
    editConfirmSeq.set(data.messageId, (editConfirmSeq.get(data.messageId) ?? 0) + 1);
    clearEditConfirmTimer(data.messageId);

    void (async () => {
      const cid = await findConversationIdForMessage(data.messageId);
      if (disposed) return;
      if (cid) {
        setEditError({
          conversationId: cid,
          messageId: data.messageId,
          code: data.code,
          message: formatEditError(data.code, data.detail),
          rejectedText: data.rejectedText ?? "",
        });
        await hydrateTimeline(cid);
        await refreshPreviewForConversation(cid);
        notifyOtherTabs(cid);
      }
      await stopPollIfNoPendingEdits();
    })();
  });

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

    if (frame.type === "DELETE") {
      let existingBeforeDelete: MessageRecord | undefined;
      try {
        existingBeforeDelete = await session.messageStore.getMessage(frame.message_id);
      } catch {
        existingBeforeDelete = undefined;
      }
      editConfirmSeq.set(frame.message_id, (editConfirmSeq.get(frame.message_id) ?? 0) + 1);
      clearEditConfirmTimer(frame.message_id);
      clearEditError(frame.message_id);

      await session.handleServerFrame(frame);
      if (disposed) return;

      if (existingBeforeDelete) {
        decrementUnreadForDeletedMessage(frame.message_id, existingBeforeDelete);
      }
      const cid =
        existingBeforeDelete?.conversationId ??
        (await findConversationIdForMessage(frame.message_id));
      if (cid) {
        await hydrateTimeline(cid);
        notifyOtherTabs(cid);
      }
      await stopPollIfNoPendingEdits();
      return;
    }

    if (
      frame.type === "READ" ||
      frame.type === "EDIT" ||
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
    for (const id of Array.from(pendingMedia.keys())) {
      cancelPendingMedia(id);
    }
    previousMediaByConv.clear();
    clearMediaCache();
    failedSendReasons.clear();
    pendingFrames.length = 0;
    pendingDelivered.clear();
    handledDeleteIds.clear();
    previewSeq.clear();
    resetReceiptTracking();
    session.messenger.clearPendingDeleteOrRetract();
    listeners.clear();
    unsubMessage();
    unsubUpdate();
    unsubDecryptFailed();
    unsubOrphan();
    unsubKeyChanged();
    unsubActionRejected();
    clearAllEditConfirmTimers();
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
    for (const id of Array.from(pendingMedia.keys())) {
      cancelPendingMedia(id);
    }
    previousMediaByConv.clear();
    clearMediaCache();
    snapshot = {
      ...snapshot,
      drafts: {},
      conversations: [],
      editingTarget: null,
      editErrors: {},
    };
    if (userId && resolvedStorage) {
      try {
        resolvedStorage.removeItem(getUnreadStorageKey(userId));
      } catch {
        // Best-effort cleanup.
      }
    }
    // Intentionally does NOT wipe MessageStore or pendingEdits: messages and
    // unconfirmed edits survive logout and are rechecked on the next login.
    cleanupTimersAndListeners();
  });

  function sendOptimisticViaMessenger(
    conversationId: string,
    peerId: string,
    clientMsgId: string,
    text: string,
    isRetry: boolean,
    payload?: MessagePayload,
  ): void {
    const promise = isRetry
      ? session.messenger.retrySend(clientMsgId, peerId)
      : payload && payload.type !== "TEXT"
        ? session.messenger.sendPayload(conversationId, peerId, payload, { clientMsgId })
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

  /**
   * Shared upload -> cache seed -> sendPayload/retrySend pipeline for both `sendMedia` and `retryMedia`.
   * Checks `entry.cancelled` (logout/dispose/delete), never `entry.releasedAfterSwap` (normal hydrate swap).
   */
  async function executePendingMediaSend(
    entry: PendingMediaEntry,
    options: { useRetrySendFirst: boolean },
  ): Promise<SendMessageResult> {
    if (entry.inFlight || entry.cancelled || disposed || loggedOut) {
      const label = entry.kind === "voice" ? "Voice message" : "Photo";
      return {
        ok: false,
        error: options.useRetrySendFirst
          ? `${label} retry is already in progress.`
          : `${label} send already in progress or cancelled.`,
        hasBubble: true,
      };
    }
    entry.inFlight = true;
    failedSendReasons.delete(entry.clientMsgId);
    try {
      if (!entry.encrypted) {
        entry.stage = "encrypting";
        const encrypted = await encryptMedia(entry.prepared.bytes, entry.prepared.mime);
        if (entry.cancelled || disposed || loggedOut) {
          return { ok: false, error: "Messaging transport is closed.", hasBubble: true };
        }
        entry.encrypted = encrypted;
      }

      const showUploadingState = () => {
        updateOptimisticInSnapshot(entry.conversationId, entry.clientMsgId, (msg) => ({
          ...msg,
          status: "SENDING",
          errorCode: undefined,
          errorMessage: undefined,
          mediaStage: "uploading",
        }));
        syncPreviewForOwnMessage(entry.conversationId, {
          mediaKind: entry.kind,
          text: "",
          createdAt: entry.createdAt,
          isFailed: false,
        });
      };

      if (!entry.mediaId) {
        entry.stage = "uploading";
        showUploadingState();
        try {
          const { mediaId } = await uploadMedia({
            ciphertext: entry.encrypted.ciphertext,
            conversationId: entry.conversationId,
            authFetch,
          });
          if (entry.cancelled || disposed || loggedOut) {
            return { ok: false, error: "Messaging transport is closed.", hasBubble: true };
          }
          entry.mediaId = mediaId;
        } catch (err) {
          if (entry.cancelled || disposed || loggedOut) {
            return { ok: false, error: "Messaging transport is closed.", hasBubble: true };
          }
          entry.stage = "upload_failed";
          const mapped = mapUploadFailure(err, entry.kind);
          markPendingBubbleFailed(
            entry.conversationId,
            entry.clientMsgId,
            mapped.errorCode,
            mapped.errorMessage,
            { skipStoreWrite: true, mediaStage: "upload_failed", overwriteGenericFailure: true },
          );
          return { ok: false, error: mapped.errorMessage, hasBubble: true };
        }
      } else if (options.useRetrySendFirst) {
        showUploadingState();
      }

      // Seed the in-memory cache BEFORE sendPayload so the sender never flickers or GETs their own media.
      const payload =
        entry.kind === "voice"
          ? buildMediaPayload(entry.encrypted, entry.mediaId, {
              durationMs: entry.durationMs ?? 1,
            })
          : buildMediaPayload(entry.encrypted, entry.mediaId);
      setCachedMediaBlob(entry.mediaId, entry.prepared.blob, getMediaCacheEpoch());

      try {
        if (options.useRetrySendFirst) {
          try {
            await session.messenger.retrySend(entry.clientMsgId, entry.peerId);
          } catch (retryErr) {
            if (retryErr instanceof MessageActionError && retryErr.code === "not_found") {
              await session.messenger.sendPayload(
                entry.conversationId,
                entry.peerId,
                payload,
                { clientMsgId: entry.clientMsgId },
              );
            } else {
              throw retryErr;
            }
          }
        } else {
          await session.messenger.sendPayload(
            entry.conversationId,
            entry.peerId,
            payload,
            { clientMsgId: entry.clientMsgId },
          );
        }
        if (!disposed && !loggedOut) {
          notifyOtherTabs(entry.conversationId);
          void refreshPeerTrustState(entry.peerId);
        }
        return { ok: true, clientMsgId: entry.clientMsgId };
      } catch (err) {
        clearPendingAck(entry.clientMsgId);
        if (entry.cancelled || disposed || loggedOut) {
          return { ok: false, error: "Messaging transport is closed.", hasBubble: true };
        }
        entry.stage = "send_failed";
        const mapped = mapEncryptOrSendFailure(err);
        markPendingBubbleFailed(
          entry.conversationId,
          entry.clientMsgId,
          mapped.errorCode,
          mapped.errorMessage,
          { mediaStage: "send_failed", overwriteGenericFailure: true },
        );
        if (mapped.errorCode === "identity_changed") {
          void refreshPeerTrustState(entry.peerId);
        }
        return { ok: false, error: mapped.errorMessage, hasBubble: true };
      }
    } catch (err) {
      if (entry.cancelled || disposed || loggedOut) {
        return { ok: false, error: "Messaging transport is closed.", hasBubble: true };
      }
      entry.stage = "upload_failed";
      const mapped = mapUploadFailure(err, entry.kind);
      markPendingBubbleFailed(
        entry.conversationId,
        entry.clientMsgId,
        mapped.errorCode,
        mapped.errorMessage,
        { skipStoreWrite: true, mediaStage: "upload_failed", overwriteGenericFailure: true },
      );
      return { ok: false, error: mapped.errorMessage, hasBubble: true };
    } finally {
      entry.inFlight = false;
    }
  }

  async function startPendingMediaSend(
    conversationId: string,
    kind: MediaKind,
    prepared: { bytes: Uint8Array; blob: Blob; mime: string },
    options?: { onBubbleCreated?: () => void; durationMs?: number },
  ): Promise<SendMessageResult> {
    if (disposed || loggedOut) {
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

    const clientMsgId = newId();
    const createdAt = nextCreatedAt();
    const localPreviewUrl =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(prepared.blob)
        : "";

    const entry: PendingMediaEntry = {
      clientMsgId,
      conversationId,
      peerId,
      createdAt,
      kind,
      prepared,
      ...(kind === "voice" ? { durationMs: options?.durationMs } : {}),
      localPreviewUrl,
      stage: "encrypting",
      inFlight: false,
      releasedAfterSwap: false,
      cancelled: false,
    };
    pendingMedia.set(clientMsgId, entry);

    const optimistic: TimelineMessage = {
      localKey: clientMsgId,
      id: null,
      clientMsgId,
      conversationId,
      senderId: userId,
      isOwn: true,
      text: "",
      decodeFailed: false,
      createdAt,
      status: "SENDING",
      mediaMime: prepared.mime,
      ...(kind === "voice" ? { mediaDurationMs: options?.durationMs } : {}),
      localPreviewUrl,
      mediaStage: "encrypting",
    };

    let optMap = pendingOptimistic.get(conversationId);
    if (!optMap) {
      optMap = new Map();
      pendingOptimistic.set(conversationId, optMap);
    }
    optMap.set(clientMsgId, optimistic);
    bumpDisplayLimit(conversationId, 1);

    bumpPreviewSeq(conversationId);
    const optimisticPreview = buildOwnOutgoingPreview({
      mediaKind: kind,
      text: "",
      isOwn: true,
      isFailed: false,
      createdAt,
    })!;
    const nextConversations = snapshot.conversations.map((conv) =>
      conv.id === conversationId
        ? { ...conv, lastMessagePreview: optimisticPreview }
        : conv,
    );
    const timeline = getTimeline(conversationId);
    const nextMessages = [...timeline.messages, optimistic].sort(compareTimelineMessages);
    updateSnapshot({
      conversations: nextConversations,
      timelines: {
        ...snapshot.timelines,
        [conversationId]: { ...timeline, messages: nextMessages },
      },
    });

    options?.onBubbleCreated?.();
    return executePendingMediaSend(entry, { useRetrySendFirst: false });
  }

  function startOptimisticSend(
    conversationId: string,
    payload: MessagePayload,
    options: { clearDraft: boolean; text: string; stickerId?: string },
  ): SendMessageResult {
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
      const json = encodeMessagePayload(payload);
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
      text: options.text,
      decodeFailed: false,
      createdAt: nextCreatedAt(),
      status: "SENDING",
      ...(options.stickerId ? { stickerId: options.stickerId, canEdit: false } : {}),
    };

    let optMap = pendingOptimistic.get(conversationId);
    if (!optMap) {
      optMap = new Map();
      pendingOptimistic.set(conversationId, optMap);
    }
    optMap.set(clientMsgId, optimistic);
    bumpDisplayLimit(conversationId, 1);

    bumpPreviewSeq(conversationId);
    const optimisticPreview = buildOwnOutgoingPreview({
      mediaKind: null,
      isSticker: Boolean(options.stickerId),
      text: options.text,
      isOwn: true,
      isFailed: false,
      createdAt: optimistic.createdAt,
    })!;
    const nextConversations = snapshot.conversations.map((conv) =>
      conv.id === conversationId
        ? { ...conv, lastMessagePreview: optimisticPreview }
        : conv,
    );
    const timeline = getTimeline(conversationId);
    const nextMessages = [...timeline.messages, optimistic].sort(compareTimelineMessages);
    const nextDrafts = options.clearDraft ? draftStore.clear(conversationId) : snapshot.drafts;
    updateSnapshot({
      drafts: nextDrafts,
      conversations: nextConversations,
      timelines: {
        ...snapshot.timelines,
        [conversationId]: { ...timeline, messages: nextMessages },
      },
    });

    sendOptimisticViaMessenger(
      conversationId,
      peerId,
      clientMsgId,
      options.text,
      false,
      payload,
    );
    return { ok: true, clientMsgId };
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
      if (snapshot.connectionStatus === "authenticated") {
        void checkAllPendingEdits();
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
        clearAllEditConfirmTimers();
        session.messenger.clearPendingDeleteOrRetract();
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
        if (sessionReady) {
          void checkAllPendingEdits();
        }
      }
    },

    setActiveConversation(conversationId: string | null): void {
      if (disposed) return;
      const switchingAwayFromEdit =
        snapshot.editingTarget && snapshot.editingTarget.conversationId !== conversationId;
      if (snapshot.activeConversationId !== conversationId || switchingAwayFromEdit) {
        updateSnapshot({
          activeConversationId: conversationId,
          ...(switchingAwayFromEdit ? { editingTarget: null } : {}),
        });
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
      return startOptimisticSend(
        conversationId,
        { type: "TEXT", text },
        { clearDraft: true, text },
      );
    },

    sendSticker(conversationId: string, stickerId: string): SendMessageResult {
      if (!isKnownStickerId(stickerId)) {
        return { ok: false, error: "This sticker isn't available." };
      }
      return startOptimisticSend(
        conversationId,
        { type: "STICKER", id: stickerId },
        { clearDraft: false, text: "", stickerId },
      );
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

      const mediaKind =
        pendingMedia.get(clientMsgId)?.kind ?? getMessageMediaKind(target);
      if (mediaKind && target.mediaPayload && isMediaBlobExpired(target.createdAt, now().getTime())) {
        const errMsg =
          mediaKind === "voice"
            ? "This voice message has expired. Please record it again to send."
            : "This photo has expired. Please pick it again to send.";
        markPendingBubbleFailed(conversationId, clientMsgId, "media_expired", errMsg);
        return { ok: false, error: errMsg };
      }

      failedSendReasons.delete(clientMsgId);
      updateOptimisticInSnapshot(conversationId, clientMsgId, (msg) => ({
        ...msg,
        status: "SENDING",
        errorCode: undefined,
        errorMessage: undefined,
      }));
      syncPreviewForOwnMessage(conversationId, {
        mediaKind,
        isSticker: Boolean(target.stickerId),
        text: target.text,
        createdAt: target.createdAt,
        isFailed: false,
      });

      sendOptimisticViaMessenger(conversationId, peerId, clientMsgId, target.text, true);
      return { ok: true, clientMsgId };
    },

    sendMedia(
      conversationId: string,
      prepared: PreparedImage,
      options?: { onBubbleCreated?: () => void },
    ): Promise<SendMessageResult> {
      return startPendingMediaSend(conversationId, "photo", prepared, options);
    },

    sendVoice(
      conversationId: string,
      recorded: RecordedVoice,
      options?: { onBubbleCreated?: () => void },
    ): Promise<SendMessageResult> {
      return startPendingMediaSend(conversationId, "voice", recorded, {
        ...options,
        durationMs: recorded.durationMs,
      });
    },

    async retryMedia(
      conversationId: string,
      clientMsgId: string,
    ): Promise<SendMessageResult> {
      if (disposed || loggedOut) {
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

      const entry = pendingMedia.get(clientMsgId);
      if (entry) {
        return executePendingMediaSend(entry, { useRetrySendFirst: true });
      }

      // Post-swap / post-reload case: message already persisted in IndexedDB with mediaPayload (no re-upload).
      const target = getTimeline(conversationId).messages.find(
        (m) => m.clientMsgId === clientMsgId && m.status === "FAILED" && m.id === null,
      );
      if (!target || !target.mediaPayload) {
        return { ok: false, error: "Failed media message not found for retry." };
      }
      const mediaKind: MediaKind = target.mediaPayload.type === "AUDIO" ? "voice" : "photo";
      if (isMediaBlobExpired(target.createdAt, now().getTime())) {
        const errMsg =
          mediaKind === "voice"
            ? "This voice message has expired. Please record it again to send."
            : "This photo has expired. Please pick it again to send.";
        markPendingBubbleFailed(conversationId, clientMsgId, "media_expired", errMsg, {
          overwriteGenericFailure: true,
        });
        return { ok: false, error: errMsg, hasBubble: true };
      }

      failedSendReasons.delete(clientMsgId);
      updateOptimisticInSnapshot(conversationId, clientMsgId, (msg) => ({
        ...msg,
        status: "SENDING",
        errorCode: undefined,
        errorMessage: undefined,
      }));
      syncPreviewForOwnMessage(conversationId, {
        mediaKind,
        text: "",
        createdAt: target.createdAt,
        isFailed: false,
      });

      try {
        await session.messenger.retrySend(clientMsgId, peerId);
        if (!disposed && !loggedOut) {
          notifyOtherTabs(conversationId);
          void refreshPeerTrustState(peerId);
        }
        return { ok: true, clientMsgId };
      } catch (err) {
        clearPendingAck(clientMsgId);
        const mapped = mapEncryptOrSendFailure(err);
        if (!disposed && !loggedOut) {
          markPendingBubbleFailed(conversationId, clientMsgId, mapped.errorCode, mapped.errorMessage, {
            mediaStage: "send_failed",
            overwriteGenericFailure: true,
          });
          if (mapped.errorCode === "identity_changed") {
            void refreshPeerTrustState(peerId);
          }
        }
        return { ok: false, error: mapped.errorMessage, hasBubble: true };
      }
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

      const mediaKind = getMessageMediaKind(target);
      if (mediaKind && target.mediaPayload && isMediaBlobExpired(target.createdAt, now().getTime())) {
        const errMsg =
          mediaKind === "voice"
            ? "This voice message has expired. Please record it again to send."
            : "This photo has expired. Please pick it again to send.";
        markPendingBubbleFailed(conversationId, clientMsgId, "media_expired", errMsg);
        return { ok: false, error: errMsg };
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
        mediaKind,
        isSticker: Boolean(target.stickerId),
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

    startEdit(
      conversationId: string,
      messageId: string,
      initialText?: string,
    ): SaveEditResult {
      if (disposed) {
        return { ok: false, code: "send_failed", error: formatEditError("send_failed") };
      }
      if (keysStatus === "missing_local_keys") {
        return {
          ok: false,
          code: "missing_local_keys",
          error: formatEditError("missing_local_keys"),
        };
      }
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, code: "offline", error: formatEditError("offline") };
      }
      const peerId = getPeerIdForConversation(conversationId);
      if (peerId && snapshot.peerTrustStates?.[peerId] === "KEY_CHANGED") {
        bumpKeyChangeBanner(peerId);
        return {
          ok: false,
          code: "identity_changed",
          error: formatEditError("identity_changed"),
        };
      }
      const msg = getTimeline(conversationId).messages.find((m) => m.id === messageId);
      if (!msg || !msg.isOwn) {
        return { ok: false, code: "not_sender", error: formatEditError("not_sender") };
      }
      if (msg.isDeleted) {
        return { ok: false, code: "deleted", error: formatEditError("deleted") };
      }
      if (msg.isRetracted) {
        return { ok: false, code: "retracted", error: formatEditError("retracted") };
      }
      if (msg.isEditPending) {
        return { ok: false, code: "edit_pending", error: formatEditError("edit_pending") };
      }
      if (!msg.canEdit) {
        return { ok: false, code: "not_text", error: formatEditError("not_text") };
      }

      editTargetSeq += 1;
      const target: EditingTarget = {
        conversationId,
        messageId,
        originalText: msg.text,
        initialText: initialText !== undefined ? initialText : msg.text,
        token: editTargetSeq,
      };
      updateSnapshot({ editingTarget: target });
      return { ok: true };
    },

    cancelEdit(): void {
      if (disposed || !snapshot.editingTarget) return;
      updateSnapshot({ editingTarget: null });
    },

    async saveEdit(newText: string): Promise<SaveEditResult> {
      const target = snapshot.editingTarget;
      if (disposed || !target) {
        return { ok: false, code: "not_found", error: formatEditError("not_found") };
      }
      if (keysStatus === "missing_local_keys") {
        return {
          ok: false,
          code: "missing_local_keys",
          error: formatEditError("missing_local_keys"),
        };
      }
      if (!sessionReady) {
        return { ok: false, code: "send_failed", error: "Encryption session is initializing. Please wait." };
      }
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, code: "offline", error: formatEditError("offline") };
      }
      if (newText === target.originalText) {
        updateSnapshot({ editingTarget: null });
        return { ok: true, closed: true };
      }
      if (newText.trim().length === 0) {
        return { ok: false, code: "empty", error: formatEditError("empty") };
      }

      const peerId = getPeerIdForConversation(target.conversationId);
      if (!peerId) {
        return { ok: false, code: "send_failed", error: formatEditError("send_failed") };
      }

      // Never accept a changed key automatically.
      if (snapshot.peerTrustStates?.[peerId] === "KEY_CHANGED") {
        bumpKeyChangeBanner(peerId);
        return {
          ok: false,
          code: "identity_changed",
          error: formatEditError("identity_changed"),
        };
      }

      try {
        const json = encodeMessagePayload({ type: "TEXT", text: newText });
        if (textEncoder.encode(json).byteLength > MAX_BODY_BYTES) {
          return {
            ok: false,
            code: "invalid_payload",
            error: formatEditError("invalid_payload"),
          };
        }
      } catch (err) {
        return {
          ok: false,
          code: "invalid_payload",
          error: err instanceof MessagePayloadError ? err.message : formatEditError("invalid_payload"),
        };
      }

      clearEditError(target.messageId);

      try {
        await session.messenger.sendEdit(
          target.conversationId,
          peerId,
          target.messageId,
          newText,
        );
      } catch (err) {
        if (disposed) {
          return { ok: false, code: "send_failed", error: formatEditError("send_failed") };
        }
        if (
          err instanceof IdentityChangedError ||
          (err instanceof Error && err.name === "IdentityChangedError")
        ) {
          await refreshPeerTrustState(peerId);
          bumpKeyChangeBanner(peerId);
          return {
            ok: false,
            code: "identity_changed",
            error: formatEditError("identity_changed"),
          };
        }
        if (err instanceof MessageActionError) {
          if (err.code === "unchanged") {
            updateSnapshot({ editingTarget: null });
            return { ok: true, closed: true };
          }
          return { ok: false, code: err.code, error: formatEditError(err.code) };
        }
        if (err instanceof MessagePayloadError) {
          return {
            ok: false,
            code: "invalid_payload",
            error: formatEditError("invalid_payload"),
          };
        }
        return {
          ok: false,
          code: "send_failed",
          error: formatEditError("send_failed"),
        };
      }

      if (disposed) {
        return { ok: true };
      }

      // Close edit mode only if the user is still editing this exact edit token.
      if (snapshot.editingTarget?.token === target.token) {
        updateSnapshot({ editingTarget: null });
      }
      await hydrateTimeline(target.conversationId);
      await refreshPreviewForConversation(target.conversationId);
      notifyOtherTabs(target.conversationId);

      // Start confirmation checks against server history (only if still pending).
      const pending = await session.messageStore.getPendingEdit(target.messageId);
      if (pending && !disposed && snapshot.connectionStatus === "authenticated") {
        void runEditConfirmCheck(target.messageId, 0);
      }

      return { ok: true };
    },

    retryRejectedEdit(conversationId: string, messageId: string): SaveEditResult {
      if (disposed) {
        return { ok: false, code: "send_failed", error: formatEditError("send_failed") };
      }
      const err = snapshot.editErrors?.[messageId];
      const peerId = getPeerIdForConversation(conversationId);
      if (peerId && snapshot.peerTrustStates?.[peerId] === "KEY_CHANGED") {
        bumpKeyChangeBanner(peerId);
        return {
          ok: false,
          code: "identity_changed",
          error: formatEditError("identity_changed"),
        };
      }
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, code: "offline", error: formatEditError("offline") };
      }
      const msg = getTimeline(conversationId).messages.find((m) => m.id === messageId);
      if (!msg || !msg.canEdit || msg.isDeleted || msg.isRetracted || msg.isEditPending) {
        return {
          ok: false,
          code: msg?.isEditPending ? "edit_pending" : "not_text",
          error: formatEditError(msg?.isEditPending ? "edit_pending" : "not_text"),
        };
      }

      clearEditError(messageId);
      editTargetSeq += 1;
      updateSnapshot({
        editingTarget: {
          conversationId,
          messageId,
          originalText: msg.text,
          initialText: err?.rejectedText ? err.rejectedText : msg.text,
          token: editTargetSeq,
        },
      });
      return { ok: true };
    },

    clearEditError,

    dispose(): void {
      if (disposed) return;
      unregisterUnreadCleanup();
      draftStore.dispose?.();
      cleanupTimersAndListeners();
    },
  };
}
