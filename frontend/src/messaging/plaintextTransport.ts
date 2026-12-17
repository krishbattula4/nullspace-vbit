import { decodeMessagePayload, encodeMessagePayload } from "../crypto/messagePayload";
import {
  createChatApi,
  DEFAULT_HISTORY_PAGE_SIZE as CHAT_API_DEFAULT_PAGE_SIZE,
  type ConversationApiRecord,
} from "../lib/chatApi";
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
  encodeClientFrame,
  messageFrame,
  type ClientFrame,
  type ServerAckFrame,
  type ServerErrorFrame,
  type ServerFrame,
  type ServerMessageFrame,
} from "../lib/protocol";
import { MAX_WIRE_FRAME_BYTES } from "../lib/wsClient";
import {
  EMPTY_TIMELINE_STATE,
  type ConnectionStatus,
  type ConversationItem,
  type ConversationTimelineState,
  type MessageDeliveryState,
  type MessagingTransport,
  type MessagingTransportSnapshot,
  type SendMessageResult,
  type TimelineMessage,
} from "./transport";

export type { ConversationApiRecord };

export const UNDISPLAYABLE_MESSAGE_TEXT = "Message can't be displayed";
export const DEFAULT_ACK_TIMEOUT_MS = 10_000;
export const DEFAULT_HISTORY_PAGE_SIZE = CHAT_API_DEFAULT_PAGE_SIZE;
export { UNREAD_STORAGE_PREFIX };

const BASE64_CHUNK_SIZE = 8192;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const DELIVERY_RANK: Record<MessageDeliveryState, number> = {
  FAILED: -1,
  SENDING: 0,
  SENT: 1,
  QUEUED: 2,
  DELIVERED: 3,
  READ: 4,
};

export interface PlaintextTransportTimer {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

const defaultTransportTimer: PlaintextTransportTimer = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
};

export interface PlaintextTransportApi {
  listConversations(): Promise<ConversationApiRecord[]>;
  createConversation(peerId: string): Promise<ConversationApiRecord>;
  fetchMessages(
    conversationId: string,
    options?: { before?: string; limit?: number },
  ): Promise<ServerHistoryMessage[]>;
}

export interface PlaintextTransportOptions {
  userId: string;
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
  sendFrame: (frame: ClientFrame) => void | Promise<void>;
  api?: PlaintextTransportApi;
  draftStorage?: StorageLike | null;
  storageKind?: DraftStorageKind;
  timer?: PlaintextTransportTimer;
  ackTimeoutMs?: number;
  pageSize?: number;
  now?: () => Date;
  newId?: () => string;
}

interface PendingAck {
  conversationId: string;
  timerId: unknown;
}

interface PendingConversationActivity {
  lastMessageAt: string | null;
  unreadDelta: number;
}

interface RefreshOverlapAnchor {
  ids: Set<string>;
  clientMsgIds: Set<string>;
}

interface StoredUnreadEntry {
  unreadCount: number;
  lastReadAt: string | null;
}

function loadUnreadMapForUser(
  userId: string,
  storage: StorageLike | null,
): Record<string, StoredUnreadEntry> {
  if (!userId || !storage) {
    return {};
  }
  try {
    const raw = storage.getItem(getUnreadStorageKey(userId));
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, StoredUnreadEntry> = {};
    for (const [convId, entry] of Object.entries(parsed)) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const candidate = entry as Record<string, unknown>;
      const count =
        typeof candidate.unreadCount === "number" &&
        Number.isInteger(candidate.unreadCount) &&
        candidate.unreadCount >= 0
          ? candidate.unreadCount
          : 0;
      const lastReadAt = typeof candidate.lastReadAt === "string" ? candidate.lastReadAt : null;
      if (count > 0 || lastReadAt !== null) {
        result[convId] = { unreadCount: count, lastReadAt };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistUnreadMapForUser(
  userId: string,
  unreadMap: Record<string, StoredUnreadEntry>,
  storage: StorageLike | null,
): void {
  if (!userId || !storage) {
    return;
  }
  const key = getUnreadStorageKey(userId);
  try {
    if (Object.keys(unreadMap).length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(unreadMap));
    }
  } catch {
    // Best-effort persistence: ignore quota or storage access errors.
  }
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encodes a text message into a canonical Base64 UTF-8 payload string
 * using `encodeMessagePayload({ type: "TEXT", text })` for ctype: 1 transport.
 */
export function encodePlaintextBody(text: string): string {
  const json = encodeMessagePayload({ type: "TEXT", text });
  const bytes = textEncoder.encode(json);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BODY_BYTES) {
    throw new Error(`Encoded message body exceeds maximum ${MAX_BODY_BYTES} bytes`);
  }
  return uint8ArrayToBase64(bytes);
}

/**
 * Decodes a Base64 UTF-8 ctype: 1 body via `decodeMessagePayload()`.
 * Never throws: any invalid Base64, UTF-8, JSON, or payload validation error
 * returns `{ text: "Message can't be displayed", decodeFailed: true }`.
 */
export function decodePlaintextBody(bodyBase64: string): {
  text: string;
  decodeFailed: boolean;
} {
  if (typeof bodyBase64 !== "string" || bodyBase64.length === 0) {
    return { text: UNDISPLAYABLE_MESSAGE_TEXT, decodeFailed: true };
  }

  try {
    const bytes = base64ToUint8Array(bodyBase64);
    const plaintext = textDecoder.decode(bytes);
    const payload = decodeMessagePayload(plaintext);
    if (payload.type === "TEXT") {
      return { text: payload.text, decodeFailed: false };
    }
    return { text: UNDISPLAYABLE_MESSAGE_TEXT, decodeFailed: true };
  } catch {
    return { text: UNDISPLAYABLE_MESSAGE_TEXT, decodeFailed: true };
  }
}

function decodeHistoryMessageText(msg: ServerHistoryMessage): {
  text: string;
  decodeFailed: boolean;
} {
  if (!msg.versions || msg.versions.length === 0) {
    return { text: UNDISPLAYABLE_MESSAGE_TEXT, decodeFailed: true };
  }
  let target = msg.versions[0];
  for (const v of msg.versions) {
    if (v.versionNo > target.versionNo) {
      target = v;
    }
  }
  if (
    target.erasedAt !== null ||
    target.action === "DELETE" ||
    target.action === "RETRACT" ||
    target.ciphertext.length === 0
  ) {
    return { text: UNDISPLAYABLE_MESSAGE_TEXT, decodeFailed: true };
  }
  return decodePlaintextBody(target.ciphertext);
}

function resolveHistoryStatus(msg: ServerHistoryMessage): MessageDeliveryState {
  if (msg.readAt !== null) return "READ";
  if (msg.status === "DELIVERED" || msg.deliveredAt !== null) return "DELIVERED";
  return msg.status;
}

function pickHigherStatus(
  current: MessageDeliveryState,
  incoming: MessageDeliveryState,
): MessageDeliveryState {
  return DELIVERY_RANK[incoming] >= DELIVERY_RANK[current] ? incoming : current;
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

function compareHistoryMessages(a: ServerHistoryMessage, b: ServerHistoryMessage): number {
  const tsA = sortableTimestamp(a.createdAt);
  const tsB = sortableTimestamp(b.createdAt);
  if (tsA < tsB) return -1;
  if (tsA > tsB) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function findOldestHistoryMessage(page: ServerHistoryMessage[]): ServerHistoryMessage | null {
  if (page.length === 0) return null;
  let oldest = page[0];
  for (let i = 1; i < page.length; i++) {
    if (compareHistoryMessages(page[i], oldest) < 0) {
      oldest = page[i];
    }
  }
  return oldest;
}

function overlapsRefreshAnchor(
  page: ServerHistoryMessage[],
  anchor: RefreshOverlapAnchor,
): boolean {
  if (anchor.ids.size === 0 && anchor.clientMsgIds.size === 0) {
    return false;
  }
  return page.some(
    (msg) =>
      anchor.ids.has(msg.id) ||
      (msg.clientMsgId !== null && anchor.clientMsgIds.has(msg.clientMsgId)),
  );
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

function formatErrorMessage(code: string, detail?: string): string {
  if (code === "rate_limited") {
    return "You're sending messages too quickly. Please wait a few seconds and try again.";
  }
  return detail && detail.trim().length > 0 ? detail : "Message could not be sent.";
}

/**
 * Temporary P2.6 plaintext WebSocket/REST messaging transport behind `useMessaging()`.
 * Replaced in P3.6b by Signal-encrypted `SecureMessenger` + `historySync`.
 */
export function createPlaintextTransport(
  options: PlaintextTransportOptions,
): MessagingTransport {
  const {
    userId,
    authFetch,
    sendFrame,
    api = createChatApi(authFetch),
    draftStorage,
    storageKind = "local",
    timer = defaultTransportTimer,
    ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
    pageSize = DEFAULT_HISTORY_PAGE_SIZE,
    now = () => new Date(),
    newId = () => crypto.randomUUID(),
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
  const initialRequestSeq = new Map<string, number>();
  const olderRequestSeq = new Map<string, number>();
  const historyLoadedConversations = new Set<string>();
  const historyRefreshNeeded = new Set<string>();
  const refreshOverlapAnchors = new Map<string, RefreshOverlapAnchor>();

  let disposed = false;
  let loggedOut = false;
  let lastMicros = 0;
  let conversationsRefreshSeq = 0;

  let snapshot: MessagingTransportSnapshot = {
    connectionStatus: "disconnected",
    conversations: [],
    conversationsLoading: false,
    conversationsError: null,
    activeConversationId: null,
    timelines: {},
    drafts: draftStore.getAll(),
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

  function clearPendingAck(clientMsgId: string): void {
    const pending = pendingAcks.get(clientMsgId);
    if (!pending) return;
    timer.clearTimeout(pending.timerId);
    pendingAcks.delete(clientMsgId);
  }

  function markPendingBubbleFailed(
    conversationId: string,
    clientMsgId: string,
    errorCode: string,
    errorMessage: string,
  ): void {
    const timeline = getTimeline(conversationId);
    let changed = false;
    const nextMessages = timeline.messages.map((msg) => {
      // Never mark an already server-confirmed message as FAILED.
      if (msg.clientMsgId === clientMsgId && msg.id === null && msg.status === "SENDING") {
        changed = true;
        return {
          ...msg,
          status: "FAILED" as const,
          errorCode,
          errorMessage,
        };
      }
      return msg;
    });
    if (changed) {
      setTimeline(conversationId, { ...timeline, messages: nextMessages });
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

  function maxTimestamp(...timestamps: Array<string | null | undefined>): string | null {
    let best: string | null = null;
    for (const ts of timestamps) {
      if (typeof ts === "string" && (best === null || ts > best)) {
        best = ts;
      }
    }
    return best;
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

  function handleIncomingMessageFrame(frame: ServerMessageFrame): void {
    const knownConversation = snapshot.conversations.some((c) => c.id === frame.conversation_id);
    if (!knownConversation) {
      void refreshConversations();
    }

    const timeline = getTimeline(frame.conversation_id);
    const { text, decodeFailed } = decodePlaintextBody(frame.body);

    // 1. Deduplicate incoming MESSAGE frames using message_id.
    const existingIdx = timeline.messages.findIndex((m) => m.id === frame.message_id);
    const isNewMessage = existingIdx === -1;
    if (!isNewMessage) {
      const existing = timeline.messages[existingIdx];
      const merged: TimelineMessage = {
        ...existing,
        text,
        decodeFailed,
        createdAt: frame.created_at,
        status: pickHigherStatus(existing.status, "SENT"),
      };
      const nextMessages = [...timeline.messages];
      nextMessages[existingIdx] = merged;
      nextMessages.sort(compareTimelineMessages);
      setTimeline(frame.conversation_id, { ...timeline, messages: nextMessages });
    } else {
      // 2. No matching message_id exists -> insert as a separate server message (never match by text/FIFO).
      const serverEntry: TimelineMessage = {
        localKey: frame.message_id,
        id: frame.message_id,
        clientMsgId: null,
        conversationId: frame.conversation_id,
        senderId: frame.sender_id,
        isOwn: frame.sender_id === userId,
        text,
        decodeFailed,
        createdAt: frame.created_at,
        status: "SENT",
      };
      const nextMessages = [...timeline.messages, serverEntry].sort(compareTimelineMessages);
      setTimeline(frame.conversation_id, { ...timeline, messages: nextMessages });
    }

    const isUnread =
      isNewMessage &&
      frame.sender_id !== userId &&
      frame.conversation_id !== snapshot.activeConversationId;
    if (
      isNewMessage &&
      frame.sender_id !== userId &&
      frame.conversation_id === snapshot.activeConversationId
    ) {
      saveUnreadEntry(frame.conversation_id, 0, frame.created_at);
    }
    touchConversationActivity(frame.conversation_id, frame.created_at, isUnread);
  }

  function handleAckFrame(frame: ServerAckFrame): void {
    clearPendingAck(frame.client_msg_id);

    // Locate optimistic (by clientMsgId) and/or server-inserted (by message_id) bubbles.
    let targetConversationId: string | null = null;
    for (const [convId, timeline] of Object.entries(snapshot.timelines)) {
      if (
        timeline.messages.some(
          (m) => m.clientMsgId === frame.client_msg_id || m.id === frame.message_id,
        )
      ) {
        targetConversationId = convId;
        break;
      }
    }
    if (!targetConversationId) {
      return;
    }

    const timeline = getTimeline(targetConversationId);
    const optimisticIdx = timeline.messages.findIndex(
      (m) => m.clientMsgId === frame.client_msg_id,
    );
    const serverIdx = timeline.messages.findIndex((m) => m.id === frame.message_id);

    let nextMessages: TimelineMessage[];

    if (optimisticIdx !== -1 && serverIdx !== -1 && optimisticIdx !== serverIdx) {
      // Both exist (MESSAGE arrived before ACK): coalesce into one bubble preserving optimistic localKey.
      const optimistic = timeline.messages[optimisticIdx];
      const server = timeline.messages[serverIdx];
      const coalesced: TimelineMessage = {
        ...optimistic,
        localKey: optimistic.localKey,
        id: frame.message_id,
        clientMsgId: frame.client_msg_id,
        createdAt: frame.created_at,
        status: pickHigherStatus(
          pickHigherStatus(optimistic.status, server.status),
          frame.status,
        ),
        errorCode: undefined,
        errorMessage: undefined,
      };
      nextMessages = timeline.messages
        .filter((_, idx) => idx !== serverIdx)
        .map((m) => (m.localKey === optimistic.localKey ? coalesced : m));
    } else if (optimisticIdx !== -1) {
      // Normal ACK, or late ACK recovering a FAILED bubble: update optimistic bubble in place.
      const optimistic = timeline.messages[optimisticIdx];
      const updated: TimelineMessage = {
        ...optimistic,
        id: frame.message_id,
        clientMsgId: frame.client_msg_id,
        createdAt: frame.created_at,
        status: pickHigherStatus(optimistic.status, frame.status),
        errorCode: undefined,
        errorMessage: undefined,
      };
      nextMessages = [...timeline.messages];
      nextMessages[optimisticIdx] = updated;
    } else if (serverIdx !== -1) {
      const server = timeline.messages[serverIdx];
      const updated: TimelineMessage = {
        ...server,
        clientMsgId: frame.client_msg_id,
        createdAt: frame.created_at,
        status: pickHigherStatus(server.status, frame.status),
      };
      nextMessages = [...timeline.messages];
      nextMessages[serverIdx] = updated;
    } else {
      return;
    }

    nextMessages.sort(compareTimelineMessages);
    setTimeline(targetConversationId, { ...timeline, messages: nextMessages });
    touchConversationActivity(targetConversationId, frame.created_at, false);
  }

  function handleErrorFrame(frame: ServerErrorFrame): void {
    if (!frame.client_msg_id) {
      return;
    }
    const pending = pendingAcks.get(frame.client_msg_id);
    clearPendingAck(frame.client_msg_id);

    const convId =
      pending?.conversationId ??
      Object.keys(snapshot.timelines).find((cid) =>
        snapshot.timelines[cid].messages.some((m) => m.clientMsgId === frame.client_msg_id),
      );
    if (!convId) {
      return;
    }

    markPendingBubbleFailed(
      convId,
      frame.client_msg_id,
      frame.code,
      formatErrorMessage(frame.code, frame.detail),
    );
  }

  function handleStatusFrame(messageId: string, nextStatus: MessageDeliveryState): void {
    for (const [convId, timeline] of Object.entries(snapshot.timelines)) {
      const idx = timeline.messages.findIndex((m) => m.id === messageId);
      if (idx === -1) continue;
      const existing = timeline.messages[idx];
      const mergedStatus = pickHigherStatus(existing.status, nextStatus);
      if (mergedStatus === existing.status) return;
      const nextMessages = [...timeline.messages];
      nextMessages[idx] = { ...existing, status: mergedStatus };
      setTimeline(convId, { ...timeline, messages: nextMessages });
      return;
    }
  }

  function markConversationForRefresh(conversationId: string): void {
    const timeline = getTimeline(conversationId);
    const hasLoadedHistory = historyLoadedConversations.has(conversationId);

    // An unopened conversation with no cached messages has no pre-disconnect history to anchor
    // against; skip creating an empty anchor so live messages arriving before a later disconnect
    // are captured on that subsequent reconnect.
    if (!hasLoadedHistory && timeline.messages.length === 0) {
      return;
    }

    if (historyRefreshNeeded.has(conversationId)) {
      return;
    }

    const ids = new Set<string>();
    const clientMsgIds = new Set<string>();
    for (const msg of timeline.messages) {
      if (msg.id) ids.add(msg.id);
      if (msg.clientMsgId) clientMsgIds.add(msg.clientMsgId);
    }
    refreshOverlapAnchors.set(conversationId, { ids, clientMsgIds });
    historyRefreshNeeded.add(conversationId);
  }

  function mergeHistoryPage(
    conversationId: string,
    page: ServerHistoryMessage[],
    optionsArg: { hasMoreOlderOverride?: boolean } = {},
  ): void {
    const timeline = getTimeline(conversationId);
    const byId = new Map<string, TimelineMessage>();
    const byClientMsgId = new Map<string, TimelineMessage>();
    const mergedList: TimelineMessage[] = [];

    for (const existing of timeline.messages) {
      mergedList.push(existing);
      if (existing.id) byId.set(existing.id, existing);
      if (existing.clientMsgId) byClientMsgId.set(existing.clientMsgId, existing);
    }

    for (const serverMsg of page) {
      const { text, decodeFailed } = decodeHistoryMessageText(serverMsg);
      const serverStatus = resolveHistoryStatus(serverMsg);

      const idMatch = byId.get(serverMsg.id);
      const clientMatch = serverMsg.clientMsgId
        ? byClientMsgId.get(serverMsg.clientMsgId)
        : undefined;

      if (serverMsg.clientMsgId) {
        clearPendingAck(serverMsg.clientMsgId);
      }

      if (idMatch && clientMatch && idMatch !== clientMatch) {
        // Coalesce both into the optimistic clientMatch (preserving its localKey).
        const coalesced: TimelineMessage = {
          ...clientMatch,
          id: serverMsg.id,
          clientMsgId: serverMsg.clientMsgId,
          text,
          decodeFailed,
          createdAt: serverMsg.createdAt,
          status: pickHigherStatus(
            pickHigherStatus(clientMatch.status, idMatch.status),
            serverStatus,
          ),
          errorCode: undefined,
          errorMessage: undefined,
        };
        const idxToRemove = mergedList.indexOf(idMatch);
        if (idxToRemove !== -1) mergedList.splice(idxToRemove, 1);
        const idxToReplace = mergedList.indexOf(clientMatch);
        if (idxToReplace !== -1) mergedList[idxToReplace] = coalesced;
        byId.set(serverMsg.id, coalesced);
        if (coalesced.clientMsgId) byClientMsgId.set(coalesced.clientMsgId, coalesced);
      } else {
        const target = idMatch ?? clientMatch;
        if (target) {
          const updated: TimelineMessage = {
            ...target,
            id: serverMsg.id,
            clientMsgId: serverMsg.clientMsgId ?? target.clientMsgId,
            text,
            decodeFailed,
            createdAt: serverMsg.createdAt,
            status: pickHigherStatus(target.status, serverStatus),
            errorCode: undefined,
            errorMessage: undefined,
          };
          const idx = mergedList.indexOf(target);
          if (idx !== -1) mergedList[idx] = updated;
          byId.set(serverMsg.id, updated);
          if (updated.clientMsgId) byClientMsgId.set(updated.clientMsgId, updated);
        } else {
          const entry: TimelineMessage = {
            localKey: serverMsg.id,
            id: serverMsg.id,
            clientMsgId: serverMsg.clientMsgId,
            conversationId: serverMsg.conversationId,
            senderId: serverMsg.senderId,
            isOwn: serverMsg.senderId === userId,
            text,
            decodeFailed,
            createdAt: serverMsg.createdAt,
            status: serverStatus,
          };
          mergedList.push(entry);
          byId.set(serverMsg.id, entry);
          if (entry.clientMsgId) byClientMsgId.set(entry.clientMsgId, entry);
        }
      }
    }

    mergedList.sort(compareTimelineMessages);
    const nextHasMore =
      optionsArg.hasMoreOlderOverride !== undefined
        ? optionsArg.hasMoreOlderOverride
        : timeline.hasMoreOlder;

    setTimeline(conversationId, {
      ...timeline,
      messages: mergedList,
      isLoadingInitial: false,
      isLoadingOlder: false,
      hasMoreOlder: nextHasMore,
      error: null,
    });

    if (conversationId === snapshot.activeConversationId) {
      const newestServer = [...mergedList].reverse().find((m) => m.id !== null);
      if (newestServer) {
        saveUnreadEntry(conversationId, 0, newestServer.createdAt);
      }
    }
  }

  async function loadInitialMessages(conversationId: string): Promise<void> {
    if (disposed) return;
    const seq = (initialRequestSeq.get(conversationId) ?? 0) + 1;
    initialRequestSeq.set(conversationId, seq);

    const current = getTimeline(conversationId);
    setTimeline(conversationId, {
      ...current,
      isLoadingInitial: true,
      error: null,
    });

    try {
      const isFirstHistoryLoad = !historyLoadedConversations.has(conversationId);
      const anchor = refreshOverlapAnchors.get(conversationId);
      const hasAnchorEntries =
        anchor !== undefined && (anchor.ids.size > 0 || anchor.clientMsgIds.size > 0);
      const shouldCoverGap =
        historyRefreshNeeded.has(conversationId) &&
        (!isFirstHistoryLoad || hasAnchorEntries);

      const fetchedMessages: ServerHistoryMessage[] = [];
      const seenPageMessageIds = new Set<string>();
      let beforeCursor: string | undefined;
      let lastPageLength = 0;

      while (true) {
        const page = await api.fetchMessages(
          conversationId,
          beforeCursor !== undefined
            ? { before: beforeCursor, limit: pageSize }
            : { limit: pageSize },
        );
        if (disposed || initialRequestSeq.get(conversationId) !== seq) {
          return;
        }
        fetchedMessages.push(...page);
        lastPageLength = page.length;

        if (!shouldCoverGap || page.length === 0 || page.length < pageSize) {
          break;
        }
        if (anchor && overlapsRefreshAnchor(page, anchor)) {
          break;
        }
        const oldestMsg = findOldestHistoryMessage(page);
        if (
          !oldestMsg ||
          oldestMsg.id === beforeCursor ||
          seenPageMessageIds.has(oldestMsg.id)
        ) {
          break;
        }
        for (const msg of page) {
          seenPageMessageIds.add(msg.id);
        }
        beforeCursor = oldestMsg.id;
      }

      historyLoadedConversations.add(conversationId);
      historyRefreshNeeded.delete(conversationId);
      refreshOverlapAnchors.delete(conversationId);

      const hasMoreOlderOverride = isFirstHistoryLoad
        ? lastPageLength >= pageSize
        : lastPageLength < pageSize
          ? false
          : undefined;

      mergeHistoryPage(conversationId, fetchedMessages, {
        hasMoreOlderOverride,
      });
    } catch (err) {
      if (disposed || initialRequestSeq.get(conversationId) !== seq) {
        return;
      }
      const latest = getTimeline(conversationId);
      setTimeline(conversationId, {
        ...latest,
        isLoadingInitial: false,
        error: err instanceof Error ? err.message : "Unable to load messages.",
      });
    }
  }

  async function refreshConversations(): Promise<void> {
    if (disposed) return;

    const seq = ++conversationsRefreshSeq;
    updateSnapshot({
      conversationsLoading: snapshot.conversations.length === 0,
      conversationsError: null,
    });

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
        };
      });
      items.sort(compareConversationsNewestFirst);
      updateSnapshot({
        conversations: items,
        conversationsLoading: false,
        conversationsError: null,
      });
    } catch (err) {
      if (disposed || seq !== conversationsRefreshSeq) return;
      updateSnapshot({
        conversationsLoading: false,
        conversationsError:
          err instanceof Error ? err.message : "Unable to load conversations.",
      });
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
    const newestServerMsg = [...timeline.messages]
      .reverse()
      .find((m) => m.id !== null);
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

  function dispatchFrameSend(
    conversationId: string,
    clientMsgId: string,
    frame: ClientFrame,
  ): SendMessageResult {
    armAckTimeout(conversationId, clientMsgId);
    try {
      const maybePromise = sendFrame(frame);
      if (
        maybePromise !== null &&
        typeof maybePromise === "object" &&
        "catch" in maybePromise &&
        typeof (maybePromise as Promise<void>).catch === "function"
      ) {
        void (maybePromise as Promise<void>).catch((err) => {
          if (disposed || !pendingAcks.has(clientMsgId)) return;
          clearPendingAck(clientMsgId);
          markPendingBubbleFailed(
            conversationId,
            clientMsgId,
            "send_failed",
            err instanceof Error ? err.message : "Failed to send message.",
          );
        });
      }
      return { ok: true, clientMsgId };
    } catch (err) {
      clearPendingAck(clientMsgId);
      const message = err instanceof Error ? err.message : "Failed to send message.";
      markPendingBubbleFailed(conversationId, clientMsgId, "send_failed", message);
      return { ok: false, error: message };
    }
  }

  function cleanupTimersAndListeners(): void {
    disposed = true;
    for (const pending of pendingAcks.values()) {
      timer.clearTimeout(pending.timerId);
    }
    pendingAcks.clear();
    pendingConversationActivity.clear();
    listeners.clear();
  }

  const unregisterUnreadCleanup = registerUnreadCleanup(userId, () => {
    loggedOut = true;
    unreadMap = {};
    snapshot = { ...snapshot, drafts: {} };
    if (userId && resolvedStorage) {
      try {
        resolvedStorage.removeItem(getUnreadStorageKey(userId));
      } catch {
        // Best-effort cleanup.
      }
    }
    cleanupTimersAndListeners();
  });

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

    handleServerFrame(frame: ServerFrame): void {
      if (disposed) return;
      switch (frame.type) {
        case "MESSAGE":
          handleIncomingMessageFrame(frame);
          break;
        case "ACK":
          handleAckFrame(frame);
          break;
        case "ERROR":
          handleErrorFrame(frame);
          break;
        case "DELIVERED":
          handleStatusFrame(frame.message_id, "DELIVERED");
          break;
        case "READ":
          handleStatusFrame(frame.message_id, "READ");
          break;
        default:
          break;
      }
    },

    handleConnectionStatus(nextStatus: ConnectionStatus): void {
      if (disposed) return;
      const prevStatus = snapshot.connectionStatus;
      if (prevStatus !== nextStatus) {
        updateSnapshot({ connectionStatus: nextStatus });
      }

      if (nextStatus !== "authenticated") {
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
          ...historyLoadedConversations,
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

      markConversationRead(conversationId);
      const timeline = getTimeline(conversationId);
      const needsHistory =
        !historyLoadedConversations.has(conversationId) ||
        historyRefreshNeeded.has(conversationId);
      if (needsHistory && !timeline.isLoadingInitial) {
        void loadInitialMessages(conversationId);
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
      };
      const filtered = snapshot.conversations.filter((c) => c.id !== item.id);
      const nextConversations = [item, ...filtered].sort(compareConversationsNewestFirst);
      updateSnapshot({ conversations: nextConversations });
      return item;
    },

    async loadOlderMessages(conversationId: string): Promise<void> {
      if (disposed) return;
      const current = getTimeline(conversationId);
      if (current.isLoadingOlder || current.isLoadingInitial || !current.hasMoreOlder) {
        return;
      }
      const oldestServer = current.messages.find((m) => m.id !== null);
      if (!oldestServer || !oldestServer.id) {
        return;
      }

      const seq = (olderRequestSeq.get(conversationId) ?? 0) + 1;
      olderRequestSeq.set(conversationId, seq);
      setTimeline(conversationId, { ...current, isLoadingOlder: true, error: null });

      try {
        const page = await api.fetchMessages(conversationId, {
          before: oldestServer.id,
          limit: pageSize,
        });
        if (disposed || olderRequestSeq.get(conversationId) !== seq) {
          return;
        }
        mergeHistoryPage(conversationId, page, {
          hasMoreOlderOverride: page.length >= pageSize,
        });
      } catch (err) {
        if (disposed || olderRequestSeq.get(conversationId) !== seq) {
          return;
        }
        const latest = getTimeline(conversationId);
        setTimeline(conversationId, {
          ...latest,
          isLoadingOlder: false,
          error: err instanceof Error ? err.message : "Unable to load older messages.",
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
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, error: "Not connected. Wait for connection to send." };
      }

      let body: string;
      try {
        body = encodePlaintextBody(text);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Message cannot be encoded.",
        };
      }

      const clientMsgId = newId();
      let frame: ClientFrame;
      try {
        frame = messageFrame(conversationId, clientMsgId, 1, body);
        const wireBytes = textEncoder.encode(encodeClientFrame(frame)).byteLength;
        if (wireBytes > MAX_WIRE_FRAME_BYTES) {
          return {
            ok: false,
            error: `Message size exceeds maximum ${MAX_WIRE_FRAME_BYTES} bytes.`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Message frame is invalid.",
        };
      }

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

      const timeline = getTimeline(conversationId);
      const nextMessages = [...timeline.messages, optimistic].sort(compareTimelineMessages);
      setTimeline(conversationId, { ...timeline, messages: nextMessages });

      const result = dispatchFrameSend(conversationId, clientMsgId, frame);
      if (result.ok) {
        const nextDrafts = draftStore.clear(conversationId);
        updateSnapshot({ drafts: nextDrafts });
      }
      return result;
    },

    retryMessage(conversationId: string, clientMsgId: string): SendMessageResult {
      if (disposed) {
        return { ok: false, error: "Messaging transport is closed." };
      }
      if (snapshot.connectionStatus !== "authenticated") {
        return { ok: false, error: "Not connected. Wait for connection to retry." };
      }

      const timeline = getTimeline(conversationId);
      const targetIdx = timeline.messages.findIndex(
        (m) => m.clientMsgId === clientMsgId && m.status === "FAILED" && m.id === null,
      );
      if (targetIdx === -1) {
        return { ok: false, error: "Failed message not found for retry." };
      }

      const target = timeline.messages[targetIdx];
      let frame: ClientFrame;
      try {
        const body = encodePlaintextBody(target.text);
        frame = messageFrame(conversationId, clientMsgId, 1, body);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Message cannot be encoded.",
        };
      }

      const nextMessages = [...timeline.messages];
      nextMessages[targetIdx] = {
        ...target,
        status: "SENDING",
        errorCode: undefined,
        errorMessage: undefined,
      };
      setTimeline(conversationId, { ...timeline, messages: nextMessages });

      return dispatchFrameSend(conversationId, clientMsgId, frame);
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
