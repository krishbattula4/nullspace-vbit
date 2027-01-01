// @vitest-environment jsdom
import { setWebCrypto } from "@privacyresearch/libsignal-protocol-typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJsdomWebCrypto } from "../test/jsdomWebCrypto";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { encodeMessagePayload, MAX_TEXT_CHARS } from "../crypto/messagePayload";
import { maintainPrekeys, wipePrekeyState } from "../crypto/prekeyMaintenance";
import { provisionKeys } from "../crypto/provision";
import { SessionManager } from "../crypto/session";
import { VerificationStore } from "../crypto/verification";
import { API_URL } from "../lib/api";
import { clearUserSessionStorage, getDraftStorageKey, getUnreadStorageKey } from "../lib/draftStore";
import type { ServerHistoryMessage } from "../lib/history";
import type { ClientFrame, ClientMessageFrame, ServerFrame } from "../lib/protocol";
import { MessageStore } from "../store/messageStore";
import { FakeKeyServer } from "../test/fakeKeyServer";
import { monotonicIso } from "../test/monotonicClock";
import {
  createEncryptedTransport,
  DEFAULT_ACK_TIMEOUT_MS,
  formatPreviewText,
  MAX_PREVIEW_CHARS,
  PREVIEW_CLOCK_SKEW_MS,
  RECEIPT_BURST_LIMIT,
  RECEIPT_MAX_RETRIES,
  RECEIPT_PACE_MS,
  RECEIPT_RETRY_BASE_MS,
  UNDISPLAYABLE_MESSAGE_TEXT,
  type BroadcastChannelLike,
  type ConversationApiRecord,
  type EncryptedTransportTimer,
} from "./encryptedTransport";
import { createMessagingSession, type MessagingSession } from "./session";
import type { MessagingApi } from "./transport";

const CONV_1 = "33333333-3333-4333-8333-333333333333";
const CONV_2 = "44444444-4444-4444-8444-444444444444";
const MSG_1 = "55555555-5555-4555-8555-555555555555";
const MSG_2 = "66666666-6666-4666-8666-666666666666";
const MSG_3 = "77777777-7777-4777-8777-777777777777";

function makeConversation(
  id: string,
  peerId: string,
  username = "bob",
  displayName = "Bob",
  lastMessageAt: string | null = null,
  unreadCount = 0,
): ConversationApiRecord {
  return {
    id,
    peer: {
      user_id: peerId,
      username,
      display_name: displayName,
      created_at: "2026-12-01T00:00:00.000000Z",
    },
    createdAt: "2026-12-01T00:00:00.000000Z",
    lastMessageAt,
    unreadCount,
  };
}

function createApiMock(
  peerId: string,
  convId = CONV_1,
): MessagingApi & {
  listConversations: ReturnType<typeof vi.fn<MessagingApi["listConversations"]>>;
  createConversation: ReturnType<typeof vi.fn<MessagingApi["createConversation"]>>;
  fetchMessages: ReturnType<typeof vi.fn<MessagingApi["fetchMessages"]>>;
  verifyConversation: ReturnType<typeof vi.fn<NonNullable<MessagingApi["verifyConversation"]>>>;
} {
  return {
    listConversations: vi
      .fn<MessagingApi["listConversations"]>()
      .mockResolvedValue([makeConversation(convId, peerId, "bob", "Bob", "2026-12-10T10:00:00.000000Z")]),
    createConversation: vi
      .fn<MessagingApi["createConversation"]>()
      .mockResolvedValue(makeConversation(CONV_2, peerId)),
    fetchMessages: vi.fn<MessagingApi["fetchMessages"]>().mockResolvedValue([]),
    verifyConversation: vi
      .fn<NonNullable<MessagingApi["verifyConversation"]>>()
      .mockResolvedValue(makeConversation(convId, peerId)),
  };
}

describe("createEncryptedTransport", () => {
  const userIdsToClean = new Set<string>();
  const sessionsToClose: MessagingSession[] = [];
  const transportsToDispose: Array<{ dispose(): void }> = [];
  let keyServer: FakeKeyServer;
  let hasInstanceRestore: (() => void) | null = null;

  function newUserId(): string {
    const id = crypto.randomUUID();
    userIdsToClean.add(id);
    return id;
  }

  async function encryptFromPeer(
    peerMgr: SessionManager,
    peerId: string,
    recipientId: string,
    text: string,
    overrides: Partial<ServerHistoryMessage> & { id: string } = { id: crypto.randomUUID() },
  ): Promise<{ frameBody: string; ctype: 1 | 3; historyItem: ServerHistoryMessage }> {
    const env = await peerMgr.encrypt(recipientId, encodeMessagePayload({ type: "TEXT", text }));
    const createdAt = overrides.createdAt ?? monotonicIso();
    return {
      frameBody: env.body,
      ctype: env.type,
      historyItem: {
        conversationId: CONV_1,
        senderId: peerId,
        clientMsgId: null,
        status: "SENT",
        currentVersion: 1,
        createdAt,
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: overrides.id,
            versionNo: 1,
            ctype: env.type,
            ciphertext: env.body,
            action: "CREATE",
            actorId: peerId,
            createdAt,
            erasedAt: null,
          },
        ],
        ...overrides,
      },
    };
  }

  async function createPublishedPeer(peerId: string): Promise<{
    signal: IndexedDBSignalStore;
    sessions: SessionManager;
  }> {
    const signal = new IndexedDBSignalStore(peerId);
    const { ensureKeysPublished } = await import("../crypto/keyPublisher");
    await ensureKeysPublished({
      userId: peerId,
      store: signal,
      authFetch: keyServer.createAuthFetch(peerId),
    });
    const sessions = new SessionManager(peerId, signal, keyServer);
    return { signal, sessions };
  }

  function createSessionAndTransport(opts: {
    userId: string;
    api: MessagingApi;
    sendFrame?: (frame: ClientFrame) => void | Promise<void>;
    ackTimeoutMs?: number;
    timer?: EncryptedTransportTimer;
    pageSize?: number;
    maxSyncPages?: number;
    now?: () => Date;
    initialSessionReady?: boolean;
    broadcastChannelFactory?: (name: string) => BroadcastChannelLike | null;
    receiptBurstLimit?: number;
    receiptPaceMs?: number;
    receiptMaxRetries?: number;
    receiptRetryBaseMs?: number;
    authFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  }) {
    const rawSend = opts.sendFrame ?? (() => {});
    const holder: { transport?: ReturnType<typeof createEncryptedTransport> } = {};

    const session = createMessagingSession({
      userId: opts.userId,
      authFetch: keyServer.createAuthFetch(opts.userId),
      getToken: () => `token-${opts.userId}`,
      sendFrame: (frame) => holder.transport!.dispatchClientFrame(frame, rawSend),
    });
    sessionsToClose.push(session);

    const transport = createEncryptedTransport({
      userId: opts.userId,
      session,
      authFetch: opts.authFetch ?? keyServer.createAuthFetch(opts.userId),
      api: opts.api,
      timer: opts.timer,
      ackTimeoutMs: opts.ackTimeoutMs,
      pageSize: opts.pageSize,
      maxSyncPages: opts.maxSyncPages,
      now: opts.now,
      initialSessionReady: opts.initialSessionReady ?? true,
      initialKeysStatus: opts.initialSessionReady === false ? "publishing" : "ok",
      broadcastChannelFactory: opts.broadcastChannelFactory,
      sendFrame: rawSend,
      receiptBurstLimit: opts.receiptBurstLimit,
      receiptPaceMs: opts.receiptPaceMs,
      receiptMaxRetries: opts.receiptMaxRetries,
      receiptRetryBaseMs: opts.receiptRetryBaseMs,
    });
    holder.transport = transport;
    transportsToDispose.push(transport);

    return { session, transport };
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    const compatCrypto = createJsdomWebCrypto();
    vi.stubGlobal("crypto", compatCrypto);
    setWebCrypto(compatCrypto);

    const origHasInstance = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);
    Object.defineProperty(ArrayBuffer, Symbol.hasInstance, {
      value: (instance: unknown) =>
        Object.prototype.toString.call(instance) === "[object ArrayBuffer]",
      configurable: true,
    });
    hasInstanceRestore = () => {
      if (origHasInstance) {
        Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInstance);
      } else {
        delete (ArrayBuffer as unknown as Record<symbol, unknown>)[Symbol.hasInstance];
      }
    };

    keyServer = new FakeKeyServer("default");
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), API_URL);
      if (url.pathname.startsWith("/keys/")) {
        const authHeader =
          init?.headers instanceof Headers
            ? init.headers.get("Authorization")
            : (init?.headers as Record<string, string> | undefined)?.Authorization;
        const uid = authHeader?.startsWith("Bearer token-")
          ? authHeader.slice("Bearer token-".length)
          : undefined;
        return keyServer.authFetch(url.pathname, init, uid);
      }
      throw new Error(`Unexpected network fetch in test: ${url.toString()}`);
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (transportsToDispose.length > 0) {
      transportsToDispose.pop()?.dispose();
    }
    while (sessionsToClose.length > 0) {
      sessionsToClose.pop()?.close();
    }
    for (const userId of userIdsToClean) {
      clearUserSessionStorage(userId);
      try {
        await new IndexedDBSignalStore(userId).wipe();
      } catch {
        // ignore cleanup error
      }
      try {
        await new MessageStore(userId).wipe();
      } catch {
        // ignore cleanup error
      }
      try {
        await new VerificationStore(userId).wipe();
      } catch {
        // ignore cleanup error
      }
      try {
        await wipePrekeyState(userId);
      } catch {
        // ignore cleanup error
      }
    }
    userIdsToClean.clear();
    hasInstanceRestore?.();
    hasInstanceRestore = null;
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("blocks offline send, preserves drafts, encrypts outgoing messages without wire plaintext, and clears draft on valid submit", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);

    const api = createApiMock(bobId);
    const sentFrames: ClientFrame[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
    });
    await session.publishKeys();

    transport.setDraft(CONV_1, "Secret draft text");
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("Secret draft text");

    // Offline send fails synchronously and preserves draft
    const offlineRes = transport.sendMessage(CONV_1, "Secret draft text");
    expect(offlineRes.ok).toBe(false);
    expect(sentFrames).toHaveLength(0);
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("Secret draft text");

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // Empty / over-limit validation fails synchronously and preserves draft
    expect(transport.sendMessage(CONV_1, "   ").ok).toBe(false);
    expect(transport.sendMessage(CONV_1, "x".repeat(MAX_TEXT_CHARS + 1)).ok).toBe(false);
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("Secret draft text");

    const okRes = transport.sendMessage(CONV_1, "Secret draft text");
    expect(okRes.ok).toBe(true);
    if (!okRes.ok) return;

    // Optimistic SENDING bubble appears immediately and draft is cleared
    expect(transport.getSnapshot().drafts[CONV_1]).toBeUndefined();
    expect(transport.getSnapshot().timelines[CONV_1].messages[0]).toMatchObject({
      localKey: okRes.clientMsgId,
      status: "SENDING",
      text: "Secret draft text",
    });

    await vi.waitFor(() => {
      expect(sentFrames).toHaveLength(1);
    });

    const wireFrame = sentFrames[0] as ClientMessageFrame;
    expect(wireFrame.type).toBe("MESSAGE");
    expect(wireFrame.ctype).toBe(3);
    expect(wireFrame.body).not.toContain("Secret draft text");
    expect(wireFrame.body).not.toContain(btoa("Secret draft text").slice(0, 10));
  });

  it("NN1 & h: never falls back to plaintext on encrypt failure and displays 'Message can't be displayed' for undecryptable or plain-base64 server bodies", async () => {
    const aliceId = newUserId();
    const bobNeverLoggedIn = newUserId(); // No keys published for Bob!

    const legacyBase64Body = btoa(JSON.stringify({ type: "TEXT", text: "injected plaintext" }));
    const api = createApiMock(bobNeverLoggedIn);
    api.fetchMessages.mockResolvedValue([
      {
        id: MSG_1,
        conversationId: CONV_1,
        senderId: bobNeverLoggedIn,
        clientMsgId: null,
        status: "SENT",
        currentVersion: 1,
        createdAt: "2026-12-10T09:00:00.000000Z",
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: MSG_1,
            versionNo: 1,
            ctype: 1,
            ciphertext: legacyBase64Body,
            action: "CREATE",
            actorId: bobNeverLoggedIn,
            createdAt: "2026-12-10T09:00:00.000000Z",
            erasedAt: null,
          },
        ],
      },
    ]);

    const sentFrames: ClientFrame[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (f) => {
        sentFrames.push(f);
      },
    });
    await session.publishKeys();

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // Open conversation -> legacy plain-base64 history message fails decryption -> shows fallback
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    expect(transport.getSnapshot().timelines[CONV_1].messages[0]).toMatchObject({
      id: MSG_1,
      text: UNDISPLAYABLE_MESSAGE_TEXT,
      decodeFailed: true,
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages[0].text).not.toContain("injected");

    // Live plain-base64 MESSAGE frame also shows fallback
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: bobNeverLoggedIn,
      version_no: 1,
      ctype: 1,
      body: legacyBase64Body,
      created_at: "2026-12-10T09:01:00Z",
    });

    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(2);
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages[1]).toMatchObject({
      id: MSG_2,
      text: UNDISPLAYABLE_MESSAGE_TEXT,
      decodeFailed: true,
    });

    // Question (c): recipient has never logged in (404 bundle_not_found) -> FAILED, 0 frames sent
    const sendRes = transport.sendMessage(CONV_1, "Hello Bob");
    expect(sendRes.ok).toBe(true);
    if (!sendRes.ok) return;

    await vi.waitFor(() => {
      const m = transport
        .getSnapshot()
        .timelines[CONV_1].messages.find((x) => x.clientMsgId === sendRes.clientMsgId);
      expect(m?.status).toBe("FAILED");
    });

    const failedBubble = transport
      .getSnapshot()
      .timelines[CONV_1].messages.find((x) => x.clientMsgId === sendRes.clientMsgId);
    expect(failedBubble?.errorCode).toBe("bundle_not_found");
    expect(failedBubble?.errorMessage).toMatch(/hasn't set up encryption keys/i);
    expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(0);

    // Once Bob logs in and publishes keys, Retry encrypts and sends
    await createPublishedPeer(bobNeverLoggedIn);
    const retryRes = transport.retryMessage(CONV_1, sendRes.clientMsgId);
    expect(retryRes).toEqual({ ok: true, clientMsgId: sendRes.clientMsgId });
    await vi.waitFor(() => {
      expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
    });
  });

  it("a & b: buffers frames arriving before sessionReady and restores own sent messages from MessageStore after reload without decrypting", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    const { session: aliceSess1, transport: t1 } = createSessionAndTransport({
      userId: aliceId,
      api,
      initialSessionReady: false,
      sendFrame: () => {},
    });
    await aliceSess1.publishKeys();

    // Bob sends a frame BEFORE Alice's transport is marked sessionReady
    const bobMsg = await encryptFromPeer(bob.sessions, bobId, aliceId, "Early pre-ready message", {
      id: MSG_1,
      createdAt: "2026-12-10T10:00:00.000000Z",
    });
    const decryptSpy = vi.spyOn(aliceSess1.sessions, "decrypt");

    t1.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(t1.getSnapshot().conversations).toHaveLength(1);
    });

    t1.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: bobMsg.historyItem.currentVersion,
      ctype: bobMsg.ctype,
      body: bobMsg.frameBody,
      created_at: bobMsg.historyItem.createdAt,
    });

    // Not decrypted while !sessionReady
    await Promise.resolve();
    expect(decryptSpy).not.toHaveBeenCalled();

    // Mark session ready -> drains buffered frame and decrypts
    t1.markSessionReady("ok");
    await vi.waitFor(() => {
      expect(t1.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });
    expect(t1.getSnapshot().timelines[CONV_1].messages[0].text).toBe("Early pre-ready message");

    // Alice sends own message and receives ACK
    const sent = t1.sendMessage(CONV_1, "Own persisted text");
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    await vi.waitFor(async () => {
      const rec = await aliceSess1.messageStore.getByClientMsgId(sent.clientMsgId);
      expect(rec).toBeDefined();
    });
    t1.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: sent.clientMsgId,
      message_id: MSG_2,
      status: "SENT",
      created_at: "2026-12-10T10:01:00.000000Z",
    });
    await vi.waitFor(() => {
      expect(
        t1.getSnapshot().timelines[CONV_1].messages.find((m) => m.id === MSG_2)?.status,
      ).toBe("SENT");
    });

    // Simulate reload: dispose t1 & close aliceSess1; server history now holds both messages
    t1.dispose();
    aliceSess1.close();

    api.fetchMessages.mockResolvedValue([
      {
        id: MSG_2,
        conversationId: CONV_1,
        senderId: aliceId,
        clientMsgId: sent.clientMsgId,
        status: "SENT",
        currentVersion: 1,
        createdAt: "2026-12-10T10:01:00.000000Z",
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: MSG_2,
            versionNo: 1,
            ctype: 1,
            ciphertext: btoa("opaque-ciphertext-alice-cannot-decrypt"),
            action: "CREATE",
            actorId: aliceId,
            createdAt: "2026-12-10T10:01:00.000000Z",
            erasedAt: null,
          },
        ],
      },
      bobMsg.historyItem,
    ]);

    const { session: aliceSess2, transport: t2 } = createSessionAndTransport({
      userId: aliceId,
      api,
      initialSessionReady: true,
    });
    const decryptSpyReload = vi.spyOn(aliceSess2.sessions, "decrypt");
    t2.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(t2.getSnapshot().conversations).toHaveLength(1);
    });
    t2.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(t2.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(2);
    });

    // Neither own message nor already-decrypted bob message called decrypt on reload
    expect(decryptSpyReload).not.toHaveBeenCalled();
    expect(t2.getSnapshot().timelines[CONV_1].messages.map((m) => m.text)).toEqual([
      "Early pre-ready message",
      "Own persisted text",
    ]);
  });

  it("f: handles ACK timeout, ERROR frame, socket disconnect, late ACK recovery, and Retry with fresh ratchet key and identical client_msg_id", async () => {
    const scheduledTimeouts = new Map<number, { fn: () => void; delayMs: number; cancelled: boolean }>();
    let nextTimerId = 1;
    const manualTimer: EncryptedTransportTimer = {
      setTimeout(fn: () => void, delayMs: number) {
        const id = nextTimerId++;
        scheduledTimeouts.set(id, { fn, delayMs, cancelled: false });
        return id;
      },
      clearTimeout(id: unknown) {
        const entry = scheduledTimeouts.get(id as number);
        if (entry) entry.cancelled = true;
      },
    };
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);

    const api = createApiMock(bobId);
    let shouldThrow = false;
    const sentFrames: ClientMessageFrame[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      timer: manualTimer,
      sendFrame: (frame) => {
        if (shouldThrow) {
          throw new Error("Socket write failed");
        }
        sentFrames.push(frame as ClientMessageFrame);
      },
    });
    await session.publishKeys();

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // 1. 10-second ACK timeout -> FAILED, then Retry reuses client_msg_id with DIFFERENT ciphertext
    const r1 = transport.sendMessage(CONV_1, "Timeout and retry");
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    await vi.waitFor(() => {
      expect(sentFrames).toHaveLength(1);
    });
    const firstCiphertext = sentFrames[0].body;

    const firstTimeout = Array.from(scheduledTimeouts.values()).find(
      (t) => !t.cancelled && t.delayMs === DEFAULT_ACK_TIMEOUT_MS,
    );
    expect(firstTimeout).toBeDefined();
    expect(
      transport.getSnapshot().timelines[CONV_1].messages.find((m) => m.clientMsgId === r1.clientMsgId)
        ?.status,
    ).toBe("SENDING");

    firstTimeout?.fn();
    await vi.waitFor(() => {
      expect(
        transport
          .getSnapshot()
          .timelines[CONV_1].messages.find((m) => m.clientMsgId === r1.clientMsgId)?.status,
      ).toBe("FAILED");
    });

    const retryRes = transport.retryMessage(CONV_1, r1.clientMsgId);
    expect(retryRes).toEqual({ ok: true, clientMsgId: r1.clientMsgId });
    await vi.waitFor(() => {
      expect(sentFrames).toHaveLength(2);
    });

    // Same client_msg_id (idempotent on server), brand new ciphertext (no message key reuse!)
    expect(sentFrames[1].client_msg_id).toBe(r1.clientMsgId);
    expect(sentFrames[1].body).not.toBe(firstCiphertext);

    // Late ACK recovers bubble in place
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: r1.clientMsgId,
      message_id: MSG_1,
      status: "QUEUED",
      created_at: "2026-12-10T11:00:01.000000Z",
    });
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().timelines[CONV_1].messages.find((m) => m.clientMsgId === r1.clientMsgId)
          ?.status,
      ).toBe("QUEUED");
    });

    // Confirmed message cannot be retried again
    expect(transport.retryMessage(CONV_1, r1.clientMsgId).ok).toBe(false);

    // 2. ERROR frame (rate_limited)
    const r2 = transport.sendMessage(CONV_1, "Rate limited msg");
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    await vi.waitFor(() => {
      expect(sentFrames).toHaveLength(3);
    });
    transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      client_msg_id: r2.clientMsgId,
    });
    await vi.waitFor(() => {
      const m = transport
        .getSnapshot()
        .timelines[CONV_1].messages.find((x) => x.clientMsgId === r2.clientMsgId);
      expect(m?.status).toBe("FAILED");
      expect(m?.errorMessage).toMatch(/wait a few seconds/i);
    });

    // 3. send() throws -> FAILED
    shouldThrow = true;
    const r3 = transport.sendMessage(CONV_1, "Throw send");
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().timelines[CONV_1].messages.find((m) => m.clientMsgId === r3.clientMsgId)
          ?.status,
      ).toBe("FAILED");
    });
    shouldThrow = false;

    // 4. Disconnect while SENDING -> fails pending while confirmed MSG_1 stays QUEUED
    const r4 = transport.sendMessage(CONV_1, "Disconnect midflight");
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;
    await vi.waitFor(() => {
      expect(sentFrames).toHaveLength(4);
    });
    transport.handleConnectionStatus("reconnecting");
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().timelines[CONV_1].messages.find((m) => m.clientMsgId === r4.clientMsgId)
          ?.status,
      ).toBe("FAILED");
    });
    expect(
      transport.getSnapshot().timelines[CONV_1].messages.find((m) => m.id === MSG_1)?.status,
    ).toBe("QUEUED");
  });

  it("NN4: serializes concurrent historySync, live frames, and reconnect without double-decrypting", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
    });
    await session.publishKeys();

    const m1 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Msg 1", {
      id: MSG_1,
      createdAt: "2026-12-10T10:00:01.000000Z",
    });
    const m2 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Msg 2", {
      id: MSG_2,
      createdAt: "2026-12-10T10:00:02.000000Z",
    });
    const m3 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Msg 3", {
      id: MSG_3,
      createdAt: "2026-12-10T10:00:03.000000Z",
    });

    api.fetchMessages.mockResolvedValue([m3.historyItem, m2.historyItem, m1.historyItem]);
    const decryptSpy = vi.spyOn(session.sessions, "decrypt");

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // Trigger conversation open (historySync) and overlapping live frames simultaneously
    transport.setActiveConversation(CONV_1);
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: m2.ctype,
      body: m2.frameBody,
      created_at: m2.historyItem.createdAt,
    });
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_3,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: m3.ctype,
      body: m3.frameBody,
      created_at: m3.historyItem.createdAt,
    });

    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(3);
    });

    expect(decryptSpy).toHaveBeenCalledTimes(3);
    expect(transport.getSnapshot().timelines[CONV_1].messages.map((m) => m.text)).toEqual([
      "Msg 1",
      "Msg 2",
      "Msg 3",
    ]);
  });

  it("NN5 & g: detects peer identity key change without auto-accepting and updates peerTrustStates", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob1 = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    const { session: aliceSess, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
    });
    await aliceSess.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // Establish initial trust with Bob 1
    const first = transport.sendMessage(CONV_1, "Hello Bob 1");
    expect(first.ok).toBe(true);
    await vi.waitFor(async () => {
      expect(await aliceSess.verificationStore.get(bobId)).toBeDefined();
      expect(transport.getSnapshot().peerTrustStates?.[bobId]).toBe("UNVERIFIED");
    });

    // Simulate Bob wiping his device and explicitly publishing a new identity key on server
    await bob1.signal.wipe();
    await wipePrekeyState(bobId);
    const bob2Signal = new IndexedDBSignalStore(bobId);
    const bobAuthFetch = keyServer.createAuthFetch(bobId);
    const { bundle: bob2Bundle } = await provisionKeys(bobId, bob2Signal);
    await bobAuthFetch("/keys/bundle", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bob2Bundle),
    });
    await maintainPrekeys({ userId: bobId, store: bob2Signal, authFetch: bobAuthFetch });
    const bob2 = {
      signal: bob2Signal,
      sessions: new SessionManager(bobId, bob2Signal, keyServer),
    };

    // Clear Alice's session (not trust!) to simulate outgoing session setup against new bundle
    await aliceSess.signalStore.removeAllSessions(bobId);
    const acceptSpy = vi.spyOn(aliceSess.sessions, "acceptNewIdentity");

    const second = transport.sendMessage(CONV_1, "Message after key change");
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    await vi.waitFor(() => {
      const m = transport
        .getSnapshot()
        .timelines[CONV_1].messages.find((x) => x.clientMsgId === second.clientMsgId);
      expect(m?.status).toBe("FAILED");
    });

    expect(acceptSpy).not.toHaveBeenCalled();
    expect(transport.getSnapshot().peerTrustStates?.[bobId]).toBe("KEY_CHANGED");
    const failedMsg = transport
      .getSnapshot()
      .timelines[CONV_1].messages.find((x) => x.clientMsgId === second.clientMsgId);
    expect(failedMsg?.errorCode).toBe("identity_changed");

    // Incoming prekey message from Bob 2 also keeps KEY_CHANGED in peerTrustStates
    const incomingNewBob = await encryptFromPeer(bob2.sessions, bobId, aliceId, "Bob new device", {
      id: MSG_2,
    });
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: incomingNewBob.ctype,
      body: incomingNewBob.frameBody,
      created_at: incomingNewBob.historyItem.createdAt,
    });
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().timelines[CONV_1].messages.some((m) => m.id === MSG_2),
      ).toBe(true);
    });
    expect(transport.getSnapshot().peerTrustStates?.[bobId]).toBe("KEY_CHANGED");
  });

  it("NN6: never logs message text, keys, or ciphertext in console logs or error messages", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const secretMarker = "TOP_SECRET_MESSAGE_MARKER_9911";
    const api = createApiMock(bobId);
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: () => {
        throw new Error(`Socket failed with secret ${secretMarker}`);
      },
    });
    await session.publishKeys();
    const idPair = await session.signalStore.getIdentityKeyPair();
    expect(idPair).toBeDefined();

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    const sent = transport.sendMessage(CONV_1, secretMarker);
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    await vi.waitFor(() => {
      const m = transport
        .getSnapshot()
        .timelines[CONV_1].messages.find((x) => x.clientMsgId === sent.clientMsgId);
      expect(m?.status).toBe("FAILED");
    });

    // Inject corrupted incoming ciphertext
    const badBody = btoa("CORRUPT_CIPHER_MARKER");
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: 1,
      body: badBody,
      created_at: "2026-12-10T10:00:00Z",
    });

    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(2);
    });

    const failedBubble = transport
      .getSnapshot()
      .timelines[CONV_1].messages.find((x) => x.clientMsgId === sent.clientMsgId);
    expect(failedBubble?.errorMessage).not.toContain(secretMarker);

    const allConsoleOutput = [
      ...logSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]
      .flat()
      .map(String)
      .join("\n");
    expect(allConsoleOutput).not.toContain(secretMarker);
    expect(allConsoleOutput).not.toContain(badBody);
    expect(allConsoleOutput).not.toContain("privKey");
  });

  it("e: two tabs share one IndexedDB ratchet via Web Locks and sync timelines without double-decrypting", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    // Deterministic cross-tab Web Locks stand-in + BroadcastChannel bus
    const queues = new Map<string, Promise<unknown>>();
    const lockNames: string[] = [];
    vi.stubGlobal("navigator", {
      locks: {
        request: <T>(name: string, cb: () => Promise<T>): Promise<T> => {
          lockNames.push(name);
          const previous = queues.get(name) ?? Promise.resolve();
          const run = previous.then(() => cb());
          queues.set(
            name,
            run.catch(() => {}),
          );
          return run;
        },
      },
    });

    const channels = new Set<BroadcastChannelLike>();
    const bcFactory = (): BroadcastChannelLike => {
      const ch: BroadcastChannelLike = {
        onmessage: null,
        postMessage(msg: unknown) {
          for (const peerCh of channels) {
            if (peerCh !== ch && peerCh.onmessage) {
              peerCh.onmessage({ data: msg } as MessageEvent);
            }
          }
        },
        close() {
          channels.delete(ch);
        },
      };
      channels.add(ch);
      return ch;
    };

    const tab1 = createSessionAndTransport({
      userId: aliceId,
      api,
      broadcastChannelFactory: bcFactory,
    });
    const tab2 = createSessionAndTransport({
      userId: aliceId,
      api,
      broadcastChannelFactory: bcFactory,
    });

    await tab1.session.publishKeys();
    tab1.transport.handleConnectionStatus("authenticated");
    tab2.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tab1.transport.getSnapshot().conversations).toHaveLength(1);
      expect(tab2.transport.getSnapshot().conversations).toHaveLength(1);
    });

    const decryptSpy1 = vi.spyOn(tab1.session.sessions, "decrypt");
    const decryptSpy2 = vi.spyOn(tab2.session.sessions, "decrypt");

    const msg = await encryptFromPeer(bob.sessions, bobId, aliceId, "Two tabs one ratchet", {
      id: MSG_1,
      createdAt: "2026-12-10T10:00:00.000000Z",
    });

    const frame = {
      v: 1 as const,
      type: "MESSAGE" as const,
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: msg.ctype,
      body: msg.frameBody,
      created_at: msg.historyItem.createdAt,
    };

    // Both tabs receive the same frame simultaneously
    tab1.transport.handleServerFrame(frame);
    tab2.transport.handleServerFrame(frame);

    await vi.waitFor(() => {
      expect(tab1.transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
      expect(tab2.transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    expect(decryptSpy1.mock.calls.length + decryptSpy2.mock.calls.length).toBe(1);
    expect(lockNames).toContain(`nullspace-peer-${aliceId}-${bobId}`);
    expect(tab1.transport.getSnapshot().timelines[CONV_1].messages[0].text).toBe(
      "Two tabs one ratchet",
    );
    expect(tab2.transport.getSnapshot().timelines[CONV_1].messages[0].text).toBe(
      "Two tabs one ratchet",
    );
  });

  it("NN2: paginates older messages, refetches inactive conversations on reconnect, tracks per-user unread, and clears drafts/unread on logout while keeping IndexedDB", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);

    const api = createApiMock(bobId);
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      pageSize: 2,
      maxSyncPages: 1,
    });
    await session.publishKeys();

    // Pre-encrypt 5 messages in chronological order after Alice's bundle is published
    const encryptedHistory: ServerHistoryMessage[] = [];
    for (let i = 1; i <= 5; i++) {
      const m = await encryptFromPeer(bob.sessions, bobId, aliceId, `Hist ${i}`, {
        id: `00000000-0000-4000-8000-00000000000${i}`,
        createdAt: `2026-12-10T10:00:0${i}.000000Z`,
      });
      encryptedHistory.push(m.historyItem);
    }

    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, bobId, "bob", "Bob", "2026-12-10T10:00:05.000000Z", 99),
      makeConversation(CONV_2, bobId, "bob2", "Bob 2", "2026-12-10T09:00:00.000000Z", 77),
    ]);
    api.fetchMessages.mockImplementation(async (cid, opts) => {
      if (cid !== CONV_1) return [];
      const limit = opts?.limit ?? 2;
      const desc = [...encryptedHistory].reverse();
      const start = opts?.before ? desc.findIndex((m) => m.id === opts.before) + 1 : 0;
      return desc.slice(start, start + limit);
    });

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });

    // Backend unread_count (99, 77) is ignored; unread starts at 0
    expect(transport.getSnapshot().conversations.every((c) => c.unreadCount === 0)).toBe(true);

    // Receive live message in unopened CONV_2 -> unreadCount becomes 1
    const liveConv2 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Unread conv2", {
      id: MSG_1,
      conversationId: CONV_2,
      createdAt: "2026-12-10T10:01:00.000000Z",
    });
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_1,
      conversation_id: CONV_2,
      sender_id: bobId,
      version_no: 1,
      ctype: liveConv2.ctype,
      body: liveConv2.frameBody,
      created_at: liveConv2.historyItem.createdAt,
    });
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().conversations.find((c) => c.id === CONV_2)?.unreadCount,
      ).toBe(1);
    });

    // Open CONV_1 -> loads initial page (Hist 4, Hist 5), hasMoreOlder = true
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(2);
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages.map((m) => m.text)).toEqual([
      "Hist 4",
      "Hist 5",
    ]);
    expect(transport.getSnapshot().timelines[CONV_1].hasMoreOlder).toBe(true);

    // Load older page (Hist 2, Hist 3) then oldest (Hist 1)
    await transport.loadOlderMessages(CONV_1);
    expect(transport.getSnapshot().timelines[CONV_1].messages.map((m) => m.text)).toEqual([
      "Hist 2",
      "Hist 3",
      "Hist 4",
      "Hist 5",
    ]);
    await transport.loadOlderMessages(CONV_1);
    expect(transport.getSnapshot().timelines[CONV_1].messages.map((m) => m.text)).toEqual([
      "Hist 1",
      "Hist 2",
      "Hist 3",
      "Hist 4",
      "Hist 5",
    ]);
    expect(transport.getSnapshot().timelines[CONV_1].hasMoreOlder).toBe(false);

    // Save draft and verify logout clears drafts/unread but keeps IndexedDB messages & keys
    transport.setDraft(CONV_1, "Unsent draft");
    expect(localStorage.getItem(getDraftStorageKey(aliceId))).toContain("Unsent draft");
    expect(localStorage.getItem(getUnreadStorageKey(aliceId))).not.toBeNull();

    clearUserSessionStorage(aliceId);
    transport.dispose();
    session.close();

    expect(localStorage.getItem(getDraftStorageKey(aliceId))).toBeNull();
    expect(localStorage.getItem(getUnreadStorageKey(aliceId))).toBeNull();

    // Reopen stores on same userId -> decrypted messages & identity keys persisted after logout
    const reopenedMessages = new MessageStore(aliceId);
    const reopenedSignals = new IndexedDBSignalStore(aliceId);
    expect(await reopenedMessages.countMessages(CONV_1)).toBe(5);
    expect(await reopenedSignals.getIdentityKeyPair()).toBeDefined();
    reopenedMessages.close();
    reopenedSignals.close();
  });

  it("uses createChatApi(authFetch) by default when no custom api is injected", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const customAuthFetch = vi.fn(async (path: string) => {
      if (path === "/conversations") {
        return new Response(
          JSON.stringify([
            {
              id: CONV_1,
              peer: {
                user_id: bobId,
                username: "bob",
                display_name: "Bob",
                created_at: "2026-12-01T00:00:00Z",
              },
              created_at: "2026-12-01T00:00:00Z",
              last_message_at: null,
              unread_count: 0,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const session = createMessagingSession({
      userId: aliceId,
      authFetch: customAuthFetch,
      getToken: () => "tok",
      sendFrame: () => {},
    });
    sessionsToClose.push(session);

    const transport = createEncryptedTransport({
      userId: aliceId,
      session,
      authFetch: customAuthFetch,
      initialSessionReady: true,
    });
    transportsToDispose.push(transport);

    await transport.refreshConversations();
    expect(customAuthFetch).toHaveBeenCalledWith("/conversations", {
      method: "GET",
      signal: undefined,
    });
    expect(transport.getSnapshot().conversations).toHaveLength(1);
  });

  it("loads trust states for all listed peers, marks verified best-effort, and executes one-shot continueWithNewKey recovery", async () => {
    const aliceId = newUserId();
    const alice2Id = newUserId();
    const bobId = newUserId();
    const carolId = newUserId();
    const daveId = newUserId();

    const bob1 = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, bobId, "bob", "Bob", "2026-12-10T10:00:00.000000Z"),
      makeConversation(CONV_2, carolId, "carol", "Carol", "2026-12-10T09:00:00.000000Z"),
      makeConversation("99999999-9999-4999-8999-999999999999", daveId, "dave", "Dave", "2026-12-10T08:00:00.000000Z"),
    ]);

    const { session: aliceSess, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      initialSessionReady: true,
    });

    // Seed Bob as VERIFIED and Carol as KEY_CHANGED; Dave has no trust record yet -> UNVERIFIED.
    const bobKey = (await bob1.signal.getIdentityKeyPair())!.pubKey;
    const carolKey1 = (await (await createPublishedPeer(carolId)).signal.getIdentityKeyPair())!.pubKey;
    const carolKey2 = (await (await createPublishedPeer(newUserId())).signal.getIdentityKeyPair())!.pubKey;
    await aliceSess.verificationStore.recordFirstUse(bobId, bobKey);
    await aliceSess.verificationStore.markVerified(bobId);
    await aliceSess.verificationStore.recordFirstUse(carolId, carolKey1);
    await aliceSess.verificationStore.observeIdentity(carolId, carolKey2);

    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();
    expect(transport.getSnapshot().peerTrustStates).toEqual({
      [bobId]: "VERIFIED",
      [carolId]: "KEY_CHANGED",
      [daveId]: "UNVERIFIED",
    });

    // Server verify failure must not undo local VERIFIED state.
    api.verifyConversation.mockRejectedValueOnce(new Error("Server offline"));
    await transport.markPeerVerified(carolId, CONV_2);
    expect(api.verifyConversation).toHaveBeenCalledWith(CONV_2);
    expect((await aliceSess.verificationStore.get(carolId))?.state).toBe("VERIFIED");
    expect(transport.getSnapshot().peerTrustStates?.[carolId]).toBe("VERIFIED");

    // Trigger KEY_CHANGED blocked send for Bob, then recover once with continueWithNewKey.
    const sentFrames: ClientMessageFrame[] = [];
    const { session: aliceSendSess, transport: sendTransport } = createSessionAndTransport({
      userId: alice2Id,
      api: createApiMock(bobId),
      initialSessionReady: true,
      sendFrame: (f) => {
        if (f.type === "MESSAGE") sentFrames.push(f);
      },
    });
    await aliceSendSess.publishKeys();
    sendTransport.handleConnectionStatus("authenticated");
    await sendTransport.refreshConversations();

    const firstSend = sendTransport.sendMessage(CONV_1, "First");
    expect(firstSend.ok).toBe(true);
    if (!firstSend.ok) throw new Error("unreachable");
    await vi.waitFor(() => expect(sentFrames).toHaveLength(1));

    async function publishFreshPeer(peerId: string): Promise<{
      signal: IndexedDBSignalStore;
      sessions: SessionManager;
    }> {
      const signal = new IndexedDBSignalStore(peerId);
      const auth = keyServer.createAuthFetch(peerId);
      const { bundle } = await provisionKeys(peerId, signal);
      await auth("/keys/bundle", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bundle),
      });
      await maintainPrekeys({ userId: peerId, store: signal, authFetch: auth });
      return { signal, sessions: new SessionManager(peerId, signal, keyServer) };
    }

    await bob1.signal.wipe();
    await wipePrekeyState(bobId);
    const bob2 = await publishFreshPeer(bobId);
    await aliceSendSess.signalStore.removeAllSessions(bobId);

    const acceptSpy = vi.spyOn(aliceSendSess.sessions, "acceptNewIdentity");
    const blockedSend = sendTransport.sendMessage(CONV_1, "Blocked");
    expect(blockedSend.ok).toBe(true);
    if (!blockedSend.ok) throw new Error("unreachable");

    await vi.waitFor(() => {
      const m = sendTransport
        .getSnapshot()
        .timelines[CONV_1]?.messages.find((x) => x.clientMsgId === blockedSend.clientMsgId);
      expect(m?.status).toBe("FAILED");
      expect(m?.errorCode).toBe("identity_changed");
    });
    expect(acceptSpy).not.toHaveBeenCalled();
    expect(sentFrames).toHaveLength(1);

    // Clicking Continue with new key accepts once, retries once, and leaves state KEY_CHANGED.
    const continueRes = await sendTransport.continueWithNewKey(CONV_1, blockedSend.clientMsgId);
    expect(continueRes.ok).toBe(true);
    expect(acceptSpy).toHaveBeenCalledTimes(1);
    expect(acceptSpy).toHaveBeenCalledWith(bobId);
    expect(sentFrames).toHaveLength(2);
    expect(sendTransport.getSnapshot().peerTrustStates?.[bobId]).toBe("KEY_CHANGED");

    // Incoming message from Bob's new key still decrypts and keeps KEY_CHANGED.
    const incoming = await encryptFromPeer(bob2.sessions, bobId, alice2Id, "Hello after reset", {
      id: MSG_2,
    });
    sendTransport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: incoming.ctype,
      body: incoming.frameBody,
      created_at: "2026-12-10T10:05:00.000000Z",
    });
    await vi.waitFor(() => {
      expect(
        sendTransport
          .getSnapshot()
          .timelines[CONV_1]?.messages.some((m) => m.text === "Hello after reset"),
      ).toBe(true);
    });
    expect(sendTransport.getSnapshot().peerTrustStates?.[bobId]).toBe("KEY_CHANGED");

    // Second failure during continueWithNewKey retry shows error and does not loop.
    const retryErrSpy = vi
      .spyOn(aliceSendSess.messenger, "retrySend")
      .mockRejectedValueOnce(new Error("Network down"));
    await bob2.signal.wipe();
    await wipePrekeyState(bobId);
    await publishFreshPeer(bobId);
    await aliceSendSess.signalStore.removeAllSessions(bobId);

    const blocked2 = sendTransport.sendMessage(CONV_1, "Blocked 2");
    expect(blocked2.ok).toBe(true);
    if (!blocked2.ok) throw new Error("unreachable");
    await vi.waitFor(() => {
      const m = sendTransport
        .getSnapshot()
        .timelines[CONV_1]?.messages.find((x) => x.clientMsgId === blocked2.clientMsgId);
      expect(m?.errorCode).toBe("identity_changed");
    });

    const failRes = await sendTransport.continueWithNewKey(CONV_1, blocked2.clientMsgId);
    expect(failRes.ok).toBe(false);
    expect(acceptSpy).toHaveBeenCalledTimes(2);
    expect(retryErrSpy).toHaveBeenCalledTimes(1);
    const failedAgain = sendTransport
      .getSnapshot()
      .timelines[CONV_1]?.messages.find((x) => x.clientMsgId === blocked2.clientMsgId);
    expect(failedAgain?.status).toBe("FAILED");
    expect(failedAgain?.errorCode).not.toBe("identity_changed");

    // Calling continueWithNewKey again is rejected (no retry loop).
    const loopRes = await sendTransport.continueWithNewKey(CONV_1, blocked2.clientMsgId);
    expect(loopRes.ok).toBe(false);
    expect(acceptSpy).toHaveBeenCalledTimes(2);
  });

  it("P2.7: sends DELIVERED after live store, after decrypt failure with saved ciphertext, never on storage failure, and never again on later retryDecrypt", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);
    const sentFrames: ClientFrame[] = [];

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // 1. Live decrypted incoming message -> sends DELIVERED
    const liveOk = await encryptFromPeer(bob.sessions, bobId, aliceId, "Hello receipt", {
      id: MSG_1,
      createdAt: "2026-12-10T10:00:01.000000Z",
    });
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: liveOk.ctype,
      body: liveOk.frameBody,
      created_at: liveOk.historyItem.createdAt,
    });
    await vi.waitFor(() => {
      expect(
        sentFrames.some((f) => f.type === "DELIVERED" && f.message_id === MSG_1),
      ).toBe(true);
    });

    // 2. Saved ciphertext with decrypt failure -> sends DELIVERED; later retryDecrypt does NOT resend
    const badBody = btoa("not-a-valid-ciphertext");
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: 1,
      body: badBody,
      created_at: "2026-12-10T10:00:02.000000Z",
    });
    await vi.waitFor(() => {
      expect(
        sentFrames.filter((f) => f.type === "DELIVERED" && f.message_id === MSG_2),
      ).toHaveLength(1);
    });

    // Replace failed envelope with real ciphertext and retryDecrypt -> emits "message" but NO second receipt
    const validLater = await encryptFromPeer(bob.sessions, bobId, aliceId, "Recovered text", {
      id: MSG_2,
      createdAt: "2026-12-10T10:00:02.000000Z",
    });
    await session.messageStore.saveFailedEnvelope({
      messageId: MSG_2,
      conversationId: CONV_1,
      senderId: bobId,
      ctype: validLater.ctype,
      body: validLater.frameBody,
      receivedAt: "2026-12-10T10:00:02.000000Z",
      attempts: 1,
      lastErrorCode: "unknown",
    });
    const retryRes = await session.messenger.retryDecrypt(MSG_2);
    expect(retryRes).toEqual({ status: "ok" });
    await Promise.resolve();
    expect(
      sentFrames.filter((f) => f.type === "DELIVERED" && f.message_id === MSG_2),
    ).toHaveLength(1);

    // 3. Storage failure -> MUST NOT send DELIVERED
    const saveFailSpy = vi
      .spyOn(session.messageStore, "saveFailedEnvelope")
      .mockRejectedValueOnce(new DOMException("Quota exceeded", "QuotaExceededError"));
    const putSpy = vi
      .spyOn(session.messageStore, "putMessage")
      .mockRejectedValueOnce(new DOMException("Quota exceeded", "QuotaExceededError"));

    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_3,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: 1,
      body: btoa("will-fail-storage"),
      created_at: "2026-12-10T10:00:03.000000Z",
    });
    await vi.waitFor(() => {
      expect(saveFailSpy).toHaveBeenCalled();
    });
    expect(putSpy).not.toHaveBeenCalled();
    // Negative assertion: wait briefly to confirm no DELIVERED frame is emitted after storage failure.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      sentFrames.some((f) => f.type === "DELIVERED" && f.message_id === MSG_3),
    ).toBe(false);
  });

  it("P2.7: history sync & reconnect send receipts only for undelivered peer messages, never own or already-delivered, and retry failed sends", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    let failDeliveredOnce = true;
    const sentFrames: ClientFrame[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED" && failDeliveredOnce) {
          failDeliveredOnce = false;
          throw new Error("Transient send error");
        }
        sentFrames.push(frame);
      },
    });
    await session.publishKeys();

    const peerUndelivered = await encryptFromPeer(bob.sessions, bobId, aliceId, "Need receipt", {
      id: MSG_1,
      deliveredAt: null,
      status: "SENT",
      createdAt: "2026-12-10T10:00:01.000000Z",
    });
    const peerAlreadyDelivered = await encryptFromPeer(
      bob.sessions,
      bobId,
      aliceId,
      "Already delivered",
      {
        id: MSG_2,
        deliveredAt: "2026-12-10T10:00:05.000000Z",
        status: "DELIVERED",
        createdAt: "2026-12-10T10:00:02.000000Z",
      },
    );
    const ownHistoryMsg: ServerHistoryMessage = {
      id: MSG_3,
      conversationId: CONV_1,
      senderId: aliceId,
      clientMsgId: crypto.randomUUID(),
      status: "SENT",
      currentVersion: 1,
      createdAt: "2026-12-10T10:00:03.000000Z",
      deliveredAt: null,
      readAt: null,
      versions: [
        {
          id: crypto.randomUUID(),
          messageId: MSG_3,
          versionNo: 1,
          ctype: 1,
          ciphertext: btoa("own-opaque-ciphertext"),
          action: "CREATE",
          actorId: aliceId,
          createdAt: "2026-12-10T10:00:03.000000Z",
          erasedAt: null,
        },
      ],
    };

    api.fetchMessages.mockResolvedValue([
      ownHistoryMsg,
      peerAlreadyDelivered.historyItem,
      peerUndelivered.historyItem,
    ]);

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // Open chat -> initial history sync attempts MSG_1 (fails), skips MSG_2 (deliveredAt set) and MSG_3 (own)
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(3);
    });
    // Negative assertion: wait briefly to confirm no DELIVERED frame is sent for ineligible history rows.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentFrames.filter((f) => f.type === "DELIVERED")).toHaveLength(0);

    // Disconnect and reconnect -> tracking cleared, failed MSG_1 is still deliveredAt: null, so receipt sends now!
    transport.handleConnectionStatus("reconnecting");
    transport.handleConnectionStatus("authenticated");

    await vi.waitFor(() => {
      const deliveredIds = sentFrames
        .filter((f): f is Extract<ClientFrame, { type: "DELIVERED" }> => f.type === "DELIVERED")
        .map((f) => f.message_id);
      expect(deliveredIds).toEqual([MSG_1]);
    });

    // Ensure own MSG_3 and already-delivered MSG_2 never triggered receipts
    expect(sentFrames.some((f) => f.type === "DELIVERED" && f.message_id === MSG_2)).toBe(false);
    expect(sentFrames.some((f) => f.type === "DELIVERED" && f.message_id === MSG_3)).toBe(false);
  });

  it("P2.7: bursts up to 5 receipts immediately, paces remaining at 500ms, and prioritizes open chat", async () => {
    const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const manualTimer: EncryptedTransportTimer = {
      setTimeout(fn, ms) {
        const entry = { fn, ms, cancelled: false };
        scheduled.push(entry);
        return entry;
      },
      clearTimeout(id) {
        (id as { cancelled: boolean }).cancelled = true;
      },
    };
    const runNextTimer = () => {
      const idx = scheduled.findIndex((t) => !t.cancelled);
      if (idx === -1) return false;
      const [entry] = scheduled.splice(idx, 1);
      entry.fn();
      return true;
    };

    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, bobId, "bob", "Bob", "2026-12-10T10:00:00.000000Z"),
      makeConversation(CONV_2, bobId, "bob2", "Bob 2", "2026-12-10T09:00:00.000000Z"),
    ]);

    const bgIds = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-00000000010${i}`);
    const openId = `00000000-0000-4000-8000-000000000201`;

    const deliveredOrder: string[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      timer: manualTimer,
      receiptBurstLimit: RECEIPT_BURST_LIMIT,
      receiptPaceMs: RECEIPT_PACE_MS,
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED") {
          deliveredOrder.push(frame.message_id);
        }
      },
    });
    await session.publishKeys();

    const bgItems: ServerHistoryMessage[] = [];
    for (let i = 0; i < bgIds.length; i++) {
      const m = await encryptFromPeer(bob.sessions, bobId, aliceId, `BG ${i}`, {
        id: bgIds[i],
        conversationId: CONV_2,
        deliveredAt: null,
        status: "SENT",
        createdAt: `2026-12-10T09:00:0${i}.000000Z`,
      });
      bgItems.push(m.historyItem);
    }
    const openMsg = await encryptFromPeer(bob.sessions, bobId, aliceId, "Open msg", {
      id: openId,
      conversationId: CONV_1,
      deliveredAt: null,
      status: "SENT",
      createdAt: "2026-12-10T10:00:00.000000Z",
    });

    api.fetchMessages.mockImplementation(async (cid) => {
      if (cid === CONV_2) return bgItems;
      return [];
    });
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });

    // Open CONV_2 to burst 5 immediately and leave 2 queued (paced at 500ms)
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(deliveredOrder).toHaveLength(5);
    });
    expect(scheduled.some((t) => !t.cancelled && t.ms === RECEIPT_PACE_MS)).toBe(true);

    // Switch active conversation to CONV_1 and receive a live message -> jumps ahead of queued BG items
    transport.setActiveConversation(CONV_1);
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: openId,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: openMsg.ctype,
      body: openMsg.frameBody,
      created_at: openMsg.historyItem.createdAt,
    });
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages.some((m) => m.id === openId)).toBe(
        true,
      );
    });
    // Still capped at 5 before the 500ms timer ticks
    expect(deliveredOrder).toHaveLength(5);

    // First 500ms tick sends the OPEN chat receipt first!
    expect(runNextTimer()).toBe(true);
    await vi.waitFor(() => {
      expect(deliveredOrder).toHaveLength(6);
    });
    expect(deliveredOrder[5]).toBe(openId);

    // Next two 500ms ticks drain the remaining 2 background receipts
    expect(runNextTimer()).toBe(true);
    await vi.waitFor(() => {
      expect(deliveredOrder).toHaveLength(7);
    });
    expect(runNextTimer()).toBe(true);
    await vi.waitFor(() => {
      expect(deliveredOrder).toHaveLength(8);
    });
  });

  it("P2.7: handles DELIVERED before ACK, preserves deliveredAt, and never downgrades on late ACK or history", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId);
    const sentMessages: ClientMessageFrame[] = [];

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        if (frame.type === "MESSAGE") sentMessages.push(frame);
      },
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    const sent = transport.sendMessage(CONV_1, "Race condition test");
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    await vi.waitFor(() => {
      expect(sentMessages).toHaveLength(1);
    });

    // DELIVERED arrives BEFORE ACK
    const deliveredAt = "2026-12-10T10:10:05.000000Z";
    transport.handleServerFrame({
      v: 1,
      type: "DELIVERED",
      message_id: MSG_1,
      delivered_at: deliveredAt,
    });
    // Let the queued frameChain microtask buffer pendingDelivered before sending ACK.
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Now ACK arrives with status SENT -> buffered DELIVERED is applied BEFORE timeline update!
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: sent.clientMsgId,
      message_id: MSG_1,
      status: "SENT",
      created_at: "2026-12-10T10:10:00.000000Z",
    });

    await vi.waitFor(() => {
      const m = transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.id === MSG_1);
      expect(m?.status).toBe("DELIVERED");
      expect(m?.deliveredAt).toBe(deliveredAt);
    });

    // Late ACK with QUEUED must NOT downgrade DELIVERED
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: sent.clientMsgId,
      message_id: MSG_1,
      status: "QUEUED",
      created_at: "2026-12-10T10:10:00.000000Z",
    });
    // Negative assertion: wait briefly to confirm a late QUEUED ACK never downgrades DELIVERED.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(
      transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.id === MSG_1)?.status,
    ).toBe("DELIVERED");

    // Stale history returning status SENT must NOT downgrade DELIVERED
    api.fetchMessages.mockResolvedValue([
      {
        id: MSG_1,
        conversationId: CONV_1,
        senderId: aliceId,
        clientMsgId: sent.clientMsgId,
        status: "SENT",
        currentVersion: 1,
        createdAt: "2026-12-10T10:10:00.000000Z",
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: MSG_1,
            versionNo: 1,
            ctype: 1,
            ciphertext: sentMessages[0].body,
            action: "CREATE",
            actorId: aliceId,
            createdAt: "2026-12-10T10:10:00.000000Z",
            erasedAt: null,
          },
        ],
      },
    ]);
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(api.fetchMessages).toHaveBeenCalled();
    });
    // Negative assertion: wait briefly to confirm history sync does not downgrade DELIVERED.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterHistory = transport
      .getSnapshot()
      .timelines[CONV_1]?.messages.find((x) => x.id === MSG_1);
    expect(afterHistory?.status).toBe("DELIVERED");
    expect(afterHistory?.deliveredAt).toBe(deliveredAt);
  });

  it("P2.7: retries rate_limited DELIVERED receipts with bounded backoff, suppresses delivered_sent, and ignores other ERROR frames", async () => {
    const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const manualTimer: EncryptedTransportTimer = {
      setTimeout(fn, ms) {
        const entry = { fn, ms, cancelled: false };
        scheduled.push(entry);
        return entry;
      },
      clearTimeout(id) {
        (id as { cancelled: boolean }).cancelled = true;
      },
    };
    const runTimerWithDelay = (ms: number) => {
      const idx = scheduled.findIndex((t) => !t.cancelled && t.ms === ms);
      if (idx === -1) return false;
      const [entry] = scheduled.splice(idx, 1);
      entry.fn();
      return true;
    };

    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    const broadcasted: unknown[] = [];
    const bcFactory = (): BroadcastChannelLike => ({
      onmessage: null,
      postMessage(msg: unknown) {
        broadcasted.push(msg);
      },
      close() {},
    });

    const deliveredAttempts: string[] = [];
    const holder: { transport?: ReturnType<typeof createEncryptedTransport> } = {};
    let rateLimitRemaining = 2;

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      timer: manualTimer,
      broadcastChannelFactory: bcFactory,
      receiptMaxRetries: RECEIPT_MAX_RETRIES,
      receiptRetryBaseMs: RECEIPT_RETRY_BASE_MS,
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED") {
          deliveredAttempts.push(frame.message_id);
          if (frame.message_id === MSG_1 && rateLimitRemaining > 0) {
            rateLimitRemaining -= 1;
            holder.transport?.handleServerFrame({
              v: 1,
              type: "ERROR",
              code: "rate_limited",
              message_id: frame.message_id,
            });
          }
        }
      },
    });
    holder.transport = transport;
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    const msg1 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Rate limited twice", {
      id: MSG_1,
      createdAt: "2026-12-10T10:20:01.000000Z",
    });
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: msg1.ctype,
      body: msg1.frameBody,
      created_at: msg1.historyItem.createdAt,
    });

    await vi.waitFor(() => {
      expect(deliveredAttempts.filter((id) => id === MSG_1)).toHaveLength(1);
    });
    await vi.waitFor(() => {
      expect(scheduled.some((t) => !t.cancelled && t.ms === RECEIPT_RETRY_BASE_MS)).toBe(true);
    });
    // Rejected receipt must NOT broadcast delivered_sent and must schedule 1x base backoff (1000ms)
    expect(
      broadcasted.some(
        (m) =>
          (m as { type?: string; messageId?: string }).type === "delivered_sent" &&
          (m as { messageId?: string }).messageId === MSG_1,
      ),
    ).toBe(false);

    // First retry (1000ms) also rate_limited -> schedules 2x base backoff (2000ms)
    expect(runTimerWithDelay(RECEIPT_RETRY_BASE_MS)).toBe(true);
    await vi.waitFor(() => {
      expect(deliveredAttempts.filter((id) => id === MSG_1)).toHaveLength(2);
    });
    await vi.waitFor(() => {
      expect(scheduled.some((t) => !t.cancelled && t.ms === RECEIPT_RETRY_BASE_MS * 2)).toBe(true);
    });
    expect(
      broadcasted.some(
        (m) =>
          (m as { type?: string; messageId?: string }).type === "delivered_sent" &&
          (m as { messageId?: string }).messageId === MSG_1,
      ),
    ).toBe(false);

    // Second retry (2000ms) succeeds and broadcasts delivered_sent
    expect(runTimerWithDelay(RECEIPT_RETRY_BASE_MS * 2)).toBe(true);
    await vi.waitFor(() => {
      expect(deliveredAttempts.filter((id) => id === MSG_1)).toHaveLength(3);
    });
    await vi.waitFor(() => {
      expect(
        broadcasted.some(
          (m) =>
            (m as { type?: string; messageId?: string }).type === "delivered_sent" &&
            (m as { messageId?: string }).messageId === MSG_1,
        ),
      ).toBe(true);
    });

    // Bounded retry: exhausting receiptMaxRetries stops scheduling automatic retries
    const alwaysRateLimitedId = MSG_2;
    const alwaysLimited = createSessionAndTransport({
      userId: newUserId(),
      api: createApiMock(bobId),
      timer: manualTimer,
      receiptMaxRetries: 2,
      receiptRetryBaseMs: 500,
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED") {
          deliveredAttempts.push(frame.message_id);
          limitedHolder.transport?.handleServerFrame({
            v: 1,
            type: "ERROR",
            code: "rate_limited",
            message_id: frame.message_id,
          });
        }
      },
    });
    const limitedHolder: { transport?: ReturnType<typeof createEncryptedTransport> } = {
      transport: alwaysLimited.transport,
    };
    const alice2Id = alwaysLimited.session.userId;
    await alwaysLimited.session.publishKeys();
    const msg2ForAlice2 = await encryptFromPeer(
      bob.sessions,
      bobId,
      alice2Id,
      "Always rate limited 2",
      {
        id: alwaysRateLimitedId,
        createdAt: "2026-12-10T10:20:02.000000Z",
      },
    );
    alwaysLimited.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(alwaysLimited.transport.getSnapshot().conversations).toHaveLength(1);
    });
    scheduled.length = 0;
    alwaysLimited.transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: alwaysRateLimitedId,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: msg2ForAlice2.ctype,
      body: msg2ForAlice2.frameBody,
      created_at: msg2ForAlice2.historyItem.createdAt,
    });
    await vi.waitFor(() => {
      expect(deliveredAttempts.filter((id) => id === alwaysRateLimitedId)).toHaveLength(1);
    });
    await vi.waitFor(() => {
      expect(scheduled.some((t) => !t.cancelled && t.ms === 500)).toBe(true);
    });
    expect(runTimerWithDelay(500)).toBe(true);
    await vi.waitFor(() => {
      expect(deliveredAttempts.filter((id) => id === alwaysRateLimitedId)).toHaveLength(2);
    });
    await vi.waitFor(() => {
      expect(scheduled.some((t) => !t.cancelled && t.ms === 1000)).toBe(true);
    });
    expect(runTimerWithDelay(1000)).toBe(true);
    await vi.waitFor(() => {
      expect(deliveredAttempts.filter((id) => id === alwaysRateLimitedId)).toHaveLength(3);
    });
    // Negative assertion: wait briefly to confirm no 3rd retry timer (2000ms) is scheduled.
    await new Promise((resolve) => setTimeout(resolve, 15));
    // No 3rd retry timer should exist (1 initial + 2 retries max)
    expect(scheduled.some((t) => !t.cancelled && t.ms === 2000)).toBe(false);

    // Ordinary non-receipt ERROR frames must NOT trigger receipt retry
    const actionRejectedSpy = vi.fn();
    session.messenger.on("actionRejected", actionRejectedSpy);
    scheduled.length = 0;
    // 1. rate_limited for an unknown/non-receipt message_id (e.g. EDIT)
    transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      message_id: MSG_3,
    });
    // 2. non-rate_limited ERROR for a message that previously sent a receipt
    transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "forbidden",
      message_id: MSG_1,
    });
    // 3. rate_limited with client_msg_id (ordinary MESSAGE send error)
    transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      client_msg_id: crypto.randomUUID(),
      message_id: MSG_1,
    });
    await vi.waitFor(() => {
      expect(actionRejectedSpy).toHaveBeenCalledTimes(3);
    });
    expect(scheduled.some((t) => !t.cancelled)).toBe(false);
    expect(deliveredAttempts.filter((id) => id === MSG_1)).toHaveLength(3);
  });

  it("P2.7: loadOlderMessages queues receipts only after persistence, skips invalid targets, preserves deliveredAt, and reconciles pendingDelivered", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);
    const sentFrames: ClientFrame[] = [];
    let trackingOlderOrder = false;
    let deliveredDuringReconcile = 0;

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      pageSize: 2,
      maxSyncPages: 1,
      sendFrame: (frame) => {
        if (trackingOlderOrder && frame.type === "DELIVERED") {
          deliveredDuringReconcile += 1;
        }
        sentFrames.push(frame);
      },
    });
    await session.publishKeys();

    const newestMsg = await encryptFromPeer(bob.sessions, bobId, aliceId, "Newest", {
      id: "00000000-0000-4000-8000-000000000010",
      deliveredAt: "2026-12-10T10:05:05.000000Z",
      status: "DELIVERED",
      createdAt: "2026-12-10T10:05:00.000000Z",
    });
    const newest2Msg = await encryptFromPeer(bob.sessions, bobId, aliceId, "Newest 2", {
      id: "00000000-0000-4000-8000-000000000011",
      deliveredAt: "2026-12-10T10:06:05.000000Z",
      status: "DELIVERED",
      createdAt: "2026-12-10T10:06:00.000000Z",
    });

    const olderNeedReceiptId = "00000000-0000-4000-8000-000000000001";
    const olderAlreadyDeliveredId = "00000000-0000-4000-8000-000000000002";
    const olderReadId = "00000000-0000-4000-8000-000000000003";
    const olderDeletedId = "00000000-0000-4000-8000-000000000004";
    const olderOwnWithDeliveredAtId = "00000000-0000-4000-8000-000000000005";
    const olderOwnPendingDeliveredId = "00000000-0000-4000-8000-000000000006";

    const olderNeedReceipt = await encryptFromPeer(bob.sessions, bobId, aliceId, "Need receipt", {
      id: olderNeedReceiptId,
      deliveredAt: null,
      status: "SENT",
      createdAt: "2026-12-10T10:01:00.000000Z",
    });
    const olderAlreadyDelivered = await encryptFromPeer(
      bob.sessions,
      bobId,
      aliceId,
      "Already delivered",
      {
        id: olderAlreadyDeliveredId,
        deliveredAt: "2026-12-10T10:02:05.000000Z",
        status: "DELIVERED",
        createdAt: "2026-12-10T10:02:00.000000Z",
      },
    );
    const olderRead = await encryptFromPeer(bob.sessions, bobId, aliceId, "Already read", {
      id: olderReadId,
      deliveredAt: null,
      readAt: "2026-12-10T10:03:05.000000Z",
      status: "SENT",
      createdAt: "2026-12-10T10:03:00.000000Z",
    });
    const olderDeleted: ServerHistoryMessage = {
      id: olderDeletedId,
      conversationId: CONV_1,
      senderId: bobId,
      clientMsgId: null,
      status: "SENT",
      currentVersion: 2,
      createdAt: "2026-12-10T10:03:30.000000Z",
      deliveredAt: null,
      readAt: null,
      versions: [
        {
          id: crypto.randomUUID(),
          messageId: olderDeletedId,
          versionNo: 1,
          ctype: 1,
          ciphertext: "",
          action: "CREATE",
          actorId: bobId,
          createdAt: "2026-12-10T10:03:30.000000Z",
          erasedAt: "2026-12-10T10:03:35.000000Z",
        },
        {
          id: crypto.randomUUID(),
          messageId: olderDeletedId,
          versionNo: 2,
          ctype: 1,
          ciphertext: "",
          action: "DELETE",
          actorId: bobId,
          createdAt: "2026-12-10T10:03:35.000000Z",
          erasedAt: null,
        },
      ],
    };
    const ownDeliveredAt = "2026-12-10T10:04:05.000000Z";
    const olderOwnWithDeliveredAt: ServerHistoryMessage = {
      id: olderOwnWithDeliveredAtId,
      conversationId: CONV_1,
      senderId: aliceId,
      clientMsgId: crypto.randomUUID(),
      status: "DELIVERED",
      currentVersion: 1,
      createdAt: "2026-12-10T10:04:00.000000Z",
      deliveredAt: ownDeliveredAt,
      readAt: null,
      versions: [
        {
          id: crypto.randomUUID(),
          messageId: olderOwnWithDeliveredAtId,
          versionNo: 1,
          ctype: 1,
          ciphertext: btoa("own-old-1"),
          action: "CREATE",
          actorId: aliceId,
          createdAt: "2026-12-10T10:04:00.000000Z",
          erasedAt: null,
        },
      ],
    };
    const pendingDeliveredAt = "2026-12-10T10:04:35.000000Z";
    const olderOwnPendingDelivered: ServerHistoryMessage = {
      id: olderOwnPendingDeliveredId,
      conversationId: CONV_1,
      senderId: aliceId,
      clientMsgId: crypto.randomUUID(),
      status: "SENT",
      currentVersion: 1,
      createdAt: "2026-12-10T10:04:30.000000Z",
      deliveredAt: null,
      readAt: null,
      versions: [
        {
          id: crypto.randomUUID(),
          messageId: olderOwnPendingDeliveredId,
          versionNo: 1,
          ctype: 1,
          ciphertext: btoa("own-old-2"),
          action: "CREATE",
          actorId: aliceId,
          createdAt: "2026-12-10T10:04:30.000000Z",
          erasedAt: null,
        },
      ],
    };

    const olderPage = [
      olderNeedReceipt.historyItem,
      olderAlreadyDelivered.historyItem,
      olderRead.historyItem,
      olderDeleted,
      olderOwnWithDeliveredAt,
      olderOwnPendingDelivered,
    ];

    let reconcileOrder: string[] = [];
    const origReconcile = session.messenger.reconcileHistory.bind(session.messenger);
    vi.spyOn(session.messenger, "reconcileHistory").mockImplementation(async (peerId, msgs) => {
      reconcileOrder.push("reconcile_start");
      const res = await origReconcile(peerId, msgs);
      reconcileOrder.push("reconcile_done");
      trackingOlderOrder = false;
      return res;
    });

    api.fetchMessages.mockImplementation(async (_cid, opts) => {
      if (!opts?.before) {
        return [newestMsg.historyItem, newest2Msg.historyItem];
      }
      return olderPage;
    });

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // Buffer a DELIVERED frame for olderOwnPendingDeliveredId BEFORE loadOlderMessages fetches it
    transport.handleServerFrame({
      v: 1,
      type: "DELIVERED",
      message_id: olderOwnPendingDeliveredId,
      delivered_at: pendingDeliveredAt,
    });

    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(2);
    });
    expect(sentFrames.filter((f) => f.type === "DELIVERED")).toHaveLength(0);

    // Track that DELIVERED is never sent before reconcile_done
    reconcileOrder = [];
    trackingOlderOrder = true;
    deliveredDuringReconcile = 0;

    await transport.loadOlderMessages(CONV_1);
    expect(reconcileOrder).toEqual(["reconcile_start", "reconcile_done"]);
    expect(deliveredDuringReconcile).toBe(0);

    await vi.waitFor(() => {
      const deliveredIds = sentFrames
        .filter((f): f is Extract<ClientFrame, { type: "DELIVERED" }> => f.type === "DELIVERED")
        .map((f) => f.message_id);
      expect(deliveredIds).toEqual([olderNeedReceiptId]);
    });

    // Verify skipped messages never triggered receipts
    const deliveredIds = sentFrames
      .filter((f): f is Extract<ClientFrame, { type: "DELIVERED" }> => f.type === "DELIVERED")
      .map((f) => f.message_id);
    expect(deliveredIds).not.toContain(olderAlreadyDeliveredId);
    expect(deliveredIds).not.toContain(olderReadId);
    expect(deliveredIds).not.toContain(olderDeletedId);
    expect(deliveredIds).not.toContain(olderOwnWithDeliveredAtId);
    expect(deliveredIds).not.toContain(olderOwnPendingDeliveredId);

    // Verify deliveredAt metadata preserved and pendingDelivered reconciled
    const ownMeta = await session.messageStore.getMessage(olderOwnWithDeliveredAtId);
    expect(ownMeta?.deliveredAt).toBe(ownDeliveredAt);
    expect(ownMeta?.status).toBe("DELIVERED");

    const pendingMeta = await session.messageStore.getMessage(olderOwnPendingDeliveredId);
    expect(pendingMeta?.deliveredAt).toBe(pendingDeliveredAt);
    expect(pendingMeta?.status).toBe("DELIVERED");

    // Storage failure during older-history persistence MUST NOT send a receipt
    const storageFailId = "00000000-0000-4000-8000-000000000099";
    const aliceFailId = newUserId();
    const failApi = createApiMock(bobId);
    const failSent: ClientFrame[] = [];
    const failPair = createSessionAndTransport({
      userId: aliceFailId,
      api: failApi,
      pageSize: 1,
      maxSyncPages: 1,
      sendFrame: (frame) => {
        failSent.push(frame);
      },
    });
    await failPair.session.publishKeys();
    const failNewest = await encryptFromPeer(bob.sessions, bobId, aliceFailId, "Top", {
      id: "00000000-0000-4000-8000-000000000098",
      deliveredAt: "2026-12-10T10:10:05.000000Z",
      status: "DELIVERED",
      createdAt: "2026-12-10T10:10:00.000000Z",
    });
    const failOlder = await encryptFromPeer(bob.sessions, bobId, aliceFailId, "Older fails", {
      id: storageFailId,
      deliveredAt: null,
      status: "SENT",
      createdAt: "2026-12-10T10:09:00.000000Z",
    });
    failApi.fetchMessages.mockImplementation(async (_cid, opts) => {
      if (!opts?.before) return [failNewest.historyItem];
      return [failOlder.historyItem];
    });
    failPair.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(failPair.transport.getSnapshot().conversations).toHaveLength(1);
    });
    failPair.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(failPair.transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });
    vi.spyOn(failPair.session.messageStore, "putMessage").mockRejectedValue(
      new DOMException("Quota exceeded", "QuotaExceededError"),
    );
    vi.spyOn(failPair.session.messageStore, "saveFailedEnvelope").mockRejectedValue(
      new DOMException("Quota exceeded", "QuotaExceededError"),
    );
    await failPair.transport.loadOlderMessages(CONV_1);
    // Negative assertion: wait briefly to confirm no DELIVERED frame is sent when saveFailedEnvelope rejects.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      failSent.some((f) => f.type === "DELIVERED" && f.message_id === storageFailId),
    ).toBe(false);
  });

  it("P2.7: BroadcastChannel delivered_sent suppresses duplicate sends across tabs and failed sends do not broadcast", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    const channels = new Set<BroadcastChannelLike>();
    const broadcasts: Array<{ from: string; data: unknown }> = [];
    const makeBcFactory = (label: string) => (): BroadcastChannelLike => {
      const ch: BroadcastChannelLike = {
        onmessage: null,
        postMessage(data: unknown) {
          broadcasts.push({ from: label, data });
          for (const peerCh of channels) {
            if (peerCh !== ch && peerCh.onmessage) {
              peerCh.onmessage({ data } as MessageEvent);
            }
          }
        },
        close() {
          channels.delete(ch);
        },
      };
      channels.add(ch);
      return ch;
    };

    const tabASent: ClientFrame[] = [];
    const tabBSent: ClientFrame[] = [];
    let failTabAOnce = true;

    const tabA = createSessionAndTransport({
      userId: aliceId,
      api,
      broadcastChannelFactory: makeBcFactory("A"),
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED" && failTabAOnce) {
          failTabAOnce = false;
          throw new Error("Socket write failed");
        }
        tabASent.push(frame);
      },
    });
    const tabB = createSessionAndTransport({
      userId: aliceId,
      api,
      broadcastChannelFactory: makeBcFactory("B"),
      sendFrame: (frame) => {
        tabBSent.push(frame);
      },
    });

    await tabA.session.publishKeys();
    tabA.transport.handleConnectionStatus("authenticated");
    tabB.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tabA.transport.getSnapshot().conversations).toHaveLength(1);
      expect(tabB.transport.getSnapshot().conversations).toHaveLength(1);
    });

    // 1. Tab A attempts MSG_1 and fails -> must NOT broadcast delivered_sent, stays eligible for retry
    const msg1 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Fail then retry", {
      id: MSG_1,
      deliveredAt: null,
      status: "SENT",
      createdAt: "2026-12-10T10:30:01.000000Z",
    });
    api.fetchMessages.mockResolvedValue([msg1.historyItem]);
    tabA.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(tabA.transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });
    // Negative assertion: wait briefly to confirm failed DELIVERED write sends 0 frames and does not broadcast.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tabASent.filter((f) => f.type === "DELIVERED")).toHaveLength(0);
    expect(
      broadcasts.some(
        (b) =>
          b.from === "A" &&
          (b.data as { type?: string; messageId?: string }).type === "delivered_sent" &&
          (b.data as { messageId?: string }).messageId === MSG_1,
      ),
    ).toBe(false);

    // Reconnect Tab A -> retries MSG_1, succeeds, and broadcasts delivered_sent
    tabA.transport.handleConnectionStatus("reconnecting");
    tabA.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tabASent.some((f) => f.type === "DELIVERED" && f.message_id === MSG_1)).toBe(true);
    });
    await vi.waitFor(() => {
      expect(
        broadcasts.some(
          (b) =>
            b.from === "A" &&
            (b.data as { type?: string; messageId?: string }).type === "delivered_sent" &&
            (b.data as { messageId?: string }).messageId === MSG_1,
        ),
      ).toBe(true);
    });

    // 2. Tab B opens the same conversation -> suppresses duplicate DELIVERED for MSG_1!
    tabB.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(tabB.transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });
    // Negative assertion: wait briefly to confirm Tab B suppresses duplicate DELIVERED after delivered_sent.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tabBSent.some((f) => f.type === "DELIVERED" && f.message_id === MSG_1)).toBe(false);
  });

  it("P2.7: clears pending 500ms receipt pace timer on disconnect and dispose", async () => {
    const createManualTimer = () => {
      const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
      const timer: EncryptedTransportTimer = {
        setTimeout(fn, ms) {
          const entry = { fn, ms, cancelled: false };
          scheduled.push(entry);
          return entry;
        },
        clearTimeout(id) {
          (id as { cancelled: boolean }).cancelled = true;
        },
      };
      return { timer, scheduled };
    };

    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);

    // Case 1: disconnect cancels the active 500ms pace timer
    const alice1Id = newUserId();
    const t1 = createManualTimer();
    const api1 = createApiMock(bobId);
    const pair1 = createSessionAndTransport({
      userId: alice1Id,
      api: api1,
      timer: t1.timer,
      receiptBurstLimit: 5,
      receiptPaceMs: 500,
    });
    await pair1.session.publishKeys();
    const items1: ServerHistoryMessage[] = [];
    for (let i = 0; i < 6; i++) {
      const m = await encryptFromPeer(bob.sessions, bobId, alice1Id, `DC ${i}`, {
        id: `00000000-0000-4000-8000-00000000030${i}`,
        deliveredAt: null,
        status: "SENT",
        createdAt: `2026-12-10T10:40:0${i}.000000Z`,
      });
      items1.push(m.historyItem);
    }
    api1.fetchMessages.mockResolvedValue(items1);
    pair1.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(pair1.transport.getSnapshot().conversations).toHaveLength(1);
    });
    pair1.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(t1.scheduled.some((entry) => !entry.cancelled && entry.ms === 500)).toBe(true);
    });
    pair1.transport.handleConnectionStatus("disconnected");
    expect(t1.scheduled.filter((entry) => entry.ms === 500).every((entry) => entry.cancelled)).toBe(
      true,
    );

    // Case 2: dispose cancels the active 500ms pace timer
    const alice2Id = newUserId();
    const t2 = createManualTimer();
    const api2 = createApiMock(bobId);
    const pair2 = createSessionAndTransport({
      userId: alice2Id,
      api: api2,
      timer: t2.timer,
      receiptBurstLimit: 5,
      receiptPaceMs: 500,
    });
    await pair2.session.publishKeys();
    const items2: ServerHistoryMessage[] = [];
    for (let i = 0; i < 6; i++) {
      const m = await encryptFromPeer(bob.sessions, bobId, alice2Id, `DP ${i}`, {
        id: `00000000-0000-4000-8000-00000000040${i}`,
        deliveredAt: null,
        status: "SENT",
        createdAt: `2026-12-10T10:41:0${i}.000000Z`,
      });
      items2.push(m.historyItem);
    }
    api2.fetchMessages.mockResolvedValue(items2);
    pair2.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(pair2.transport.getSnapshot().conversations).toHaveLength(1);
    });
    pair2.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(t2.scheduled.some((entry) => !entry.cancelled && entry.ms === 500)).toBe(true);
    });
    pair2.transport.dispose();
    expect(t2.scheduled.filter((entry) => entry.ms === 500).every((entry) => entry.cancelled)).toBe(
      true,
    );
  });

  it("P2.7: broadcasts delivered_retry on delayed rate_limited without duplicate storms across multiple tabs", async () => {
    const createManualTimer = () => {
      const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
      const timer: EncryptedTransportTimer = {
        setTimeout(fn, ms) {
          const entry = { fn, ms, cancelled: false };
          scheduled.push(entry);
          return entry;
        },
        clearTimeout(id) {
          (id as { cancelled: boolean }).cancelled = true;
        },
      };
      const runWithDelay = (ms: number) => {
        const idx = scheduled.findIndex((t) => !t.cancelled && t.ms === ms);
        if (idx === -1) return false;
        const [entry] = scheduled.splice(idx, 1);
        entry.fn();
        return true;
      };
      return { timer, scheduled, runWithDelay };
    };

    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    const channels = new Set<BroadcastChannelLike>();
    const broadcasts: Array<{ from: string; data: { type?: string; messageId?: string } }> = [];
    const makeBcFactory = (label: string) => (): BroadcastChannelLike => {
      const ch: BroadcastChannelLike = {
        onmessage: null,
        postMessage(data: unknown) {
          broadcasts.push({ from: label, data: data as { type?: string; messageId?: string } });
          for (const peerCh of channels) {
            if (peerCh !== ch && peerCh.onmessage) {
              peerCh.onmessage({ data } as MessageEvent);
            }
          }
        },
        close() {
          channels.delete(ch);
        },
      };
      channels.add(ch);
      return ch;
    };

    const timerA = createManualTimer();
    const timerB = createManualTimer();
    const tabASent: string[] = [];
    const tabBSent: string[] = [];
    const tabCSent: string[] = [];

    const tabA = createSessionAndTransport({
      userId: aliceId,
      api,
      timer: timerA.timer,
      broadcastChannelFactory: makeBcFactory("A"),
      receiptRetryBaseMs: 1000,
      receiptMaxRetries: 3,
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED") tabASent.push(frame.message_id);
      },
    });
    const tabB = createSessionAndTransport({
      userId: aliceId,
      api,
      timer: timerB.timer,
      broadcastChannelFactory: makeBcFactory("B"),
      receiptBurstLimit: 5,
      receiptPaceMs: 500,
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED") tabBSent.push(frame.message_id);
      },
    });
    const tabC = createSessionAndTransport({
      userId: aliceId,
      api,
      broadcastChannelFactory: makeBcFactory("C"),
      sendFrame: (frame) => {
        if (frame.type === "DELIVERED") tabCSent.push(frame.message_id);
      },
    });

    await tabA.session.publishKeys();
    tabA.transport.handleConnectionStatus("authenticated");
    tabB.transport.handleConnectionStatus("authenticated");
    tabC.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tabA.transport.getSnapshot().conversations).toHaveLength(1);
      expect(tabB.transport.getSnapshot().conversations).toHaveLength(1);
      expect(tabC.transport.getSnapshot().conversations).toHaveLength(1);
    });

    // Build 6 undelivered messages: Tab B bursts 5 and queues MSG_6 behind its 500ms pace timer
    const msgIds = Array.from({ length: 6 }, (_, i) => `00000000-0000-4000-8000-00000000050${i}`);
    const targetId = msgIds[5];
    const items: ServerHistoryMessage[] = [];
    for (let i = 0; i < msgIds.length; i++) {
      const m = await encryptFromPeer(bob.sessions, bobId, aliceId, `MultiTab ${i}`, {
        id: msgIds[i],
        deliveredAt: null,
        status: "SENT",
        createdAt: `2026-12-10T10:50:0${i}.000000Z`,
      });
      items.push(m.historyItem);
    }

    // Tab B loads all 6: bursts 0..4, queues targetId (index 5) behind 500ms pace timer
    api.fetchMessages.mockResolvedValue(items);
    tabB.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(tabBSent).toHaveLength(5);
    });
    expect(tabBSent).not.toContain(targetId);

    // Tab A sends targetId live and broadcasts delivered_sent; Tab B removes it from its queue
    const targetEncrypted = items[5];
    tabA.transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: targetId,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: targetEncrypted.versions[0].ctype,
      body: targetEncrypted.versions[0].ciphertext,
      created_at: targetEncrypted.createdAt,
    });
    await vi.waitFor(() => {
      expect(tabASent).toContain(targetId);
    });
    await vi.waitFor(() => {
      expect(
        broadcasts.some(
          (b) =>
            b.from === "A" &&
            b.data.type === "delivered_sent" &&
            b.data.messageId === targetId,
        ),
      ).toBe(true);
    });

    // Backend asynchronously returns ERROR rate_limited to Tab A AFTER delivered_sent was broadcast
    tabA.transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      message_id: targetId,
    });

    await vi.waitFor(() => {
      expect(
        broadcasts.some(
          (b) =>
            b.from === "A" &&
            b.data.type === "delivered_retry" &&
            b.data.messageId === targetId,
        ),
      ).toBe(true);
    });

    // Neither Tab B (even after its 500ms pace tick!) nor Tab C immediately sends a duplicate
    timerB.runWithDelay(500);
    // Negative assertion: wait briefly to confirm neither Tab B nor Tab C sends a duplicate receipt.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tabBSent).not.toContain(targetId);
    expect(tabCSent).not.toContain(targetId);
    expect(tabASent.filter((id) => id === targetId)).toHaveLength(1);

    // Tab A's bounded 1000ms backoff retry fires, succeeds, and broadcasts delivered_sent again
    expect(timerA.runWithDelay(1000)).toBe(true);
    await vi.waitFor(() => {
      expect(tabASent.filter((id) => id === targetId)).toHaveLength(2);
    });
    await vi.waitFor(() => {
      expect(
        broadcasts.filter(
          (b) =>
            b.from === "A" &&
            b.data.type === "delivered_sent" &&
            b.data.messageId === targetId,
        ),
      ).toHaveLength(2);
    });

    // Tab C receives a live replay after the recovered delivered_sent -> suppresses duplicate
    tabC.transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: targetId,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: targetEncrypted.versions[0].ctype,
      body: targetEncrypted.versions[0].ciphertext,
      created_at: targetEncrypted.createdAt,
    });
    // Negative assertion: wait briefly to confirm Tab C does not send a duplicate after live MESSAGE.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(tabCSent).not.toContain(targetId);

    // If Tab A is rate-limited again and broadcasts delivered_retry, Tab C removes targetId from
    // sentDeliveredIds (still NO immediate send!)
    tabA.transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      message_id: targetId,
    });
    await vi.waitFor(() => {
      expect(
        broadcasts.filter(
          (b) =>
            b.from === "A" &&
            b.data.type === "delivered_retry" &&
            b.data.messageId === targetId,
        ),
      ).toHaveLength(2);
    });
    // Negative assertion: wait briefly to confirm Tab C does not immediately send after delivered_retry.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tabCSent).not.toContain(targetId);

    // Without reconnecting Tab C, opening CONV_1 (server still shows deliveredAt: null)
    // confirms targetId is eligible again on Tab C
    api.fetchMessages.mockResolvedValue([targetEncrypted]);
    tabC.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(tabCSent).toContain(targetId);
    });
  });

  it("P2.7: sibling tab with its own in-flight send ignores delivered_retry for that message", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId);

    const channels = new Set<BroadcastChannelLike>();
    const makeBcFactory = () => (): BroadcastChannelLike => {
      const ch: BroadcastChannelLike = {
        onmessage: null,
        postMessage(data: unknown) {
          for (const peerCh of channels) {
            if (peerCh !== ch && peerCh.onmessage) {
              peerCh.onmessage({ data } as MessageEvent);
            }
          }
        },
        close() {
          channels.delete(ch);
        },
      };
      channels.add(ch);
      return ch;
    };

    const tabASent: string[] = [];
    const tabBSent: string[] = [];
    let resolveTabA!: () => void;
    let resolveTabB!: () => void;
    const tabAInFlight = new Promise<void>((r) => {
      resolveTabA = r;
    });
    const tabBInFlight = new Promise<void>((r) => {
      resolveTabB = r;
    });

    const tabA = createSessionAndTransport({
      userId: aliceId,
      api,
      broadcastChannelFactory: makeBcFactory(),
      receiptRetryBaseMs: 5000,
      sendFrame: async (frame) => {
        if (frame.type === "DELIVERED") {
          tabASent.push(frame.message_id);
          await tabAInFlight;
        }
      },
    });
    const tabB = createSessionAndTransport({
      userId: aliceId,
      api,
      broadcastChannelFactory: makeBcFactory(),
      sendFrame: async (frame) => {
        if (frame.type === "DELIVERED") {
          tabBSent.push(frame.message_id);
          await tabBInFlight;
        }
      },
    });

    await tabA.session.publishKeys();
    tabA.transport.handleConnectionStatus("authenticated");
    tabB.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tabA.transport.getSnapshot().conversations).toHaveLength(1);
      expect(tabB.transport.getSnapshot().conversations).toHaveLength(1);
    });

    const msg = await encryptFromPeer(bob.sessions, bobId, aliceId, "Simultaneous", {
      id: MSG_1,
      deliveredAt: null,
      status: "SENT",
      createdAt: "2026-12-10T10:55:00.000000Z",
    });
    const frame = {
      v: 1 as const,
      type: "MESSAGE" as const,
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: msg.ctype,
      body: msg.frameBody,
      created_at: msg.historyItem.createdAt,
    };

    // Both tabs start sending simultaneously while neither send has resolved/broadcast yet
    tabA.transport.handleServerFrame(frame);
    tabB.transport.handleServerFrame(frame);
    await vi.waitFor(() => {
      expect(tabASent).toContain(MSG_1);
      expect(tabBSent).toContain(MSG_1);
    });
    resolveTabA();
    resolveTabB();
    await Promise.resolve();

    // Tab A gets rate_limited and broadcasts delivered_retry; Tab B still tracks its own send
    tabA.transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      message_id: MSG_1,
    });
    // Negative assertion: let rate_limited handling settle before re-evaluating history on Tab B.
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Re-evaluating history on Tab B without reconnect must NOT re-send while its own send is tracked
    api.fetchMessages.mockResolvedValue([msg.historyItem]);
    tabB.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(tabB.transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });
    // Negative assertion: wait briefly to confirm Tab B does not re-send a duplicate DELIVERED receipt.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tabBSent.filter((id) => id === MSG_1)).toHaveLength(1);
  });

  it("P3.13: persists specific send failure reason across reload and logout/login, clears on retry success, and leaves old reasonless rows generic", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const secretText = "Top secret payload never stored in error fields";
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];

    // 1. Fail a send with bundle_not_found (Bob has no keys published yet).
    const first = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
    });
    await first.session.publishKeys();
    first.transport.handleConnectionStatus("authenticated");
    await first.transport.refreshConversations();
    first.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(first.transport.getSnapshot().timelines[CONV_1]?.isLoadingInitial).toBe(false);
    });

    const sendRes = first.transport.sendMessage(CONV_1, secretText);
    expect(sendRes.ok).toBe(true);
    if (!sendRes.ok) return;

    await vi.waitFor(async () => {
      const stored = await first.session.messageStore.getByClientMsgId(sendRes.clientMsgId);
      expect(stored?.status).toBe("FAILED");
      expect(stored?.sendErrorCode).toBe("bundle_not_found");
      expect(stored?.sendErrorMessage).toMatch(/hasn't set up encryption keys/i);
    });

    // Ensure failure reason fields never store message plaintext.
    const storedAfterFail = await first.session.messageStore.getByClientMsgId(sendRes.clientMsgId);
    expect(storedAfterFail?.sendErrorCode).not.toContain(secretText);
    expect(storedAfterFail?.sendErrorMessage).not.toContain(secretText);

    // Also store a legacy FAILED row without reason fields (simulating a pre-P3.13 v2 row).
    const legacyId = "legacy-failed-no-reason";
    await first.session.messageStore.putMessage({
      id: legacyId,
      clientMsgId: legacyId,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-01T10:00:00.000Z",
      status: "FAILED",
      currentVersion: 1,
    });
    await first.session.messageStore.addVersion({
      messageId: legacyId,
      versionNo: 1,
      plaintext: "Legacy message",
      action: "CREATE",
      createdAt: "2026-12-01T10:00:00.000Z",
    });

    // Simulate page reload: dispose transport & close session, open brand-new instances over same fake-indexeddb.
    first.transport.dispose();
    first.session.close();

    const reloaded = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
    });
    await reloaded.session.publishKeys();
    reloaded.transport.handleConnectionStatus("authenticated");
    await reloaded.transport.refreshConversations();
    reloaded.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      const msgs = reloaded.transport.getSnapshot().timelines[CONV_1]?.messages ?? [];
      expect(msgs.find((m) => m.clientMsgId === sendRes.clientMsgId)).toBeDefined();
      expect(msgs.find((m) => m.clientMsgId === legacyId)).toBeDefined();
    });

    const afterReloadFailed = reloaded.transport
      .getSnapshot()
      .timelines[CONV_1].messages.find((m) => m.clientMsgId === sendRes.clientMsgId);
    expect(afterReloadFailed?.status).toBe("FAILED");
    expect(afterReloadFailed?.errorCode).toBe("bundle_not_found");
    expect(afterReloadFailed?.errorMessage).toMatch(/hasn't set up encryption keys/i);

    const afterReloadLegacy = reloaded.transport
      .getSnapshot()
      .timelines[CONV_1].messages.find((m) => m.clientMsgId === legacyId);
    expect(afterReloadLegacy?.status).toBe("FAILED");
    expect(afterReloadLegacy?.errorCode).toBeUndefined();
    expect(afterReloadLegacy?.errorMessage).toBeUndefined();

    // 2. Simulate logout then login: clear session storage, dispose, close, open brand-new instances.
    clearUserSessionStorage(aliceId);
    reloaded.transport.dispose();
    reloaded.session.close();

    const relogged = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
    });
    await relogged.session.publishKeys();
    relogged.transport.handleConnectionStatus("authenticated");
    await relogged.transport.refreshConversations();
    relogged.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      const msgs = relogged.transport.getSnapshot().timelines[CONV_1]?.messages ?? [];
      expect(msgs.find((m) => m.clientMsgId === sendRes.clientMsgId)).toBeDefined();
    });

    const afterLoginFailed = relogged.transport
      .getSnapshot()
      .timelines[CONV_1].messages.find((m) => m.clientMsgId === sendRes.clientMsgId);
    expect(afterLoginFailed?.status).toBe("FAILED");
    expect(afterLoginFailed?.errorCode).toBe("bundle_not_found");
    expect(afterLoginFailed?.errorMessage).toMatch(/hasn't set up encryption keys/i);

    // 3. Bob publishes keys; Retry succeeds -> reason cleared in UI and IndexedDB, status advances to SENT then DELIVERED.
    await createPublishedPeer(bobId);
    const retryRes = relogged.transport.retryMessage(CONV_1, sendRes.clientMsgId);
    expect(retryRes).toEqual({ ok: true, clientMsgId: sendRes.clientMsgId });

    await vi.waitFor(() => {
      expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
    });

    relogged.transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: sendRes.clientMsgId,
      message_id: MSG_1,
      status: "SENT",
      created_at: "2026-12-01T10:10:00.000Z",
    });
    await vi.waitFor(async () => {
      const msg = relogged.transport
        .getSnapshot()
        .timelines[CONV_1]?.messages.find((m) => m.clientMsgId === sendRes.clientMsgId);
      expect(msg?.status).toBe("SENT");
      expect(msg?.errorCode).toBeUndefined();
      expect(msg?.errorMessage).toBeUndefined();
      const stored = await relogged.session.messageStore.getMessage(MSG_1);
      expect(stored?.status).toBe("SENT");
      expect(stored?.sendErrorCode).toBeUndefined();
      expect(stored?.sendErrorMessage).toBeUndefined();
    });

    relogged.transport.handleServerFrame({
      v: 1,
      type: "DELIVERED",
      message_id: MSG_1,
      delivered_at: "2026-12-01T10:10:05.000Z",
    });
    await vi.waitFor(async () => {
      const stored = await relogged.session.messageStore.getMessage(MSG_1);
      expect(stored?.status).toBe("DELIVERED");
      expect(stored?.sendErrorCode).toBeUndefined();
      expect(stored?.sendErrorMessage).toBeUndefined();
    });
  });

  it("P3.13: persists server ERROR frame failure reason across reload", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];

    const first = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
    });
    await first.session.publishKeys();
    first.transport.handleConnectionStatus("authenticated");
    await first.transport.refreshConversations();
    first.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(first.transport.getSnapshot().timelines[CONV_1]?.isLoadingInitial).toBe(false);
    });

    const sendRes = first.transport.sendMessage(CONV_1, "Hello Bob");
    expect(sendRes.ok).toBe(true);
    if (!sendRes.ok) return;

    await vi.waitFor(() => {
      expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
    });

    first.transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      detail: "slow down",
      client_msg_id: sendRes.clientMsgId,
    });

    await vi.waitFor(async () => {
      const stored = await first.session.messageStore.getByClientMsgId(sendRes.clientMsgId);
      expect(stored?.status).toBe("FAILED");
      expect(stored?.sendErrorCode).toBe("rate_limited");
      expect(stored?.sendErrorMessage).toMatch(/sending messages too quickly/i);
    });

    first.transport.dispose();
    first.session.close();

    const reloaded = createSessionAndTransport({ userId: aliceId, api });
    await reloaded.session.publishKeys();
    reloaded.transport.handleConnectionStatus("authenticated");
    await reloaded.transport.refreshConversations();
    reloaded.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      const msg = reloaded.transport
        .getSnapshot()
        .timelines[CONV_1]?.messages.find((m) => m.clientMsgId === sendRes.clientMsgId);
      expect(msg?.status).toBe("FAILED");
      expect(msg?.errorCode).toBe("rate_limited");
      expect(msg?.errorMessage).toMatch(/sending messages too quickly/i);
    });
  });

  it("P3.16: formatPreviewText collapses line breaks to one line and cuts long/emoji text with '...'", () => {
    expect(formatPreviewText("Line 1\nLine 2\r\n  Line\t3  ")).toBe("Line 1 Line 2 Line 3");
    const longText = "🔐".repeat(MAX_PREVIEW_CHARS + 10);
    const formatted = formatPreviewText(longText);
    expect(formatted.endsWith("...")).toBe(true);
    expect(Array.from(formatted)).toHaveLength(MAX_PREVIEW_CHARS + 3);
  });

  it("P3.16: updates preview live on send, receive, edit (latest vs older), delete, retract, and decrypt failure without leaking text", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const bobMgr = bob.sessions;
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const { transport, session } = createSessionAndTransport({
        userId: aliceId,
        api,
        sendFrame: (frame) => {
          sentFrames.push(frame);
        },
      });
      await session.publishKeys();
      // Empty conversation (no local messages, server lastMessageAt = null) keeps @username (preview null).
      api.listConversations.mockResolvedValue([makeConversation(CONV_1, bobId, "bob", "Bob", null)]);
      transport.handleConnectionStatus("authenticated");
      await transport.refreshConversations();
      expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toBeNull();

      // Offline message newer than empty local store shows "pending" ("New message")
      api.listConversations.mockResolvedValue([
        makeConversation(CONV_1, bobId, "bob", "Bob", "2026-12-10T10:00:00.000000Z"),
      ]);
      await transport.refreshConversations();
      expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
        kind: "pending",
        text: "",
        isOwn: false,
        createdAt: "2026-12-10T10:00:00.000000Z",
      });

      // Open chat so history sync completes before sending/receiving
      transport.setActiveConversation(CONV_1);
      await vi.waitFor(() => {
        expect(transport.getSnapshot().timelines[CONV_1]?.isLoadingInitial).toBe(false);
      });

      // 1. Send updates preview optimistically (own) and stays after ACK
      const secretOwn = "Top secret own\nsecond line";
      const sendRes = transport.sendMessage(CONV_1, secretOwn);
      expect(sendRes.ok).toBe(true);
      if (!sendRes.ok) return;
      expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
        kind: "message",
        text: "Top secret own second line",
        isOwn: true,
        isFailed: false,
      });

      await vi.waitFor(() => {
        expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
      });
      const ackTime = "2026-12-10T10:01:00.000000Z";
      transport.handleServerFrame({
        v: 1,
        type: "ACK",
        client_msg_id: sendRes.clientMsgId,
        message_id: MSG_1,
        status: "SENT",
        created_at: ackTime,
      });
      await vi.waitFor(() => {
        expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
          kind: "message",
          text: "Top secret own second line",
          isOwn: true,
          isFailed: false,
          createdAt: ackTime,
        });
      });

      // 2. Receive updates preview live
      const rx1 = await encryptFromPeer(bobMgr, bobId, aliceId, "Hello from Bob", {
        id: MSG_2,
        createdAt: "2026-12-10T10:02:00.000000Z",
      });
      transport.handleServerFrame({
        v: 1,
        type: "MESSAGE",
        conversation_id: CONV_1,
        message_id: MSG_2,
        sender_id: bobId,
        ctype: rx1.ctype,
        body: rx1.frameBody,
        version_no: 1,
        created_at: "2026-12-10T10:02:00.000000Z",
      });
      await vi.waitFor(() => {
        expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
          kind: "message",
          text: "Hello from Bob",
          isOwn: false,
          isFailed: false,
          createdAt: "2026-12-10T10:02:00.000000Z",
        });
      });

      // 3. Edit latest message updates preview live
      const editEnv = await bobMgr.encrypt(
        aliceId,
        encodeMessagePayload({ type: "TEXT", text: "Edited by Bob" }),
      );
      transport.handleServerFrame({
        v: 1,
        type: "EDIT",
        message_id: MSG_2,
        version_no: 2,
        ctype: editEnv.type,
        body: editEnv.body,
        edited_at: "2026-12-10T10:02:30.000000Z",
      });
      await vi.waitFor(() => {
        expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
          kind: "message",
          text: "Edited by Bob",
          isOwn: false,
          isFailed: false,
          createdAt: "2026-12-10T10:02:00.000000Z",
        });
      });

      // 4. Delete latest message clears preview text immediately
      transport.handleServerFrame({
        v: 1,
        type: "DELETE",
        message_id: MSG_2,
        at: "2026-12-10T10:03:00.000000Z",
      });
      await vi.waitFor(() => {
        expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
          kind: "deleted",
          text: "",
          isOwn: false,
          createdAt: "2026-12-10T10:02:00.000000Z",
        });
      });

      // 5. Retract latest message never exposes retracted text
      const rx2 = await encryptFromPeer(bobMgr, bobId, aliceId, "Retract me secret", {
        id: MSG_3,
        createdAt: "2026-12-10T10:04:00.000000Z",
      });
      transport.handleServerFrame({
        v: 1,
        type: "MESSAGE",
        conversation_id: CONV_1,
        message_id: MSG_3,
        sender_id: bobId,
        ctype: rx2.ctype,
        body: rx2.frameBody,
        version_no: 1,
        created_at: "2026-12-10T10:04:00.000000Z",
      });
      await vi.waitFor(() => {
        expect(transport.getSnapshot().conversations[0]?.lastMessagePreview?.text).toBe(
          "Retract me secret",
        );
      });
      transport.handleServerFrame({
        v: 1,
        type: "RETRACT",
        message_id: MSG_3,
        at: "2026-12-10T10:04:30.000000Z",
      });
      await vi.waitFor(() => {
        expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
          kind: "retracted",
          text: "",
          isOwn: false,
          createdAt: "2026-12-10T10:04:00.000000Z",
        });
      });

      // 6. Editing an older message leaves latest preview untouched
      await session.messageStore.addVersion({
        messageId: MSG_1,
        versionNo: 2,
        plaintext: encodeMessagePayload({ type: "TEXT", text: "Older edited text" }),
        action: "EDIT",
        createdAt: "2026-12-10T10:05:00.000000Z",
      });
      await session.messageStore.putMessage({
        ...(await session.messageStore.getMessage(MSG_1))!,
        currentVersion: 2,
      });
      await transport.refreshConversations();
      expect(transport.getSnapshot().conversations[0]?.lastMessagePreview?.kind).toBe("retracted");

      // 7. Decrypt failure produces kind: "decrypt_failed"
      const badMsgId = "88888888-8888-4888-8888-888888888888";
      transport.handleServerFrame({
        v: 1,
        type: "MESSAGE",
        conversation_id: CONV_1,
        message_id: badMsgId,
        sender_id: bobId,
        ctype: 1,
        body: btoa("not-valid-ciphertext"),
        version_no: 1,
        created_at: "2026-12-10T10:06:00.000000Z",
      });
      await vi.waitFor(() => {
        expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
          kind: "decrypt_failed",
          text: "",
          isOwn: false,
          createdAt: "2026-12-10T10:06:00.000000Z",
        });
      });

      // Privacy: no plaintext in localStorage, sessionStorage, or console logs
      const allStorageValues = [
        ...Object.values(localStorage),
        ...Object.values(sessionStorage),
      ].join(" ");
      for (const forbidden of [
        "Top secret own",
        "Hello from Bob",
        "Edited by Bob",
        "Retract me secret",
        "Older edited text",
      ]) {
        expect(allStorageValues).not.toContain(forbidden);
      }
      const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errSpy.mock.calls]
        .flat()
        .map(String)
        .join(" ");
      expect(allLogs).not.toContain("Retract me secret");
      expect(allLogs).not.toContain("Top secret own");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("P3.16 (#3): 'New message' ignores own unconfirmed sends and small clock skew, appearing only when server is genuinely newer", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const baseTime = new Date("2026-12-10T12:00:00.000Z");
    const skewAheadIso = new Date(baseTime.getTime() + PREVIEW_CLOCK_SKEW_MS - 1_000).toISOString();
    const genuinelyNewerIso = new Date(baseTime.getTime() + PREVIEW_CLOCK_SKEW_MS + 10_000).toISOString();

    const { transport, session } = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => baseTime,
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    api.listConversations.mockResolvedValueOnce([
      makeConversation(CONV_1, bobId, "bob", "Bob", null),
    ]);
    await transport.refreshConversations();

    // 1. Unconfirmed own send stays "You: ..." even when server lastMessageAt is far ahead
    const sendRes = transport.sendMessage(CONV_1, "My unconfirmed msg");
    expect(sendRes.ok).toBe(true);
    api.listConversations.mockResolvedValueOnce([
      makeConversation(CONV_1, bobId, "bob", "Bob", genuinelyNewerIso),
    ]);
    await transport.refreshConversations();
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "message",
      text: "My unconfirmed msg",
      isOwn: true,
    });

    // 2. Confirmed message with small clock skew (<= PREVIEW_CLOCK_SKEW_MS) does NOT show "New message"
    if (!sendRes.ok) return;
    await session.messageStore.confirmSent(sendRes.clientMsgId, {
      messageId: MSG_1,
      status: "SENT",
      createdAt: baseTime.toISOString(),
    });
    api.listConversations.mockResolvedValueOnce([
      makeConversation(CONV_1, bobId, "bob", "Bob", skewAheadIso),
    ]);
    await transport.refreshConversations();
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "message",
      text: "My unconfirmed msg",
      isOwn: true,
    });

    // 3. Confirmed message with genuinely newer server timestamp (> PREVIEW_CLOCK_SKEW_MS) shows "New message"
    api.listConversations.mockResolvedValueOnce([
      makeConversation(CONV_1, bobId, "bob", "Bob", genuinelyNewerIso),
    ]);
    await transport.refreshConversations();
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toEqual({
      kind: "pending",
      text: "",
      isOwn: false,
      createdAt: genuinelyNewerIso,
    });
  });

  it("P3.16 (#4): failed send marks preview as isFailed ('Not sent: <text>') and retry switches it back to isFailed: false ('You: <text>')", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];

    const { transport, session } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    api.listConversations.mockResolvedValueOnce([
      makeConversation(CONV_1, bobId, "bob", "Bob", null),
    ]);
    await transport.refreshConversations();

    const sendRes = transport.sendMessage(CONV_1, "Retry me");
    expect(sendRes.ok).toBe(true);
    if (!sendRes.ok) return;

    await vi.waitFor(() => {
      expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
    });
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview?.isFailed).toBe(false);

    transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      detail: "slow down",
      client_msg_id: sendRes.clientMsgId,
    });

    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
        kind: "message",
        text: "Retry me",
        isOwn: true,
        isFailed: true,
      });
    });

    const retryRes = transport.retryMessage(CONV_1, sendRes.clientMsgId);
    expect(retryRes.ok).toBe(true);
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "message",
      text: "Retry me",
      isOwn: true,
      isFailed: false,
    });
  });

  it("P3.16 (#5): slow older IDB read never overwrites a newer preview", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);

    const { transport, session } = createSessionAndTransport({
      userId: aliceId,
      api,
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, bobId, "bob", "Bob", null),
    ]);
    await transport.refreshConversations();

    let resolveSlowRead!: (value: Awaited<ReturnType<MessageStore["getLatestMessageEntries"]>>) => void;
    const slowPromise = new Promise<Awaited<ReturnType<MessageStore["getLatestMessageEntries"]>>>(
      (resolve) => {
        resolveSlowRead = resolve;
      },
    );
    const origGetEntries = session.messageStore.getLatestMessageEntries.bind(session.messageStore);
    const spy = vi
      .spyOn(session.messageStore, "getLatestMessageEntries")
      .mockImplementationOnce(() => slowPromise)
      .mockImplementation((ids) => origGetEntries(ids));

    const refreshPromise = transport.refreshConversations();
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });

    // While the older read is still pending, user sends a newer message.
    const sendRes = transport.sendMessage(CONV_1, "Newer live send");
    expect(sendRes.ok).toBe(true);
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview?.text).toBe(
      "Newer live send",
    );

    // Slow read resolves with stale old message — must NOT overwrite "Newer live send".
    resolveSlowRead(
      new Map([
        [
          CONV_1,
          {
            message: {
              id: MSG_1,
              conversationId: CONV_1,
              senderId: bobId,
              createdAt: "2026-12-01T00:00:00.000000Z",
              status: "DELIVERED",
              currentVersion: 1,
            },
            latestVersion: {
              messageId: MSG_1,
              versionNo: 1,
              plaintext: encodeMessagePayload({ type: "TEXT", text: "Stale old read" }),
              action: "CREATE",
              createdAt: "2026-12-01T00:00:00.000000Z",
            },
          },
        ],
      ]),
    );
    await refreshPromise;

    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview?.text).toBe(
      "Newer live send",
    );
  });

  it("P3.16 (#6): clears previews from memory on logout so the next user never sees them", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const carolId = newUserId();
    await createPublishedPeer(bobId);
    const aliceApi = createApiMock(bobId, CONV_1);

    const alice = createSessionAndTransport({ userId: aliceId, api: aliceApi });
    await alice.session.publishKeys();
    alice.transport.handleConnectionStatus("authenticated");
    aliceApi.listConversations.mockResolvedValueOnce([
      makeConversation(CONV_1, bobId, "bob", "Bob", null),
    ]);
    await alice.transport.refreshConversations();

    const sendRes = alice.transport.sendMessage(CONV_1, "Alice private preview");
    expect(sendRes.ok).toBe(true);
    expect(alice.transport.getSnapshot().conversations[0]?.lastMessagePreview?.text).toBe(
      "Alice private preview",
    );

    // Logout clears Alice's in-memory conversations/previews immediately.
    clearUserSessionStorage(aliceId);
    expect(alice.transport.getSnapshot().conversations).toEqual([]);

    // Next user (Carol) on the same browser sees zero previews from Alice.
    const carolApi = createApiMock(bobId, CONV_1);
    carolApi.listConversations.mockResolvedValue([
      makeConversation(CONV_1, bobId, "bob", "Bob", null),
    ]);
    const carol = createSessionAndTransport({ userId: carolId, api: carolApi });
    await carol.session.publishKeys();
    carol.transport.handleConnectionStatus("authenticated");
    await carol.transport.refreshConversations();
    expect(carol.transport.getSnapshot().conversations[0]?.lastMessagePreview).toBeNull();
  });

  it("P3.16: loads 50 conversation previews in a single batched IndexedDB cursor call", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const api = createApiMock(bobId, CONV_1);
    const fiftyConvs = Array.from({ length: 50 }, (_, i) =>
      makeConversation(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, bobId, `bob_${i}`, `Bob ${i}`, null),
    );
    api.listConversations.mockResolvedValueOnce(fiftyConvs);

    const { transport, session } = createSessionAndTransport({ userId: aliceId, api });
    for (let i = 0; i < 50; i += 1) {
      const cid = fiftyConvs[i].id;
      const mid = `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`;
      await session.messageStore.putMessage({
        id: mid,
        conversationId: cid,
        senderId: bobId,
        createdAt: "2026-12-10T10:00:00.000000Z",
        status: "DELIVERED",
        currentVersion: 1,
      });
      await session.messageStore.addVersion({
        messageId: mid,
        versionNo: 1,
        plaintext: encodeMessagePayload({ type: "TEXT", text: `Preview #${i}` }),
        action: "CREATE",
        createdAt: "2026-12-10T10:00:00.000000Z",
      });
    }

    const batchSpy = vi.spyOn(session.messageStore, "getLatestMessageEntries");
    await transport.refreshConversations();

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0]?.[0]).toHaveLength(50);
    const convs = transport.getSnapshot().conversations;
    expect(convs).toHaveLength(50);
    expect(convs.every((c) => c.lastMessagePreview?.kind === "message")).toBe(true);
    expect(convs.find((c) => c.id === fiftyConvs[42].id)?.lastMessagePreview?.text).toBe(
      "Preview #42",
    );
  });

  it("P5.3: confirms edit via single-message GET history (before = next newer confirmed id, limit = 1) using server version_no and createdAt", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (f) => {
        sentFrames.push(f);
      },
    });
    await session.publishKeys();

    await session.messageStore.putMessage({
      id: MSG_1,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T10:00:00.000000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: MSG_1,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "v1 original" }),
      action: "CREATE",
      createdAt: "2026-12-10T10:00:00.000000Z",
    });
    // Newer confirmed message MSG_2 -> fetch must pass { before: MSG_2, limit: 1 }
    await session.messageStore.putMessage({
      id: MSG_2,
      conversationId: CONV_1,
      senderId: bobId,
      createdAt: "2026-12-10T10:01:00.000000Z",
      status: "DELIVERED",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: MSG_2,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "reply" }),
      action: "CREATE",
      createdAt: "2026-12-10T10:01:00.000000Z",
    });

    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(2);
    });

    const serverEditedAt = "2026-12-10T10:05:00.654321Z";
    api.fetchMessages.mockImplementation(async (_cid, opts) => {
      if (opts?.limit === 1 && opts?.before === MSG_2) {
        const pending = await session.messageStore.getPendingEdit(MSG_1);
        return [
          {
            id: MSG_1,
            conversationId: CONV_1,
            senderId: aliceId,
            clientMsgId: null,
            status: "SENT",
            currentVersion: 2,
            createdAt: "2026-12-10T10:00:00.000000Z",
            deliveredAt: null,
            readAt: null,
            versions: [
              {
                id: crypto.randomUUID(),
                messageId: MSG_1,
                versionNo: 1,
                ctype: 1,
                ciphertext: "AAAA",
                action: "CREATE",
                actorId: aliceId,
                createdAt: "2026-12-10T10:00:00.000000Z",
                erasedAt: null,
              },
              ...(pending
                ? [
                    {
                      id: crypto.randomUUID(),
                      messageId: MSG_1,
                      versionNo: 2,
                      ctype: 1 as const,
                      ciphertext: pending.sentBody,
                      action: "EDIT" as const,
                      actorId: aliceId,
                      createdAt: serverEditedAt,
                      erasedAt: null,
                    },
                  ]
                : []),
            ],
          },
        ];
      }
      return [];
    });

    expect(transport.startEdit!(CONV_1, MSG_1).ok).toBe(true);
    // Unchanged text just closes without sending anything
    expect(await transport.saveEdit!("v1 original")).toEqual({ ok: true, closed: true });
    expect(sentFrames.filter((f) => f.type === "EDIT")).toHaveLength(0);

    // Real edit sends EDIT frame and confirms via { before: MSG_2, limit: 1 }
    expect(transport.startEdit!(CONV_1, MSG_1).ok).toBe(true);
    expect(await transport.saveEdit!("v2 edited")).toMatchObject({ ok: true });

    await vi.waitFor(async () => {
      expect(await session.messageStore.getPendingEdit(MSG_1)).toBeUndefined();
    });
    expect(api.fetchMessages).toHaveBeenCalledWith(CONV_1, { before: MSG_2, limit: 1 });
    const versions = await session.messageStore.getVersions(MSG_1);
    expect(versions.map((v) => v.versionNo)).toEqual([1, 2]);
    expect(versions[1].createdAt).toBe(serverEditedAt);
  });

  it("P5.3: polls every 15s and on visibilitychange when quick retries exhaust, stops when settled; two tabs & network error never falsely reject", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    let currentTimeMs = Date.parse("2026-12-10T10:00:00.000Z");
    const scheduled: Array<{ id: number; ms: number; cb: () => void; cancelled: boolean }> = [];
    let nextTimerId = 1;
    const fakeTimer: EncryptedTransportTimer = {
      setTimeout: (cb, ms) => {
        const entry = { id: nextTimerId++, ms, cb, cancelled: false };
        scheduled.push(entry);
        return entry;
      },
      clearTimeout: (id) => {
        const entry = scheduled.find((e) => e === id);
        if (entry) entry.cancelled = true;
      },
    };
    const runNextTimerWithMs = (ms: number): boolean => {
      const idx = scheduled.findIndex((e) => !e.cancelled && e.ms === ms);
      if (idx === -1) return false;
      const entry = scheduled[idx];
      entry.cancelled = true;
      entry.cb();
      return true;
    };

    const holder: { transport?: ReturnType<typeof createEncryptedTransport> } = {};
    const session = createMessagingSession({
      userId: aliceId,
      authFetch: keyServer.createAuthFetch(aliceId),
      getToken: () => `token-${aliceId}`,
      sendFrame: (frame) => holder.transport!.dispatchClientFrame(frame, () => {}),
    });
    sessionsToClose.push(session);
    const transport = createEncryptedTransport({
      userId: aliceId,
      session,
      authFetch: keyServer.createAuthFetch(aliceId),
      api,
      timer: fakeTimer,
      now: () => new Date(currentTimeMs),
      initialSessionReady: true,
      initialKeysStatus: "ok",
      sendFrame: () => {},
      editConfirmRetryDelaysMs: [100],
      editConfirmPollMs: 15_000,
      editMinRejectAgeMs: 15_000,
    });
    holder.transport = transport;
    transportsToDispose.push(transport);

    await session.messageStore.putMessage({
      id: MSG_1,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T09:59:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: MSG_1,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "original" }),
      action: "CREATE",
      createdAt: "2026-12-10T09:59:00.000Z",
    });

    // Simulate Tab A just created a pending edit (< 15s old)
    const saved = await session.messageStore.savePendingEdit({
      messageId: MSG_1,
      conversationId: CONV_1,
      sentBody: "TAB_A_BODY==",
      newText: "from tab A",
      plaintext: encodeMessagePayload({ type: "TEXT", text: "from tab A" }),
      sentAt: new Date(currentTimeMs).toISOString(),
    });
    expect(saved.tempVersionNo).toBe(2);

    let returnMode: "missing" | "network_error" | "present" = "missing";
    api.fetchMessages.mockImplementation(async (_cid, opts) => {
      if (opts?.limit !== 1) return [];
      if (returnMode === "network_error") throw new Error("network down");
      return [
        {
          id: MSG_1,
          conversationId: CONV_1,
          senderId: aliceId,
          clientMsgId: null,
          status: "SENT",
          currentVersion: returnMode === "present" ? 2 : 1,
          createdAt: "2026-12-10T09:59:00.000Z",
          deliveredAt: null,
          readAt: null,
          versions:
            returnMode === "present"
              ? [
                  {
                    id: crypto.randomUUID(),
                    messageId: MSG_1,
                    versionNo: 2,
                    ctype: 1,
                    ciphertext: "TAB_A_BODY==",
                    action: "EDIT",
                    actorId: aliceId,
                    createdAt: "2026-12-10T10:00:05.000Z",
                    erasedAt: null,
                  },
                ]
              : [],
        },
      ];
    });

    // Tab B authenticates while Tab A's edit is < 15s old: MUST NOT reject!
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(scheduled.some((t) => !t.cancelled && t.ms === 100)).toBe(true);
    });
    expect(await session.messageStore.getPendingEdit(MSG_1)).toBeDefined();

    // Quick retry runs -> still missing & < 15s old -> schedules 15s poll
    expect(runNextTimerWithMs(100)).toBe(true);
    await vi.waitFor(() => {
      expect(scheduled.some((t) => !t.cancelled && t.ms === 15_000)).toBe(true);
    });
    expect(await session.messageStore.getPendingEdit(MSG_1)).toBeDefined();

    // Network error at 20s old MUST NOT reject either!
    currentTimeMs += 20_000;
    returnMode = "network_error";
    expect(runNextTimerWithMs(15_000)).toBe(true);
    await vi.waitFor(() => {
      expect(scheduled.some((t) => !t.cancelled && t.ms === 100)).toBe(true);
    });
    expect(await session.messageStore.getPendingEdit(MSG_1)).toBeDefined();

    // Visibility change triggers immediate recheck -> confirmed -> stops polling!
    returnMode = "present";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(async () => {
      expect(await session.messageStore.getPendingEdit(MSG_1)).toBeUndefined();
    });
    expect(scheduled.some((t) => !t.cancelled && t.ms === 15_000)).toBe(false);
  });

  it("P5.3: connection drop before server accepted (>= 15s old) restores old text, never resends, preserves pending edit across logout/login, and does not interrupt typing", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];
    let currentTimeMs = Date.parse("2026-12-10T10:00:00.000Z");

    // 1. First login: store message + pending edit, then LOGOUT (clearUserSessionStorage + dispose)
    const first = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => new Date(currentTimeMs),
      sendFrame: (f) => {
        sentFrames.push(f);
      },
    });
    await first.session.messageStore.putMessage({
      id: MSG_1,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T09:59:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await first.session.messageStore.addVersion({
      messageId: MSG_1,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "original text" }),
      action: "CREATE",
      createdAt: "2026-12-10T09:59:00.000Z",
    });
    await first.session.messageStore.putMessage({
      id: MSG_2,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T09:59:30.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await first.session.messageStore.addVersion({
      messageId: MSG_2,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "other msg" }),
      action: "CREATE",
      createdAt: "2026-12-10T09:59:30.000Z",
    });
    await first.session.messageStore.savePendingEdit({
      messageId: MSG_1,
      conversationId: CONV_1,
      sentBody: "LOST_BODY==",
      newText: "lost before server got it",
      plaintext: encodeMessagePayload({ type: "TEXT", text: "lost before server got it" }),
      sentAt: new Date(currentTimeMs).toISOString(),
    });

    // Simulate logout (must NOT wipe messages or pendingEdits!)
    clearUserSessionStorage(aliceId, [localStorage]);
    first.transport.dispose();
    first.session.close();

    // 2. Next login (> 15s later): both message and pending edit survived logout!
    currentTimeMs += 20_000;
    api.fetchMessages.mockImplementation(async (_cid, opts) => {
      if (opts?.limit === 1) {
        return [
          {
            id: MSG_1,
            conversationId: CONV_1,
            senderId: aliceId,
            clientMsgId: null,
            status: "SENT",
            currentVersion: 1,
            createdAt: "2026-12-10T09:59:00.000Z",
            deliveredAt: null,
            readAt: null,
            versions: [],
          },
        ];
      }
      return [];
    });

    const second = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => new Date(currentTimeMs),
      sendFrame: (f) => {
        sentFrames.push(f);
      },
    });
    expect(await second.session.messageStore.getMessage(MSG_1)).toBeDefined();
    expect(await second.session.messageStore.getPendingEdit(MSG_1)).toBeDefined();

    // User is actively editing MSG_2 while MSG_1's edit settles as not_saved: MUST NOT interrupt!
    second.transport.handleConnectionStatus("authenticated");
    await second.transport.refreshConversations();
    second.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(second.transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(2);
    });
    expect(second.transport.startEdit!(CONV_1, MSG_2).ok).toBe(true);
    const activeToken = second.transport.getSnapshot().editingTarget?.token;

    await vi.waitFor(async () => {
      expect(await second.session.messageStore.getPendingEdit(MSG_1)).toBeUndefined();
    });
    // Never resent automatically
    expect(sentFrames.filter((f) => f.type === "EDIT")).toHaveLength(0);
    // Did NOT interrupt MSG_2 editing
    expect(second.transport.getSnapshot().editingTarget?.messageId).toBe(MSG_2);
    expect(second.transport.getSnapshot().editingTarget?.token).toBe(activeToken);
    // Restored old text and stored friendly error + rejectedText
    expect(second.transport.getSnapshot().editErrors?.[MSG_1]).toMatchObject({
      code: "not_saved",
      rejectedText: "lost before server got it",
    });
    const m1Row = second.transport
      .getSnapshot()
      .timelines[CONV_1]?.messages.find((m) => m.id === MSG_1);
    expect(m1Row?.text).toBe("original text");

    // Switching chats while editing clears edit target and keeps both chats' drafts intact
    second.transport.setDraft(CONV_1, "draft 1");
    second.transport.setDraft(CONV_2, "draft 2");
    second.transport.setActiveConversation(CONV_2);
    expect(second.transport.getSnapshot().editingTarget).toBeNull();
    expect(second.transport.getSnapshot().drafts[CONV_1]).toBe("draft 1");
    expect(second.transport.getSnapshot().drafts[CONV_2]).toBe("draft 2");
  });

  it("P5.3: blocks edit when friend's key changed (KEY_CHANGED) without auto-accepting", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (f) => {
        sentFrames.push(f);
      },
    });
    await session.publishKeys();
    const acceptSpy = vi.spyOn(session.sessions, "acceptNewIdentity");

    // Record bob as KEY_CHANGED
    await session.verificationStore.recordFirstUse(bobId, new Uint8Array(33).fill(1).buffer);
    await session.verificationStore.observeIdentity(bobId, new Uint8Array(33).fill(2).buffer);

    await session.messageStore.putMessage({
      id: MSG_1,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T10:00:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: MSG_1,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "original" }),
      action: "CREATE",
      createdAt: "2026-12-10T10:00:00.000Z",
    });

    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    const tokenBefore = transport.getSnapshot().peerKeyChangeTokens?.[bobId];
    const startRes = transport.startEdit!(CONV_1, MSG_1);
    expect(startRes).toMatchObject({ ok: false, code: "identity_changed" });
    expect(transport.getSnapshot().peerKeyChangeTokens?.[bobId]).not.toBe(tokenBefore);
    expect(acceptSpy).not.toHaveBeenCalled();
    expect(sentFrames.filter((f) => f.type === "EDIT")).toHaveLength(0);
  });

describe("P5.4 delete before read (unread badge, pending edits, disconnect)", () => {
  it("decrements unread badge for 1 of 2 unread, ignores duplicate DELETE, respects active chat, lastReadAt, and never goes below 0", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, bobId, "bob"),
      makeConversation(CONV_2, bobId, "bob"),
    ]);

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => new Date("2026-12-10T10:06:00.000Z"),
      sendFrame: () => {},
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });

    // Two live unread messages in unopened CONV_2 -> unreadCount = 2
    const m1 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Unread 1", {
      id: MSG_1,
      conversationId: CONV_2,
      createdAt: "2026-12-10T10:01:00.000000Z",
    });
    const m2 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Unread 2", {
      id: MSG_2,
      conversationId: CONV_2,
      createdAt: "2026-12-10T10:02:00.000000Z",
    });
    for (const [id, enc] of [
      [MSG_1, m1],
      [MSG_2, m2],
    ] as const) {
      transport.handleServerFrame({
        v: 1,
        type: "MESSAGE",
        message_id: id,
        conversation_id: CONV_2,
        sender_id: bobId,
        version_no: 1,
        ctype: enc.ctype,
        body: enc.frameBody,
        created_at: enc.historyItem.createdAt,
      });
    }
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().conversations.find((c) => c.id === CONV_2)?.unreadCount,
      ).toBe(2);
    });

    // Delete first unread message -> badge 2 -> 1
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_1,
      at: "2026-12-10T10:03:00.000000Z",
    });
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().conversations.find((c) => c.id === CONV_2)?.unreadCount,
      ).toBe(1);
    });

    // Duplicate DELETE for MSG_1 -> MUST NOT decrement again (stays 1)
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_1,
      at: "2026-12-10T10:03:00.000000Z",
    });
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(
      transport.getSnapshot().conversations.find((c) => c.id === CONV_2)?.unreadCount,
    ).toBe(1);

    // Delete MSG_2 -> badge 1 -> 0
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_2,
      at: "2026-12-10T10:03:30.000000Z",
    });
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().conversations.find((c) => c.id === CONV_2)?.unreadCount,
      ).toBe(0);
    });

    // Deleting an already-0 unread message (MSG_3 in CONV_2) never goes below 0
    const MSG_ZERO = "88888888-8888-4888-8888-888888888888";
    await session.messageStore.putMessage({
      id: MSG_ZERO,
      conversationId: CONV_2,
      senderId: bobId,
      createdAt: "2026-12-10T10:04:00.000000Z",
      status: "SENT",
      currentVersion: 1,
    });
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_ZERO,
      at: "2026-12-10T10:04:30.000000Z",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      transport.getSnapshot().conversations.find((c) => c.id === CONV_2)?.unreadCount,
    ).toBe(0);

    // Open CONV_1 (active chat), receive a message and delete it -> unread stays 0
    transport.setActiveConversation(CONV_1);
    const MSG_4 = "44444444-4444-4444-8444-444444444444";
    const m4 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Active chat msg", {
      id: MSG_4,
      conversationId: CONV_1,
      createdAt: "2026-12-10T10:05:00.000000Z",
    });
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_4,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: m4.ctype,
      body: m4.frameBody,
      created_at: m4.historyItem.createdAt,
    });
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages.some((m) => m.id === MSG_4)).toBe(
        true,
      );
    });
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_4,
      at: "2026-12-10T10:05:10.000000Z",
    });
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().timelines[CONV_1]?.messages.find((m) => m.id === MSG_4)?.isDeleted,
      ).toBe(true);
    });
    expect(
      transport.getSnapshot().conversations.find((c) => c.id === CONV_1)?.unreadCount,
    ).toBe(0);

    // Message older than lastReadAt must NOT decrement unread badge for a newer unread message
    transport.setActiveConversation(null);
    const MSG_OLD = "99999999-9999-4999-8999-999999999999";
    const MSG_NEW = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await session.messageStore.putMessage({
      id: MSG_OLD,
      conversationId: CONV_1,
      senderId: bobId,
      createdAt: "2026-12-10T09:00:00.000000Z",
      status: "SENT",
      currentVersion: 1,
    });
    const mNew = await encryptFromPeer(bob.sessions, bobId, aliceId, "Newer unread", {
      id: MSG_NEW,
      conversationId: CONV_1,
      createdAt: "2026-12-10T10:10:00.000000Z",
    });
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_NEW,
      conversation_id: CONV_1,
      sender_id: bobId,
      version_no: 1,
      ctype: mNew.ctype,
      body: mNew.frameBody,
      created_at: mNew.historyItem.createdAt,
    });
    await vi.waitFor(() => {
      expect(
        transport.getSnapshot().conversations.find((c) => c.id === CONV_1)?.unreadCount,
      ).toBe(1);
    });
    // Deleting MSG_OLD (older than lastReadAt) must keep unreadCount at 1
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_OLD,
      at: "2026-12-10T10:10:30.000000Z",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      transport.getSnapshot().conversations.find((c) => c.id === CONV_1)?.unreadCount,
    ).toBe(1);

    transport.dispose();
    session.close();
  });

  it("decrements unread badge independently across two tabs sharing IndexedDB (does not rely on deletedAt)", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    api.listConversations.mockResolvedValue([makeConversation(CONV_2, bobId, "bob")]);

    const tabA = createSessionAndTransport({ userId: aliceId, api, sendFrame: () => {} });
    const tabB = createSessionAndTransport({ userId: aliceId, api, sendFrame: () => {} });
    await tabA.session.publishKeys();
    tabA.transport.handleConnectionStatus("authenticated");
    tabB.transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tabA.transport.getSnapshot().conversations).toHaveLength(1);
      expect(tabB.transport.getSnapshot().conversations).toHaveLength(1);
    });

    const m1 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Shared unread 1", {
      id: MSG_1,
      conversationId: CONV_2,
      createdAt: "2026-12-10T11:01:00.000000Z",
    });
    const m2 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Shared unread 2", {
      id: MSG_2,
      conversationId: CONV_2,
      createdAt: "2026-12-10T11:02:00.000000Z",
    });
    for (const [id, enc] of [
      [MSG_1, m1],
      [MSG_2, m2],
    ] as const) {
      const frame: ServerFrame = {
        v: 1,
        type: "MESSAGE",
        message_id: id,
        conversation_id: CONV_2,
        sender_id: bobId,
        version_no: 1,
        ctype: enc.ctype,
        body: enc.frameBody,
        created_at: enc.historyItem.createdAt,
      };
      tabA.transport.handleServerFrame(frame);
      tabB.transport.handleServerFrame(frame);
    }
    await vi.waitFor(() => {
      expect(tabA.transport.getSnapshot().conversations[0]?.unreadCount).toBe(2);
      expect(tabB.transport.getSnapshot().conversations[0]?.unreadCount).toBe(2);
    });

    // Tab A processes DELETE first and writes deletedAt to the shared IndexedDB
    const delFrame: ServerFrame = {
      v: 1,
      type: "DELETE",
      message_id: MSG_1,
      at: "2026-12-10T11:03:00.000000Z",
    };
    tabA.transport.handleServerFrame(delFrame);
    await vi.waitFor(async () => {
      expect(tabA.transport.getSnapshot().conversations[0]?.unreadCount).toBe(1);
      expect((await tabB.session.messageStore.getMessage(MSG_1))?.deletedAt).toBe(
        "2026-12-10T11:03:00.000000Z",
      );
    });

    // Now Tab B processes the same DELETE frame AFTER deletedAt is already in IndexedDB
    tabB.transport.handleServerFrame(delFrame);
    await vi.waitFor(() => {
      expect(tabB.transport.getSnapshot().conversations[0]?.unreadCount).toBe(1);
    });

    tabA.transport.dispose();
    tabB.transport.dispose();
    tabA.session.close();
    tabB.session.close();
  });

  it("lowers waiting unreadDelta when a deleted message belongs to a conversation not in the list yet", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob = await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);

    let resolveConvs!: (items: ConversationApiRecord[]) => void;
    api.listConversations.mockImplementation(
      () =>
        new Promise<ConversationApiRecord[]>((resolve) => {
          resolveConvs = resolve;
        }),
    );

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => new Date("2026-12-10T10:06:00.000Z"),
      sendFrame: () => {},
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");

    // Conversation list has NOT arrived yet; two live messages arrive in CONV_2
    const m1 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Early 1", {
      id: MSG_1,
      conversationId: CONV_2,
      createdAt: "2026-12-10T12:01:00.000000Z",
    });
    const m2 = await encryptFromPeer(bob.sessions, bobId, aliceId, "Early 2", {
      id: MSG_2,
      conversationId: CONV_2,
      createdAt: "2026-12-10T12:02:00.000000Z",
    });
    for (const [id, enc] of [
      [MSG_1, m1],
      [MSG_2, m2],
    ] as const) {
      transport.handleServerFrame({
        v: 1,
        type: "MESSAGE",
        message_id: id,
        conversation_id: CONV_2,
        sender_id: bobId,
        version_no: 1,
        ctype: enc.ctype,
        body: enc.frameBody,
        created_at: enc.historyItem.createdAt,
      });
    }
    await vi.waitFor(async () => {
      expect(await session.messageStore.getMessage(MSG_2)).toBeDefined();
    });

    // Delete MSG_1 before conversation list resolves -> unreadDelta lowers from 2 to 1
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_1,
      at: "2026-12-10T12:02:30.000000Z",
    });
    await vi.waitFor(async () => {
      expect((await session.messageStore.getMessage(MSG_1))?.deletedAt).toBe(
        "2026-12-10T12:02:30.000000Z",
      );
    });

    // Now resolve the conversation list with unreadCount = 0 -> applied unreadDelta should be 1
    resolveConvs([makeConversation(CONV_2, bobId, "bob", "Bob", "2026-12-10T12:00:00.000Z", 0)]);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });
    expect(transport.getSnapshot().conversations[0]?.unreadCount).toBe(1);

    transport.dispose();
    session.close();
  });

  it("stops pending edit confirmation quietly with no error or Try again when DELETE arrives or another tab deleted it", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => new Date("2026-12-10T10:06:00.000Z"),
      sendFrame: () => {},
    });
    await session.publishKeys();
    await session.messageStore.putMessage({
      id: MSG_1,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T13:00:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: MSG_1,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "orig" }),
      action: "CREATE",
      createdAt: "2026-12-10T13:00:00.000Z",
    });
    await session.messageStore.savePendingEdit({
      messageId: MSG_1,
      conversationId: CONV_1,
      sentBody: "PENDING_BODY==",
      newText: "edited text",
      plaintext: encodeMessagePayload({ type: "TEXT", text: "edited text" }),
      sentAt: "2026-12-10T13:00:05.000Z",
    });

    // Server history reports DELETE when check runs
    api.fetchMessages.mockResolvedValue([
      {
        id: MSG_1,
        conversationId: CONV_1,
        senderId: aliceId,
        clientMsgId: null,
        status: "SENT",
        currentVersion: 2,
        createdAt: "2026-12-10T13:00:00.000Z",
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: MSG_1,
            versionNo: 2,
            action: "DELETE",
            ctype: 1,
            ciphertext: "",
            actorId: aliceId,
            createdAt: "2026-12-10T13:00:06.000Z",
            erasedAt: "2026-12-10T13:00:06.000Z",
          },
        ],
      },
    ]);

    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(async () => {
      expect(await session.messageStore.getPendingEdit(MSG_1)).toBeUndefined();
      expect((await session.messageStore.getMessage(MSG_1))?.deletedAt).toBeTruthy();
    });
    expect(transport.getSnapshot().editErrors?.[MSG_1]).toBeUndefined();

    // Also verify a direct DELETE frame clears pendingEdits and sets no editError
    await session.messageStore.putMessage({
      id: MSG_2,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T13:01:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await session.messageStore.savePendingEdit({
      messageId: MSG_2,
      conversationId: CONV_1,
      sentBody: "PENDING_BODY_2==",
      newText: "edited text 2",
      plaintext: encodeMessagePayload({ type: "TEXT", text: "edited text 2" }),
      sentAt: "2026-12-10T13:01:05.000Z",
    });
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: MSG_2,
      at: "2026-12-10T13:01:06.000Z",
    });
    await vi.waitFor(async () => {
      expect(await session.messageStore.getPendingEdit(MSG_2)).toBeUndefined();
    });
    expect(transport.getSnapshot().editErrors?.[MSG_2]).toBeUndefined();

    transport.dispose();
    session.close();
  });

  it("releases pendingDeleteOrRetract on disconnect so edit is never stuck", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => new Date("2026-12-10T10:06:00.000Z"),
      sendFrame: () => {},
    });
    await session.publishKeys();
    await session.messageStore.putMessage({
      id: MSG_1,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T14:00:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: MSG_1,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "orig" }),
      action: "CREATE",
      createdAt: "2026-12-10T14:00:00.000Z",
    });

    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    await session.messenger.sendDelete(bobId, MSG_1);
    expect(await session.messenger.canEdit(MSG_1)).toMatchObject({
      allowed: false,
      reason: "delete_pending",
    });

    // Disconnect releases pendingDeleteOrRetract
    transport.handleConnectionStatus("disconnected");
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().connectionStatus).toBe("authenticated");
    });
    expect(await session.messenger.canEdit(MSG_1)).toEqual({ allowed: true });

    transport.dispose();
    session.close();
  });
});

describe("P6.3 encrypted photo messages", () => {
  const TINY_GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x3b]);

  it("uploads before sendPayload, seeds cache so zero GET /media happen, retries upload without re-encrypting, and retries send without re-uploading", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const sentFrames: ClientFrame[] = [];
    const uploadedBodies: Blob[] = [];
    let uploadAttempts = 0;
    let shouldFailUpload = true;
    const mediaId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const authFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/media" && init?.method === "POST") {
        uploadAttempts += 1;
        const form = init.body as FormData;
        uploadedBodies.push(form.get("file") as Blob);
        if (shouldFailUpload) {
          return new Response(JSON.stringify({ detail: "boom" }), { status: 500 });
        }
        return new Response(JSON.stringify({ media_id: mediaId }), { status: 201 });
      }
      throw new Error(`Unexpected authFetch call: ${init?.method ?? "GET"} ${path}`);
    });

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      authFetch,
      sendFrame: (f) => {
        sentFrames.push(f);
      },
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();

    const prepared = {
      bytes: TINY_GIF,
      blob: new Blob([TINY_GIF], { type: "image/gif" }),
      mime: "image/gif" as const,
    };

    // 1. Upload fails -> NEVER calls sendPayload, preview is failed Photo
    const first = await transport.sendMedia!(CONV_1, prepared);
    expect(first.ok).toBe(false);
    expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(0);
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "photo",
      isOwn: true,
      isFailed: true,
    });
    const failedMsgId = transport.getSnapshot().timelines[CONV_1]?.messages[0]?.clientMsgId;
    expect(failedMsgId).toBeTruthy();
    if (!failedMsgId) throw new Error("expected failedMsgId");

    // 2. Upload retry -> MUST upload the EXACT same encrypted ciphertext (no re-encryption!)
    shouldFailUpload = false;
    const sendPayloadSpy = vi
      .spyOn(session.messenger, "sendPayload")
      .mockRejectedValueOnce(new Error("socket dropped before store"));
    const retry1 = await transport.retryMedia!(CONV_1, failedMsgId);
    expect(retry1.ok).toBe(false);
    expect(uploadAttempts).toBe(2);
    const toBytes = async (b: Blob): Promise<Uint8Array> =>
      typeof b.arrayBuffer === "function"
        ? new Uint8Array(await b.arrayBuffer())
        : new Uint8Array(await new Response(b).arrayBuffer());
    const bytes1 = await toBytes(uploadedBodies[0]);
    const bytes2 = await toBytes(uploadedBodies[1]);
    expect(Array.from(bytes2)).toEqual(Array.from(bytes1));

    // 3. Send retry after sendPayload threw before storing locally -> MUST fall back to sendPayload without re-uploading!
    sendPayloadSpy.mockRestore();
    const retry2 = await transport.retryMedia!(CONV_1, failedMsgId);
    expect(retry2.ok).toBe(true);
    expect(uploadAttempts).toBe(2); // NO re-upload!
    expect(sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
    // Zero GET /media requests were ever made!
    expect(authFetch.mock.calls.filter(([p, i]) => (i?.method ?? "GET") === "GET" && p.startsWith("/media"))).toHaveLength(0);

    // Preview stays kind: "photo"
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "photo",
      isOwn: true,
      isFailed: false,
    });

    // Double-tap guard: calling retryMedia again after send succeeded does not re-upload
    const retryDup = await transport.retryMedia!(CONV_1, failedMsgId);
    expect(retryDup.ok).toBe(false);
    expect(uploadAttempts).toBe(2);

    // Deleting the photo clears cached blob cleanly
    const { getCachedMediaBlob } = await import("../lib/mediaCache");
    expect(getCachedMediaBlob(mediaId)).toBeDefined();
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages.some((m) => m.mediaPayload?.media_id === mediaId)).toBe(true);
    });
    const rec = await session.messageStore.getByClientMsgId(failedMsgId);
    expect(rec).toBeDefined();
    transport.handleServerFrame({
      v: 1,
      type: "DELETE",
      message_id: rec!.id,
      at: "2026-12-10T15:00:00.000Z",
    });
    await vi.waitFor(() => {
      expect(getCachedMediaBlob(mediaId)).toBeUndefined();
    });

    transport.dispose();
    session.close();
  });

  it("refuses retrying a post-reload failed photo older than 7 days and keeps switching chats / logout safe during upload", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const nowMs = Date.parse("2026-12-20T12:00:00.000Z");

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      now: () => new Date(nowMs),
      authFetch: async () => new Response(JSON.stringify({ media_id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee" }), { status: 201 }),
      sendFrame: () => {},
    });
    await session.publishKeys();

    // Seed an 8-day-old failed IMAGE message in IndexedDB (no pendingMedia entry).
    const oldId = "cccccccc-1111-4222-8333-444444444444";
    const { buildMediaPayload, encryptMedia } = await import("../crypto/media");
    const enc = await encryptMedia(TINY_GIF, "image/gif");
    const oldPayload = buildMediaPayload(enc, "dddddddd-1111-4222-8333-444444444444");
    await session.messageStore.putMessage({
      id: oldId,
      clientMsgId: oldId,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T12:00:00.000Z", // 10 days old (> 7 days)
      status: "FAILED",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: oldId,
      versionNo: 1,
      plaintext: encodeMessagePayload(oldPayload),
      action: "CREATE",
      createdAt: "2026-12-10T12:00:00.000Z",
    });

    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages.some((m) => m.clientMsgId === oldId)).toBe(true);
    });

    const expiredRes = await transport.retryMedia!(CONV_1, oldId);
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.ok ? "" : expiredRes.error).toMatch(/expired/i);

    transport.dispose();
    session.close();

    // Logout / dispose mid-upload must stop and send NOTHING.
    let resolveUpload!: (res: Response) => void;
    let markUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((resolve) => {
      markUploadStarted = resolve;
    });
    const sentAfterLogout: ClientFrame[] = [];
    const second = createSessionAndTransport({
      userId: aliceId,
      api,
      authFetch: () =>
        new Promise<Response>((resolve) => {
          resolveUpload = resolve;
          markUploadStarted();
        }),
      sendFrame: (f) => {
        sentAfterLogout.push(f);
      },
    });
    await second.session.publishKeys();
    second.transport.handleConnectionStatus("authenticated");
    await second.transport.refreshConversations();
    second.transport.setActiveConversation(CONV_1);

    const pendingPromise = second.transport.sendMedia!(CONV_1, {
      bytes: TINY_GIF,
      blob: new Blob([TINY_GIF], { type: "image/gif" }),
      mime: "image/gif",
    });
    // Wait until encryptMedia finishes and authFetch (upload) is genuinely in flight.
    await uploadStarted;
    // Switch chat to CONV_2 while uploading — bubble must stay in CONV_1
    second.transport.setActiveConversation(CONV_2);
    expect(second.transport.getSnapshot().timelines[CONV_1]?.messages.some((m) => Boolean(m.localPreviewUrl))).toBe(true);
    expect(second.transport.getSnapshot().timelines[CONV_2]?.messages ?? []).toHaveLength(0);

    // Dispose / logout before upload resolves
    second.transport.dispose();
    resolveUpload(new Response(JSON.stringify({ media_id: "eeeeeeee-1111-4222-8333-444444444444" }), { status: 201 }));
    const res = await pendingPromise;
    expect(res.ok).toBe(false);
    expect(sentAfterLogout.filter((f) => f.type === "MESSAGE")).toHaveLength(0);
    second.session.close();
  });

  it("P6.3 review: preserves real failure reason after hydrate swap (key bundle failure, identity changed, socket closed) across hydrates and reload", async () => {
    const { IdentityChangedError } = await import("../crypto/session");
    const { BundleFetchError } = await import("../crypto/bundleProvider");
    const mediaIdFor = (n: number) => `00000000-0000-4000-8000-0000000000a${n}`;
    const prepared = {
      bytes: TINY_GIF,
      blob: new Blob([TINY_GIF], { type: "image/gif" }),
      mime: "image/gif" as const,
    };

    const cases: Array<{
      name: string;
      makeError: () => unknown;
      expectedCode: string;
      expectedMatch: RegExp;
      expectKeyChanged?: boolean;
    }> = [
      {
        name: "key bundle failure",
        makeError: () => new BundleFetchError("Key bundle unavailable", 503),
        expectedCode: "bundle_fetch_failed",
        expectedMatch: /couldn't reach this person's secure keys/i,
      },
      {
        name: "identity changed",
        makeError: () => new IdentityChangedError("peer-x"),
        expectedCode: "identity_changed",
        expectedMatch: /encryption key changed/i,
        expectKeyChanged: true,
      },
      {
        name: "socket closed",
        makeError: () => new Error("WebSocket is not open"),
        expectedCode: "send_failed",
        expectedMatch: /message could not be sent/i,
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i];
      const aliceId = newUserId();
      const bobId = newUserId();
      await createPublishedPeer(bobId);
      const api = createApiMock(bobId, CONV_1);

      let uploadIdx = 0;
      const authFetch = async (path: string, init?: RequestInit) => {
        if (path === "/media" && init?.method === "POST") {
          uploadIdx += 1;
          return new Response(JSON.stringify({ media_id: mediaIdFor(i * 2 + uploadIdx) }), { status: 201 });
        }
        throw new Error(`Unexpected authFetch ${path}`);
      };

      const { session, transport } = createSessionAndTransport({
        userId: aliceId,
        api,
        authFetch,
        sendFrame: () => {},
      });
      await session.publishKeys();
      transport.handleConnectionStatus("authenticated");
      await transport.refreshConversations();
      transport.setActiveConversation(CONV_1);

      // Force sessions.encrypt to fail AFTER sendPayload persists SENDING (and hydrateTimeline swaps out localPreviewUrl).
      if (tc.expectKeyChanged) {
        await session.verificationStore.recordFirstUse(bobId, new Uint8Array(33).fill(1).buffer);
        await session.verificationStore.observeIdentity(bobId, new Uint8Array(33).fill(2).buffer);
      }
      const encryptSpy = vi
        .spyOn(session.sessions, "encrypt")
        .mockRejectedValueOnce(tc.makeError());

      let bubbleCreatedCalled = false;
      const res = await transport.sendMedia!(CONV_1, prepared, {
        onBubbleCreated: () => {
          bubbleCreatedCalled = true;
        },
      });
      expect(bubbleCreatedCalled).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.ok ? false : res.hasBubble).toBe(true);
      expect(res.ok ? "" : res.error).not.toMatch(/closed/i);

      // Wait for all pending hydrates to settle and verify real reason persists.
      await new Promise((r) => setTimeout(r, 80));
      await vi.waitFor(() => {
        const msg = transport.getSnapshot().timelines[CONV_1]?.messages.find((m) => Boolean(m.mediaPayload));
        expect(msg?.status).toBe("FAILED");
        expect(msg?.errorCode).toBe(tc.expectedCode);
        expect(msg?.errorMessage ?? "").toMatch(tc.expectedMatch);
        expect(msg?.errorMessage ?? "").not.toMatch(/closed/i);
        if (tc.expectKeyChanged) {
          expect(transport.getSnapshot().peerTrustStates?.[bobId]).toBe("KEY_CHANGED");
        }
      });

      // Reload: create a brand-new transport on the same IndexedDB stores and confirm real reason survived!
      encryptSpy.mockRestore();
      transport.dispose();
      session.close();

      const reloaded = createSessionAndTransport({
        userId: aliceId,
        api,
        authFetch,
        sendFrame: () => {},
      });
      await reloaded.session.publishKeys();
      reloaded.transport.handleConnectionStatus("authenticated");
      await reloaded.transport.refreshConversations();
      reloaded.transport.setActiveConversation(CONV_1);

      await vi.waitFor(() => {
        const msg = reloaded.transport.getSnapshot().timelines[CONV_1]?.messages.find((m) => Boolean(m.mediaPayload));
        expect(msg?.status).toBe("FAILED");
        expect(msg?.errorCode).toBe(tc.expectedCode);
        expect(msg?.errorMessage ?? "").toMatch(tc.expectedMatch);
      });

      reloaded.transport.dispose();
      reloaded.session.close();
    }
  });

  it("P6.3 review: post-swap Retry failing with IdentityChangedError shows real reason and identity_changed across hydrates and reload", async () => {
    const { IdentityChangedError } = await import("../crypto/session");
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const mediaId = "00000000-0000-4000-8000-0000000000b1";

    const authFetch = async (path: string, init?: RequestInit) => {
      if (path === "/media" && init?.method === "POST") {
        return new Response(JSON.stringify({ media_id: mediaId }), { status: 201 });
      }
      throw new Error(`Unexpected authFetch ${path}`);
    };

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      authFetch,
      sendFrame: () => {},
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();
    transport.setActiveConversation(CONV_1);

    // 1. First send fails with key bundle failure (503) AFTER swap removes pendingMedia.
    const { BundleFetchError } = await import("../crypto/bundleProvider");
    const encryptSpy = vi
      .spyOn(session.sessions, "encrypt")
      .mockRejectedValueOnce(new BundleFetchError("bundle down", 503));
    await transport.sendMedia!(CONV_1, {
      bytes: TINY_GIF,
      blob: new Blob([TINY_GIF], { type: "image/gif" }),
      mime: "image/gif",
    });
    await vi.waitFor(() => {
      const m = transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => Boolean(x.mediaPayload));
      expect(m?.status).toBe("FAILED");
      expect(m?.errorCode).toBe("bundle_fetch_failed");
      expect(m?.errorMessage ?? "").toMatch(/couldn't reach this person's secure keys/i);
    });
    const failedClientMsgId = transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => Boolean(x.mediaPayload))?.clientMsgId;
    expect(failedClientMsgId).toBeTruthy();

    // 2. Post-swap Retry hits IdentityChangedError (uses post-reload branch of retryMedia).
    await session.verificationStore.recordFirstUse(bobId, new Uint8Array(33).fill(1).buffer);
    await session.verificationStore.observeIdentity(bobId, new Uint8Array(33).fill(2).buffer);
    encryptSpy.mockRejectedValueOnce(new IdentityChangedError(bobId));
    const retryRes = await transport.retryMedia!(CONV_1, failedClientMsgId!);
    expect(retryRes.ok).toBe(false);
    expect(retryRes.ok ? false : retryRes.hasBubble).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    await vi.waitFor(() => {
      const m = transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.clientMsgId === failedClientMsgId);
      expect(m?.status).toBe("FAILED");
      expect(m?.errorCode).toBe("identity_changed");
      expect(m?.errorMessage ?? "").toMatch(/encryption key changed/i);
      expect(transport.getSnapshot().peerTrustStates?.[bobId]).toBe("KEY_CHANGED");
    });

    // 3. Reload confirms identity_changed survives in IndexedDB too.
    encryptSpy.mockRestore();
    transport.dispose();
    session.close();

    const reloaded = createSessionAndTransport({
      userId: aliceId,
      api,
      authFetch,
      sendFrame: () => {},
    });
    await reloaded.session.publishKeys();
    reloaded.transport.handleConnectionStatus("authenticated");
    await reloaded.transport.refreshConversations();
    reloaded.transport.setActiveConversation(CONV_1);

    await vi.waitFor(() => {
      const m = reloaded.transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.clientMsgId === failedClientMsgId);
      expect(m?.status).toBe("FAILED");
      expect(m?.errorCode).toBe("identity_changed");
      expect(m?.errorMessage ?? "").toMatch(/encryption key changed/i);
    });

    reloaded.transport.dispose();
    reloaded.session.close();
  });
});

describe("P6.8 encrypted voice messages", () => {
  const TINY_WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6]);

  it("uses voice wording on failed upload, sets Voice message preview, blocks edit, retries without re-uploading, and evicts cache on delete", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    const mediaId = "00000000-0000-4000-8000-0000000000f1";
    let uploads = 0;
    let failUpload = true;

    const authFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/media" && init?.method === "POST") {
        uploads += 1;
        if (failUpload) return new Response(null, { status: 500 });
        return new Response(JSON.stringify({ media_id: mediaId }), { status: 201 });
      }
      throw new Error(`Unexpected authFetch: ${path}`);
    });

    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      authFetch,
      sendFrame: () => {},
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();

    const recorded = {
      bytes: TINY_WEBM,
      blob: new Blob([TINY_WEBM], { type: "audio/webm" }),
      mime: "audio/webm" as const,
      durationMs: 3_400,
    };

    // 1. Failed upload says "voice message" everywhere (never "photo"!)
    const failRes = await transport.sendVoice!(CONV_1, recorded);
    expect(failRes.ok).toBe(false);
    expect(failRes.ok ? "" : failRes.error).toMatch(/voice message/i);
    expect(failRes.ok ? "" : failRes.error).not.toMatch(/photo/i);
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "voice",
      isOwn: true,
      isFailed: true,
    });
    const failedId = transport.getSnapshot().timelines[CONV_1]?.messages[0]?.clientMsgId;
    expect(failedId).toBeTruthy();
    if (!failedId) throw new Error("expected failedId");
    expect(transport.getSnapshot().timelines[CONV_1]?.messages[0]?.errorMessage).toMatch(/voice message/i);

    // 2. Retry succeeds without re-uploading on subsequent send failure
    failUpload = false;
    const sendSpy = vi.spyOn(session.messenger, "sendPayload").mockRejectedValueOnce(new Error("drop"));
    const retry1 = await transport.retryMedia!(CONV_1, failedId);
    expect(retry1.ok).toBe(false);
    expect(uploads).toBe(2);
    sendSpy.mockRestore();

    const retry2 = await transport.retryMedia!(CONV_1, failedId);
    expect(retry2.ok).toBe(true);
    expect(uploads).toBe(2);

    await vi.waitFor(() => {
      const m = transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.mediaPayload?.type === "AUDIO");
      expect(m).toBeDefined();
      expect(m?.canEdit).toBe(false);
      expect(m?.mediaDurationMs).toBe(3_400);
    });
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "voice",
      isOwn: true,
      isFailed: false,
    });

    // Zero GET /media requests by sender
    expect(authFetch.mock.calls.filter(([p, i]) => (i?.method ?? "GET") === "GET" && p.startsWith("/media"))).toHaveLength(0);

    // Delete evicts cache
    const { getCachedMediaBlob } = await import("../lib/mediaCache");
    expect(getCachedMediaBlob(mediaId)).toBeDefined();
    const rec = await session.messageStore.getByClientMsgId(failedId);
    transport.handleServerFrame({ v: 1, type: "DELETE", message_id: rec!.id, at: "2026-12-10T15:00:00.000Z" });
    await vi.waitFor(() => expect(getCachedMediaBlob(mediaId)).toBeUndefined());

    // Backup export + import round-trip preserves AUDIO payload
    const { exportChats, importChats } = await import("../crypto/chatExport");
    const enc2 = await (await import("../crypto/media")).encryptMedia(TINY_WEBM, "audio/webm");
    const audioPayload2 = (await import("../crypto/media")).buildMediaPayload(
      enc2,
      "00000000-0000-4000-8000-0000000000f2",
      { durationMs: 2_000 },
    );
    const msgId2 = "00000000-0000-4000-8000-0000000000f3";
    await session.messageStore.putMessage({
      id: msgId2,
      conversationId: CONV_1,
      senderId: aliceId,
      createdAt: "2026-12-10T16:00:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: msgId2,
      versionNo: 1,
      plaintext: encodeMessagePayload(audioPayload2),
      action: "CREATE",
      createdAt: "2026-12-10T16:00:00.000Z",
    });

    const exported = await exportChats({
      userId: aliceId,
      messages: session.messageStore,
      passphrase: "Backup-Pass-123!",
      conversations: [{ id: CONV_1, peerId: bobId, peerName: "Bob" }],
      testOverrides: { kdfIterations: 10_000 },
    });
    const alice2 = newUserId();
    const { MessageStore: MS } = await import("../store/messageStore");
    const { decodeMessagePayload } = await import("../crypto/messagePayload");
    const store2 = new MS(newUserId());
    await importChats({
      file: exported.bytes,
      passphrase: "Backup-Pass-123!",
      messages: store2,
      userId: aliceId,
      testOverrides: { minKdfIterations: 10_000 },
    });
    const importedVers = await store2.getVersions(msgId2);
    expect(importedVers).toHaveLength(1);
    expect(decodeMessagePayload(importedVers[0].plaintext!)).toEqual(audioPayload2);
    store2.close();
    void alice2;

    transport.dispose();
    session.close();
  });
});

describe("P6.7 encrypted stickers", () => {
  it("sends stickers keeping draft, refuses unknown IDs, retries via retryMessage (never retryMedia), handles reload, delete, edit refusal, unknown incoming ID, and backup round-trip", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    await createPublishedPeer(bobId);
    const api = createApiMock(bobId, CONV_1);
    let failFrame = true;
    const sentFrames: unknown[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: (frame) => {
        if (failFrame) throw new Error("socket closed");
        sentFrames.push(frame);
      },
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();

    // Unknown ID refused
    expect(transport.sendSticker!(CONV_1, "s99").ok).toBe(false);
    expect(transport.sendSticker!(CONV_1, "constructor").ok).toBe(false);

    // Draft kept when sending a sticker
    transport.setDraft(CONV_1, "keep my draft");
    const sent = transport.sendSticker!(CONV_1, "s04");
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("keep my draft");

    // Failure keeps stickerId & "Not sent: Sticker" preview
    await vi.waitFor(() => {
      const m = transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.clientMsgId === sent.clientMsgId);
      expect(m?.status).toBe("FAILED");
      expect(m?.stickerId).toBe("s04");
    });
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "sticker",
      isOwn: true,
      isFailed: true,
    });

    // Retry via retryMessage (NOT retryMedia) keeps stickerId & "Sticker" preview
    failFrame = false;
    const retryRes = transport.retryMessage(CONV_1, sent.clientMsgId);
    expect(retryRes.ok).toBe(true);
    await vi.waitFor(async () => {
      expect(sentFrames).toHaveLength(1);
      const m = transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.clientMsgId === sent.clientMsgId);
      expect(m?.stickerId).toBe("s04");
      expect(m?.canEdit).toBe(false);
    });
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "sticker",
      isOwn: true,
      isFailed: false,
    });

    // Simulate server ACK so message is confirmed for canEdit/delete checks
    const serverMsgId = "00000000-0000-4000-8000-0000000000e8";
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: sent.clientMsgId,
      message_id: serverMsgId,
      status: "SENT",
      created_at: "2026-12-10T17:59:00.000000Z",
    });
    await vi.waitFor(async () => {
      const stored = await session.messageStore.getMessage(serverMsgId);
      expect(stored?.status).toBe("SENT");
    });

    // canEdit refuses sticker
    expect((await session.messenger.canEdit(serverMsgId)).allowed).toBe(false);

    // Reload from IndexedDB keeps stickerId and preview
    const reloaded = createSessionAndTransport({
      userId: aliceId,
      api,
      sendFrame: () => {},
    });
    await reloaded.session.publishKeys();
    reloaded.transport.handleConnectionStatus("authenticated");
    await reloaded.transport.refreshConversations();
    reloaded.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      const m = reloaded.transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.id === serverMsgId);
      expect(m?.stickerId).toBe("s04");
      expect(m?.canEdit).toBe(false);
    });

    // Unknown incoming sticker decodes cleanly (decodeFailed: false) and survives backup export/import
    const unknownId = "00000000-0000-4000-8000-0000000000e9";
    await session.messageStore.putMessage({
      id: unknownId,
      conversationId: CONV_1,
      senderId: bobId,
      createdAt: "2026-12-10T18:00:00.000Z",
      status: "DELIVERED",
      currentVersion: 1,
    });
    await session.messageStore.addVersion({
      messageId: unknownId,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "STICKER", id: "s99" }),
      action: "CREATE",
      createdAt: "2026-12-10T18:00:00.000Z",
    });
    reloaded.transport.setActiveConversation(null);
    reloaded.transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      const m = reloaded.transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.id === unknownId);
      expect(m?.decodeFailed).toBe(false);
      expect(m?.stickerId).toBe("s99");
    });

    // Delete marks sticker deleted cleanly
    reloaded.transport.handleServerFrame({ v: 1, type: "DELETE", message_id: serverMsgId, at: "2026-12-10T18:01:00.000Z" });
    await vi.waitFor(() => {
      const m = reloaded.transport.getSnapshot().timelines[CONV_1]?.messages.find((x) => x.id === serverMsgId);
      expect(m?.isDeleted).toBe(true);
    });

    // Backup export + import keeps stickers
    const { exportChats, importChats } = await import("../crypto/chatExport");
    const { MessageStore: MS } = await import("../store/messageStore");
    const { decodeMessagePayload } = await import("../crypto/messagePayload");
    const exported = await exportChats({
      userId: aliceId,
      messages: session.messageStore,
      passphrase: "Backup-Pass-123!",
      conversations: [{ id: CONV_1, peerId: bobId, peerName: "Bob" }],
      testOverrides: { kdfIterations: 10_000 },
    });
    const store2 = new MS(newUserId());
    await importChats({
      file: exported.bytes,
      passphrase: "Backup-Pass-123!",
      messages: store2,
      userId: aliceId,
      testOverrides: { minKdfIterations: 10_000 },
    });
    const importedVers = await store2.getVersions(unknownId);
    expect(decodeMessagePayload(importedVers[0].plaintext!)).toEqual({ type: "STICKER", id: "s99" });
    store2.close();

    reloaded.transport.dispose();
    reloaded.session.close();
    transport.dispose();
    session.close();
  });

  it("P6.7 review: sticker blocked by key change sends via continueWithNewKey keeping stickerId and kind 'sticker' preview", async () => {
    const aliceId = newUserId();
    const bobId = newUserId();
    const bob1 = await createPublishedPeer(bobId);
    const sentFrames: ClientMessageFrame[] = [];
    const { session, transport } = createSessionAndTransport({
      userId: aliceId,
      api: createApiMock(bobId, CONV_1),
      initialSessionReady: true,
      sendFrame: (f) => {
        if (f.type === "MESSAGE") sentFrames.push(f);
      },
    });
    await session.publishKeys();
    transport.handleConnectionStatus("authenticated");
    await transport.refreshConversations();

    // Establish initial session with Bob's first key
    const first = transport.sendMessage(CONV_1, "hi");
    expect(first.ok).toBe(true);
    await vi.waitFor(() => expect(sentFrames).toHaveLength(1));

    // Rotate Bob to a brand new identity key (provisionKeys + PUT /keys/bundle directly)
    await bob1.signal.wipe();
    await wipePrekeyState(bobId);
    const bob2Signal = new IndexedDBSignalStore(bobId);
    const bob2Auth = keyServer.createAuthFetch(bobId);
    const { bundle: bob2Bundle } = await provisionKeys(bobId, bob2Signal);
    await bob2Auth("/keys/bundle", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bob2Bundle),
    });
    await maintainPrekeys({ userId: bobId, store: bob2Signal, authFetch: bob2Auth });
    await session.signalStore.removeAllSessions(bobId);

    // Send sticker -> blocked with identity_changed, preview stays kind "sticker" & isFailed: true
    const blocked = transport.sendSticker!(CONV_1, "s05");
    expect(blocked.ok).toBe(true);
    if (!blocked.ok) throw new Error("unreachable");

    await vi.waitFor(() => {
      const m = transport
        .getSnapshot()
        .timelines[CONV_1]?.messages.find((x) => x.clientMsgId === blocked.clientMsgId);
      expect(m?.status).toBe("FAILED");
      expect(m?.errorCode).toBe("identity_changed");
      expect(m?.stickerId).toBe("s05");
    });
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "sticker",
      isOwn: true,
      isFailed: true,
    });
    expect(sentFrames).toHaveLength(1);

    // Continue with new key accepts once, sends sticker, keeps stickerId & kind "sticker" preview
    const cont = await transport.continueWithNewKey(CONV_1, blocked.clientMsgId);
    expect(cont.ok).toBe(true);
    expect(sentFrames).toHaveLength(2);
    await vi.waitFor(() => {
      const m = transport
        .getSnapshot()
        .timelines[CONV_1]?.messages.find((x) => x.clientMsgId === blocked.clientMsgId);
      expect(m?.stickerId).toBe("s05");
      expect(m?.status).toBe("SENDING");
      expect(m?.canEdit).toBe(false);
    });
    expect(transport.getSnapshot().conversations[0]?.lastMessagePreview).toMatchObject({
      kind: "sticker",
      isOwn: true,
      isFailed: false,
    });

    await bob2Signal.wipe();
    await wipePrekeyState(bobId);
    transport.dispose();
    session.close();
  });
});
});
