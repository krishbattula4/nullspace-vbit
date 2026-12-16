// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TEXT_CHARS } from "../crypto/messagePayload";
import type { ServerHistoryMessage } from "../lib/history";
import type { ClientFrame, ClientMessageFrame } from "../lib/protocol";
import {
  createPlaintextTransport,
  decodePlaintextBody,
  DEFAULT_ACK_TIMEOUT_MS,
  encodePlaintextBody,
  UNDISPLAYABLE_MESSAGE_TEXT,
  type ConversationApiRecord,
  type PlaintextTransportApi,
} from "./plaintextTransport";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CONV_1 = "33333333-3333-4333-8333-333333333333";
const CONV_2 = "44444444-4444-4444-8444-444444444444";
const MSG_1 = "55555555-5555-4555-8555-555555555555";
const MSG_2 = "66666666-6666-4666-8666-666666666666";
const MSG_3 = "77777777-7777-4777-8777-777777777777";
const VER_1 = "88888888-8888-4888-8888-888888888888";

function makeConversation(
  id: string,
  lastMessageAt: string | null = null,
  unreadCount = 0,
): ConversationApiRecord {
  return {
    id,
    peer: {
      user_id: BOB_ID,
      username: "bob",
      display_name: "Bob",
      created_at: "2026-12-01T00:00:00.000000Z",
    },
    createdAt: "2026-12-01T00:00:00.000000Z",
    lastMessageAt,
    unreadCount,
  };
}

function makeHistoryMessage(
  overrides: Partial<ServerHistoryMessage> & { id: string; text?: string },
): ServerHistoryMessage {
  const { text = "Hello from history", ...rest } = overrides;
  return {
    conversationId: CONV_1,
    senderId: BOB_ID,
    clientMsgId: null,
    status: "SENT",
    currentVersion: 1,
    createdAt: "2026-12-10T10:00:00.000000Z",
    deliveredAt: null,
    readAt: null,
    versions: [
      {
        id: VER_1,
        messageId: overrides.id,
        versionNo: 1,
        ctype: 1,
        ciphertext: encodePlaintextBody(text),
        action: "CREATE",
        actorId: overrides.senderId ?? BOB_ID,
        createdAt: overrides.createdAt ?? "2026-12-10T10:00:00.000000Z",
        erasedAt: null,
      },
    ],
    ...rest,
  };
}

function createApiMock(): PlaintextTransportApi & {
  listConversations: ReturnType<typeof vi.fn<PlaintextTransportApi["listConversations"]>>;
  createConversation: ReturnType<typeof vi.fn<PlaintextTransportApi["createConversation"]>>;
  fetchMessages: ReturnType<typeof vi.fn<PlaintextTransportApi["fetchMessages"]>>;
} {
  return {
    listConversations: vi.fn<PlaintextTransportApi["listConversations"]>().mockResolvedValue([
      makeConversation(CONV_1, "2026-12-10T10:00:00.000000Z"),
    ]),
    createConversation: vi.fn<PlaintextTransportApi["createConversation"]>().mockResolvedValue(
      makeConversation(CONV_2),
    ),
    fetchMessages: vi.fn<PlaintextTransportApi["fetchMessages"]>().mockResolvedValue([]),
  };
}

describe("plaintextTransport encoding & decoding", () => {
  it("round-trips UTF-8, emojis, CJK, and multiline text via encodeMessagePayload/decodeMessagePayload", () => {
    const sample = "Hello 👋 世界\nLine 2 — café €";
    const encoded = encodePlaintextBody(sample);
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(decodePlaintextBody(encoded)).toEqual({
      text: sample,
      decodeFailed: false,
    });
  });

  it("returns fallback text on invalid base64, invalid UTF-8, malformed JSON, or invalid payload", () => {
    expect(decodePlaintextBody("")).toEqual({
      text: UNDISPLAYABLE_MESSAGE_TEXT,
      decodeFailed: true,
    });
    expect(decodePlaintextBody("not-base64!!!")).toEqual({
      text: UNDISPLAYABLE_MESSAGE_TEXT,
      decodeFailed: true,
    });
    // Invalid UTF-8 byte sequence 0xFF 0xFE -> base64 "//4="
    expect(decodePlaintextBody("//4=")).toEqual({
      text: UNDISPLAYABLE_MESSAGE_TEXT,
      decodeFailed: true,
    });
    // Valid UTF-8 JSON but invalid MessagePayload
    expect(decodePlaintextBody(btoa(JSON.stringify({ type: "UNKNOWN", x: 1 })))).toEqual({
      text: UNDISPLAYABLE_MESSAGE_TEXT,
      decodeFailed: true,
    });
    // Valid TEXT payload with extra property
    expect(decodePlaintextBody(btoa(JSON.stringify({ type: "TEXT", text: "hi", extra: true })))).toEqual({
      text: UNDISPLAYABLE_MESSAGE_TEXT,
      decodeFailed: true,
    });
  });
});

describe("createPlaintextTransport", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it("disables sending while disconnected, preserves drafts, and clears draft only on successful WS submit", () => {
    const api = createApiMock();
    const sentFrames: ClientFrame[] = [];
    let idCounter = 0;

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
      api,
      newId: () => `10000000-0000-4000-8000-00000000000${++idCounter}`,
    });

    transport.setDraft(CONV_1, "Draft message");
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("Draft message");

    const disconnectedRes = transport.sendMessage(CONV_1, "Draft message");
    expect(disconnectedRes.ok).toBe(false);
    expect(sentFrames).toHaveLength(0);
    // Draft must remain preserved
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("Draft message");

    transport.handleConnectionStatus("authenticated");

    // Whitespace-only or over-limit text fails validation and keeps draft
    expect(transport.sendMessage(CONV_1, "   ").ok).toBe(false);
    expect(transport.sendMessage(CONV_1, "x".repeat(MAX_TEXT_CHARS + 1)).ok).toBe(false);
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("Draft message");

    const okRes = transport.sendMessage(CONV_1, "Draft message");
    expect(okRes).toEqual({
      ok: true,
      clientMsgId: "10000000-0000-4000-8000-000000000001",
    });
    expect(sentFrames).toHaveLength(1);
    const frame = sentFrames[0] as ClientMessageFrame;
    expect(frame.type).toBe("MESSAGE");
    expect(frame.ctype).toBe(1);
    expect(decodePlaintextBody(frame.body)).toEqual({
      text: "Draft message",
      decodeFailed: false,
    });
    expect(transport.getSnapshot().drafts[CONV_1]).toBeUndefined();

    const msg = transport.getSnapshot().timelines[CONV_1].messages[0];
    expect(msg.status).toBe("SENDING");
    expect(msg.localKey).toBe("10000000-0000-4000-8000-000000000001");
    transport.dispose();
  });

  it("reconciles ACK (SENT/QUEUED) in place and preserves localKey", () => {
    const api = createApiMock();
    let seq = 0;
    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
      newId: () => `10000000-0000-4000-8000-00000000000${++seq}`,
    });

    transport.handleConnectionStatus("authenticated");
    const sent = transport.sendMessage(CONV_1, "Hello ACK");
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: sent.clientMsgId,
      message_id: MSG_1,
      status: "QUEUED",
      created_at: "2026-12-10T11:00:00Z",
    });

    const messages = transport.getSnapshot().timelines[CONV_1].messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      localKey: sent.clientMsgId,
      id: MSG_1,
      clientMsgId: sent.clientMsgId,
      status: "QUEUED",
      createdAt: "2026-12-10T11:00:00Z",
    });
    transport.dispose();
  });

  it("handles MESSAGE arriving before ACK without heuristic text/FIFO matching and coalesces into one bubble", () => {
    const api = createApiMock();
    let seq = 0;
    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
      newId: () => `10000000-0000-4000-8000-00000000000${++seq}`,
    });

    transport.handleConnectionStatus("authenticated");
    const first = transport.sendMessage(CONV_1, "ping");
    const second = transport.sendMessage(CONV_1, "ping");
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    // Server delivers MESSAGE for the SECOND message first (identical text!)
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: ALICE_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("ping"),
      created_at: "2026-12-10T11:00:02Z",
    });

    // Must not heuristically merge into `first`! Separate server entry exists temporarily.
    expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(3);

    // Duplicate MESSAGE with same message_id does not add a 4th entry.
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: ALICE_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("ping"),
      created_at: "2026-12-10T11:00:02Z",
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(3);

    // Now ACK arrives for `second` -> coalesces `second` + MSG_2 preserving `second`'s localKey!
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: second.clientMsgId,
      message_id: MSG_2,
      status: "SENT",
      created_at: "2026-12-10T11:00:02Z",
    });

    let timeline = transport.getSnapshot().timelines[CONV_1].messages;
    expect(timeline).toHaveLength(2);
    const secondMerged = timeline.find((m) => m.clientMsgId === second.clientMsgId);
    expect(secondMerged).toMatchObject({
      localKey: second.clientMsgId,
      id: MSG_2,
      status: "SENT",
    });

    // And `first` is still its own bubble awaiting its own ACK!
    const firstStillPending = timeline.find((m) => m.clientMsgId === first.clientMsgId);
    expect(firstStillPending?.id).toBeNull();
    expect(firstStillPending?.status).toBe("SENDING");

    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: first.clientMsgId,
      message_id: MSG_1,
      status: "SENT",
      created_at: "2026-12-10T11:00:01Z",
    });

    timeline = transport.getSnapshot().timelines[CONV_1].messages;
    expect(timeline).toHaveLength(2);
    expect(timeline.map((m) => m.id)).toEqual([MSG_1, MSG_2]);
    transport.dispose();
  });

  it("reconciles history arriving before ACK and never marks confirmed messages FAILED on disconnect", async () => {
    const api = createApiMock();
    const clientMsgId = "10000000-0000-4000-8000-000000000001";
    api.fetchMessages.mockResolvedValue([
      makeHistoryMessage({
        id: MSG_1,
        senderId: ALICE_ID,
        clientMsgId,
        text: "via history",
        status: "SENT",
        createdAt: "2026-12-10T11:00:00.000000Z",
      }),
    ]);

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
      newId: () => clientMsgId,
    });

    transport.handleConnectionStatus("authenticated");
    transport.sendMessage(CONV_1, "via history");

    // History arrives while ACK is still pending
    await transport.retryLoadMessages(CONV_1);

    let messages = transport.getSnapshot().timelines[CONV_1].messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      localKey: clientMsgId,
      id: MSG_1,
      status: "SENT",
    });

    // Connection drops before ACK: already-confirmed bubble must stay SENT (not FAILED)
    transport.handleConnectionStatus("reconnecting");
    messages = transport.getSnapshot().timelines[CONV_1].messages;
    expect(messages[0].status).toBe("SENT");

    // Late ACK arrives idempotently
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: clientMsgId,
      message_id: MSG_1,
      status: "SENT",
      created_at: "2026-12-10T11:00:00.000000Z",
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(1);
    transport.dispose();
  });

  it("handles all 4 failure modes, late ACK recovery, rate_limited message, and retry reusing client_msg_id", () => {
    vi.useFakeTimers();
    const api = createApiMock();
    let shouldThrow = false;
    const sentFrames: ClientMessageFrame[] = [];
    let seq = 0;

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: (frame) => {
        if (shouldThrow) {
          throw new Error("Socket write failed");
        }
        sentFrames.push(frame as ClientMessageFrame);
      },
      api,
      newId: () => `10000000-0000-4000-8000-00000000000${++seq}`,
    });

    transport.handleConnectionStatus("authenticated");

    // 1. ERROR frame (rate_limited)
    const r1 = transport.sendMessage(CONV_1, "Msg 1");
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    transport.handleServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      client_msg_id: r1.clientMsgId,
    });
    let m1 = transport.getSnapshot().timelines[CONV_1].messages[0];
    expect(m1.status).toBe("FAILED");
    expect(m1.errorMessage).toMatch(/wait a few seconds/i);

    // 2. Retry reuses exact same client_msg_id and succeeds on ACK
    const retryRes = transport.retryMessage(CONV_1, r1.clientMsgId);
    expect(retryRes).toEqual({ ok: true, clientMsgId: r1.clientMsgId });
    expect(sentFrames[sentFrames.length - 1].client_msg_id).toBe(r1.clientMsgId);
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: r1.clientMsgId,
      message_id: MSG_1,
      status: "SENT",
      created_at: "2026-12-10T11:00:01Z",
    });
    m1 = transport.getSnapshot().timelines[CONV_1].messages[0];
    expect(m1.status).toBe("SENT");

    // 3. send() throws -> marks bubble FAILED and preserves draft
    transport.setDraft(CONV_1, "Throw test");
    shouldThrow = true;
    const r2 = transport.sendMessage(CONV_1, "Throw test");
    expect(r2.ok).toBe(false);
    expect(transport.getSnapshot().drafts[CONV_1]).toBe("Throw test");
    const m2 = transport.getSnapshot().timelines[CONV_1].messages[1];
    expect(m2.status).toBe("FAILED");
    shouldThrow = false;

    // Retry m2 and succeed
    expect(transport.retryMessage(CONV_1, m2.clientMsgId!).ok).toBe(true);
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: m2.clientMsgId!,
      message_id: MSG_2,
      status: "SENT",
      created_at: "2026-12-10T11:00:02Z",
    });

    // 4. 10-second ACK timeout -> FAILED, then late ACK recovers original bubble
    const r3 = transport.sendMessage(CONV_1, "Timeout test");
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;

    vi.advanceTimersByTime(DEFAULT_ACK_TIMEOUT_MS - 1);
    expect(
      transport.getSnapshot().timelines[CONV_1].messages.find((m) => m.clientMsgId === r3.clientMsgId)
        ?.status,
    ).toBe("SENDING");

    vi.advanceTimersByTime(1);
    expect(
      transport.getSnapshot().timelines[CONV_1].messages.find((m) => m.clientMsgId === r3.clientMsgId)
        ?.status,
    ).toBe("FAILED");

    // Late ACK recovers bubble in place
    transport.handleServerFrame({
      v: 1,
      type: "ACK",
      client_msg_id: r3.clientMsgId,
      message_id: MSG_3,
      status: "QUEUED",
      created_at: "2026-12-10T11:00:03Z",
    });
    const m3 = transport
      .getSnapshot()
      .timelines[CONV_1].messages.find((m) => m.clientMsgId === r3.clientMsgId);
    expect(m3).toMatchObject({
      localKey: r3.clientMsgId,
      id: MSG_3,
      status: "QUEUED",
      errorMessage: undefined,
    });

    // 5. Socket closes before ACK -> pending SENDING fails while m1/m2/m3 stay confirmed
    const r4 = transport.sendMessage(CONV_1, "Disconnect test");
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;

    transport.handleConnectionStatus("reconnecting");
    const msgs = transport.getSnapshot().timelines[CONV_1].messages;
    expect(msgs.find((m) => m.clientMsgId === r4.clientMsgId)?.status).toBe("FAILED");
    expect(msgs.find((m) => m.id === MSG_1)?.status).toBe("SENT");
    expect(msgs.find((m) => m.id === MSG_2)?.status).toBe("SENT");
    expect(msgs.find((m) => m.id === MSG_3)?.status).toBe("QUEUED");

    transport.dispose();
  });

  it("refetches conversations on unknown conversation MESSAGE, reconciles on reconnect, and paginates older history", async () => {
    const api = createApiMock();
    api.fetchMessages
      .mockResolvedValueOnce([
        makeHistoryMessage({
          id: MSG_2,
          text: "Newer",
          createdAt: "2026-12-10T10:02:00.000000Z",
        }),
        makeHistoryMessage({
          id: MSG_1,
          text: "Older",
          createdAt: "2026-12-10T10:01:00.000000Z",
        }),
      ])
      .mockResolvedValueOnce([
        makeHistoryMessage({
          id: MSG_3,
          text: "Oldest",
          createdAt: "2026-12-10T10:00:00.000000Z",
        }),
      ])
      .mockResolvedValue([]);

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
      pageSize: 2,
    });

    // Connect -> triggers initial refreshConversations
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(api.listConversations).toHaveBeenCalledTimes(1);
    });

    // Open CONV_1 -> loads initial page & clears unread
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(2);
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages.map((m) => m.text)).toEqual([
      "Older",
      "Newer",
    ]);
    expect(transport.getSnapshot().timelines[CONV_1].hasMoreOlder).toBe(true);

    // Load older page with before = oldest server message id (MSG_1)
    await transport.loadOlderMessages(CONV_1);
    expect(api.fetchMessages).toHaveBeenNthCalledWith(2, CONV_1, {
      before: MSG_1,
      limit: 2,
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages.map((m) => m.text)).toEqual([
      "Oldest",
      "Older",
      "Newer",
    ]);
    expect(transport.getSnapshot().timelines[CONV_1].hasMoreOlder).toBe(false);

    // Unknown conversation MESSAGE triggers conversation refetch
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: "99999999-9999-4999-8999-999999999999",
      conversation_id: CONV_2,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Brand new chat"),
      created_at: "2026-12-10T10:05:00Z",
    });
    expect(api.listConversations).toHaveBeenCalledTimes(2);

    // Reconnect re-fetches conversation list and active conversation
    transport.handleConnectionStatus("reconnecting");
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(api.listConversations).toHaveBeenCalledTimes(3);
      expect(api.fetchMessages).toHaveBeenCalledTimes(3);
    });

    transport.dispose();
  });

  it("increments unread count only once when the same incoming MESSAGE frame is delivered twice, and increments for genuinely new messages", async () => {
    const api = createApiMock();
    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });
    expect(transport.getSnapshot().conversations[0].unreadCount).toBe(0);

    const incomingFrame = {
      v: 1 as const,
      type: "MESSAGE" as const,
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1 as const,
      body: encodePlaintextBody("Hello once"),
      created_at: "2026-12-10T10:05:00Z",
    };

    // First delivery -> inserts message and increments unreadCount to 1
    transport.handleServerFrame(incomingFrame);
    expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(1);
    expect(transport.getSnapshot().conversations[0].unreadCount).toBe(1);
    expect(transport.getSnapshot().conversations[0].lastMessageAt).toBe("2026-12-10T10:05:00Z");

    // Duplicate delivery with same message_id -> deduplicates without incrementing unreadCount
    transport.handleServerFrame(incomingFrame);
    expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(1);
    expect(transport.getSnapshot().conversations[0].unreadCount).toBe(1);

    // Genuinely new incoming message -> increments unreadCount to 2 and updates activity timestamp
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Second message"),
      created_at: "2026-12-10T10:06:00Z",
    });
    expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(2);
    expect(transport.getSnapshot().conversations[0].unreadCount).toBe(2);
    expect(transport.getSnapshot().conversations[0].lastMessageAt).toBe("2026-12-10T10:06:00Z");

    transport.dispose();
  });

  it("refreshes unknown conversation with peer and latest-message info, counts unread once, and ignores duplicates before and after refresh", async () => {
    const CAROL_ID = "99999999-9999-4999-8999-999999999991";
    const api = createApiMock();

    let resolveRefresh!: (value: ConversationApiRecord[]) => void;
    const refreshDeferred = new Promise<ConversationApiRecord[]>((resolve) => {
      resolveRefresh = resolve;
    });

    api.listConversations
      .mockResolvedValueOnce([makeConversation(CONV_1, "2026-12-10T09:00:00.000000Z", 0)])
      .mockImplementation(() => refreshDeferred);

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    const unknownMsg = {
      v: 1 as const,
      type: "MESSAGE" as const,
      message_id: MSG_1,
      conversation_id: CONV_2,
      sender_id: CAROL_ID,
      version_no: 1,
      ctype: 1 as const,
      body: encodePlaintextBody("Hi from Carol"),
      created_at: "2026-12-10T10:15:00Z",
    };

    // 1. Incoming MESSAGE for unknown CONV_2 triggers refreshConversations
    transport.handleServerFrame(unknownMsg);
    expect(api.listConversations).toHaveBeenCalledTimes(2);
    expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(1);

    // 2. Duplicate delivery while refreshConversations is still in-flight must NOT double-count unread
    transport.handleServerFrame(unknownMsg);
    expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(1);

    // Resolve refreshConversations with Carol's peer info (backend returns stale unreadCount: 9)
    resolveRefresh([
      makeConversation(CONV_1, "2026-12-10T09:00:00.000000Z", 5),
      {
        id: CONV_2,
        peer: {
          user_id: CAROL_ID,
          username: "carol",
          display_name: "Carol",
          created_at: "2026-12-01T00:00:00.000000Z",
        },
        createdAt: "2026-12-10T10:15:00.000000Z",
        lastMessageAt: null,
        unreadCount: 9,
      },
    ]);

    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });

    // Backend unreadCount (5 on CONV_1, 9 on CONV_2) is ignored; CONV_2 shows 1 from local pending increment
    const [firstConv, secondConv] = transport.getSnapshot().conversations;
    expect(secondConv).toMatchObject({
      id: CONV_1,
      unreadCount: 0,
    });
    expect(firstConv).toMatchObject({
      id: CONV_2,
      peer: {
        user_id: CAROL_ID,
        username: "carol",
        display_name: "Carol",
      },
      lastMessageAt: "2026-12-10T10:15:00Z",
      unreadCount: 1,
    });

    // 3. Duplicate delivery after refresh also keeps 1 message and unreadCount === 1
    transport.handleServerFrame(unknownMsg);
    expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(1);
    expect(transport.getSnapshot().conversations[0].unreadCount).toBe(1);

    // 4. Genuinely new message in CONV_2 increments unreadCount to 2 and updates lastMessageAt
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_2,
      sender_id: CAROL_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Follow-up"),
      created_at: "2026-12-10T10:16:00Z",
    });
    expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(2);
    expect(transport.getSnapshot().conversations[0].unreadCount).toBe(2);
    expect(transport.getSnapshot().conversations[0].lastMessageAt).toBe("2026-12-10T10:16:00Z");

    transport.dispose();
  });

  it("ignores backend unread_count, persists unread counts per user in localStorage across reloads, and clears on open", async () => {
    const api = createApiMock();
    // Backend consistently reports unreadCount: 42 (must be ignored by frontend)
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, "2026-12-10T10:00:00.000000Z", 42),
    ]);

    const t1 = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });

    t1.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(t1.getSnapshot().conversations).toHaveLength(1);
    });
    expect(t1.getSnapshot().conversations[0].unreadCount).toBe(0);

    // Receive 2 genuinely new messages while CONV_1 is closed
    t1.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_1,
      conversation_id: CONV_1,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Unread 1"),
      created_at: "2026-12-10T10:01:00Z",
    });
    t1.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_2,
      conversation_id: CONV_1,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Unread 2"),
      created_at: "2026-12-10T10:02:00Z",
    });
    expect(t1.getSnapshot().conversations[0].unreadCount).toBe(2);
    t1.dispose();

    // Reload for Alice -> restores local unreadCount: 2 (still ignoring backend's 42)
    const tAliceReload = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });
    tAliceReload.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tAliceReload.getSnapshot().conversations).toHaveLength(1);
    });
    expect(tAliceReload.getSnapshot().conversations[0].unreadCount).toBe(2);

    // Different user (Bob) has isolated unread state (0, ignoring backend's 42)
    const tBob = createPlaintextTransport({
      userId: BOB_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });
    tBob.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tBob.getSnapshot().conversations).toHaveLength(1);
    });
    expect(tBob.getSnapshot().conversations[0].unreadCount).toBe(0);
    tBob.dispose();

    // Alice opens CONV_1 -> clears unreadCount to 0 and persists across another reload
    tAliceReload.setActiveConversation(CONV_1);
    expect(tAliceReload.getSnapshot().conversations[0].unreadCount).toBe(0);
    tAliceReload.dispose();

    const tAliceAfterRead = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });
    tAliceAfterRead.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(tAliceAfterRead.getSnapshot().conversations).toHaveLength(1);
    });
    expect(tAliceAfterRead.getSnapshot().conversations[0].unreadCount).toBe(0);
    tAliceAfterRead.dispose();
  });

  it("uses createChatApi(authFetch) by default when no custom api is injected", async () => {
    const authFetch = vi.fn(async (path: string) => {
      if (path === "/conversations") {
        return new Response(
          JSON.stringify([
            {
              id: CONV_1,
              peer: {
                user_id: BOB_ID,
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
      throw new Error(`Unexpected path ${path}`);
    });

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch,
      sendFrame: vi.fn(),
    });

    await transport.refreshConversations();
    expect(authFetch).toHaveBeenCalledWith("/conversations", {
      method: "GET",
      signal: undefined,
    });
    expect(transport.getSnapshot().conversations).toHaveLength(1);
    expect(transport.getSnapshot().conversations[0].peer.username).toBe("bob");
    transport.dispose();
  });
});
