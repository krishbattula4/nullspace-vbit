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
import type { ClientFrame, ClientMessageFrame } from "../lib/protocol";
import { MessageStore } from "../store/messageStore";
import { FakeKeyServer } from "../test/fakeKeyServer";
import { monotonicIso } from "../test/monotonicClock";
import {
  createEncryptedTransport,
  DEFAULT_ACK_TIMEOUT_MS,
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
    initialSessionReady?: boolean;
    broadcastChannelFactory?: (name: string) => BroadcastChannelLike | null;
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
      authFetch: keyServer.createAuthFetch(opts.userId),
      api: opts.api,
      timer: opts.timer,
      ackTimeoutMs: opts.ackTimeoutMs,
      pageSize: opts.pageSize,
      maxSyncPages: opts.maxSyncPages,
      initialSessionReady: opts.initialSessionReady ?? true,
      initialKeysStatus: opts.initialSessionReady === false ? "publishing" : "ok",
      broadcastChannelFactory: opts.broadcastChannelFactory,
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
    expect(sentFrames).toHaveLength(0);

    // Once Bob logs in and publishes keys, Retry encrypts and sends
    await createPublishedPeer(bobNeverLoggedIn);
    const retryRes = transport.retryMessage(CONV_1, sendRes.clientMsgId);
    expect(retryRes).toEqual({ ok: true, clientMsgId: sendRes.clientMsgId });
    await vi.waitFor(() => {
      expect(sentFrames).toHaveLength(1);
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
});
