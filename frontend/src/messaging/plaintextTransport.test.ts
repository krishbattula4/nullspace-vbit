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

  it("Test A: fetches initial history via GET /conversations/:id/messages even if a live MESSAGE frame arrived first, computes hasMoreOlder, and deduplicates", async () => {
    const MSG_0 = "44444444-4444-4444-8444-444444444440";
    const historyPayloads = {
      initial: [
        {
          id: MSG_2,
          conversation_id: CONV_1,
          sender_id: BOB_ID,
          client_msg_id: null,
          status: "SENT",
          current_version: 1,
          created_at: "2026-12-10T10:02:00.000000Z",
          delivered_at: null,
          read_at: null,
          versions: [
            {
              id: VER_1,
              message_id: MSG_2,
              version_no: 1,
              ctype: 1,
              ciphertext: encodePlaintextBody("Offline msg 2"),
              action: "CREATE",
              actor_id: BOB_ID,
              created_at: "2026-12-10T10:02:00.000000Z",
              erased_at: null,
            },
          ],
        },
        {
          id: MSG_1,
          conversation_id: CONV_1,
          sender_id: BOB_ID,
          client_msg_id: null,
          status: "SENT",
          current_version: 1,
          created_at: "2026-12-10T10:01:00.000000Z",
          delivered_at: null,
          read_at: null,
          versions: [
            {
              id: "88888888-8888-4888-8888-888888888887",
              message_id: MSG_1,
              version_no: 1,
              ctype: 1,
              ciphertext: encodePlaintextBody("Offline msg 1"),
              action: "CREATE",
              actor_id: BOB_ID,
              created_at: "2026-12-10T10:01:00.000000Z",
              erased_at: null,
            },
          ],
        },
      ],
      older: [
        {
          id: MSG_0,
          conversation_id: CONV_1,
          sender_id: BOB_ID,
          client_msg_id: null,
          status: "SENT",
          current_version: 1,
          created_at: "2026-12-10T10:00:00.000000Z",
          delivered_at: null,
          read_at: null,
          versions: [
            {
              id: "88888888-8888-4888-8888-888888888886",
              message_id: MSG_0,
              version_no: 1,
              ctype: 1,
              ciphertext: encodePlaintextBody("Oldest msg 0"),
              action: "CREATE",
              actor_id: BOB_ID,
              created_at: "2026-12-10T10:00:00.000000Z",
              erased_at: null,
            },
          ],
        },
      ],
    };

    const fetchedPaths: string[] = [];
    const authFetch = vi.fn(async (path: string) => {
      fetchedPaths.push(path);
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
              last_message_at: "2026-12-10T10:02:00Z",
              unread_count: 2,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === `/conversations/${CONV_1}/messages?limit=2`) {
        // Also include MSG_3 in REST response to prove deduplication with live MSG_3
        return new Response(
          JSON.stringify([
            {
              id: MSG_3,
              conversation_id: CONV_1,
              sender_id: BOB_ID,
              client_msg_id: null,
              status: "SENT",
              current_version: 1,
              created_at: "2026-12-10T10:03:00.000000Z",
              delivered_at: null,
              read_at: null,
              versions: [
                {
                  id: "88888888-8888-4888-8888-888888888889",
                  message_id: MSG_3,
                  version_no: 1,
                  ctype: 1,
                  ciphertext: encodePlaintextBody("Live msg 3"),
                  action: "CREATE",
                  actor_id: BOB_ID,
                  created_at: "2026-12-10T10:03:00.000000Z",
                  erased_at: null,
                },
              ],
            },
            ...historyPayloads.initial.slice(0, 1),
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === `/conversations/${CONV_1}/messages?limit=2&before=${MSG_2}`) {
        return new Response(JSON.stringify([historyPayloads.initial[1]]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected path ${path}`);
    });

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch,
      sendFrame: vi.fn(),
      pageSize: 2,
    });

    // User B logs in and remains on /chat (no active conversation)
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(1);
    });

    // User A sends B a live message while B hasn't opened CONV_1 yet
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_3,
      conversation_id: CONV_1,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Live msg 3"),
      created_at: "2026-12-10T10:03:00Z",
    });

    expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(1);

    // User B opens CONV_1 -> must call GET /conversations/:id/messages
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(
        fetchedPaths.some((p) => p.startsWith(`/conversations/${CONV_1}/messages`)),
      ).toBe(true);
    });

    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1].messages).toHaveLength(2);
    });

    // Both historical MSG_2 and live MSG_3 appear chronologically without duplicates
    expect(
      transport.getSnapshot().timelines[CONV_1].messages.map((m) => [m.id, m.text]),
    ).toEqual([
      [MSG_2, "Offline msg 2"],
      [MSG_3, "Live msg 3"],
    ]);
    // hasMoreOlder was calculated from the first successful history response (2 >= pageSize 2)
    expect(transport.getSnapshot().timelines[CONV_1].hasMoreOlder).toBe(true);

    // Pagination continues to load older history cleanly
    await transport.loadOlderMessages(CONV_1);
    expect(
      transport.getSnapshot().timelines[CONV_1].messages.map((m) => [m.id, m.text]),
    ).toEqual([
      [MSG_1, "Offline msg 1"],
      [MSG_2, "Offline msg 2"],
      [MSG_3, "Live msg 3"],
    ]);
    expect(transport.getSnapshot().timelines[CONV_1].hasMoreOlder).toBe(false);
    transport.dispose();
  });

  it("Test B: marks inactive conversations as needing refresh on reconnect and refetches missed messages when opened", async () => {
    const MSG_CONV1 = "99999999-9999-4999-8999-999999999991";
    const api = createApiMock();
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, "2026-12-10T10:00:00.000000Z"),
      makeConversation(CONV_2, "2026-12-10T10:00:00.000000Z"),
    ]);

    let conv2MissedDelivered = false;
    api.fetchMessages.mockImplementation(async (convId) => {
      if (convId === CONV_1) {
        return [
          makeHistoryMessage({
            id: MSG_CONV1,
            conversationId: CONV_1,
            text: "Conv 1 initial",
            createdAt: "2026-12-10T10:00:00.000000Z",
          }),
        ];
      }
      if (convId === CONV_2) {
        const base = [
          makeHistoryMessage({
            id: MSG_1,
            conversationId: CONV_2,
            text: "Conv 2 initial",
            createdAt: "2026-12-10T10:00:00.000000Z",
          }),
        ];
        if (conv2MissedDelivered) {
          return [
            makeHistoryMessage({
              id: MSG_2,
              conversationId: CONV_2,
              text: "Conv 2 missed while disconnected",
              createdAt: "2026-12-10T10:05:00.000000Z",
            }),
            ...base,
          ];
        }
        return base;
      }
      return [];
    });

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });

    // Open CONV_2 first so its initial history is loaded
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2]?.messages).toHaveLength(1);
    });

    // Switch to CONV_1 (CONV_2 is now inactive)
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    // Disconnect; while disconnected, a message is sent to inactive CONV_2
    transport.handleConnectionStatus("reconnecting");
    conv2MissedDelivered = true;

    // Reconnect while CONV_1 is active
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(api.fetchMessages).toHaveBeenCalledWith(CONV_1, { limit: 50 });
    });

    const conv2CallsBeforeOpen = api.fetchMessages.mock.calls.filter(
      ([id]) => id === CONV_2,
    ).length;
    expect(conv2CallsBeforeOpen).toBe(1);

    // Now user opens CONV_2 -> history must be refetched and missed message must appear with no duplicates
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(
        api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2).length,
      ).toBe(2);
    });

    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(2);
    });

    expect(
      transport.getSnapshot().timelines[CONV_2].messages.map((m) => [m.id, m.text]),
    ).toEqual([
      [MSG_1, "Conv 2 initial"],
      [MSG_2, "Conv 2 missed while disconnected"],
    ]);
    transport.dispose();
  });

  it("backfills all missed pages when an inactive conversation misses >50 messages while disconnected, preserving order, deduplication, and pagination", async () => {
    const makeMsgUuid = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const makeTs = (n: number) => {
      const totalSeconds = n;
      const mins = Math.floor(totalSeconds / 60);
      const secs = totalSeconds % 60;
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      return `2026-12-10T${String(10 + hrs).padStart(2, "0")}:${String(remMins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.000000Z`;
    };

    const serverConv2Messages: ServerHistoryMessage[] = [];
    for (let i = 1; i <= 55; i++) {
      serverConv2Messages.push(
        makeHistoryMessage({
          id: makeMsgUuid(i),
          conversationId: CONV_2,
          text: `Msg ${i}`,
          createdAt: makeTs(i),
        }),
      );
    }

    const conv1MsgId = makeMsgUuid(9001);
    const api = createApiMock();
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, makeTs(1)),
      makeConversation(CONV_2, makeTs(55)),
    ]);

    api.fetchMessages.mockImplementation(async (convId, opts) => {
      const limit = opts?.limit ?? 50;
      if (convId === CONV_1) {
        return [
          makeHistoryMessage({
            id: conv1MsgId,
            conversationId: CONV_1,
            text: "Conv 1 msg",
            createdAt: makeTs(1),
          }),
        ];
      }
      if (convId === CONV_2) {
        const desc = [...serverConv2Messages].reverse();
        const startIdx = opts?.before
          ? desc.findIndex((m) => m.id === opts.before) + 1
          : 0;
        if (opts?.before && startIdx === 0) {
          throw new Error(`Unknown cursor ${opts.before}`);
        }
        return desc.slice(startIdx, startIdx + limit);
      }
      return [];
    });

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });

    // Open CONV_2 initially -> loads newest 50 (Msg 6..Msg 55), leaving Msg 1..5 older
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2]?.messages).toHaveLength(50);
    });
    expect(transport.getSnapshot().timelines[CONV_2].hasMoreOlder).toBe(true);

    // Switch to CONV_1 (CONV_2 is now inactive)
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    // Disconnect; while disconnected, 115 messages (Msg 56..Msg 170) arrive in CONV_2
    transport.handleConnectionStatus("reconnecting");
    for (let i = 56; i <= 170; i++) {
      serverConv2Messages.push(
        makeHistoryMessage({
          id: makeMsgUuid(i),
          conversationId: CONV_2,
          text: `Msg ${i}`,
          createdAt: makeTs(i),
        }),
      );
    }

    // Reconnect while CONV_1 is active
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(api.fetchMessages).toHaveBeenCalledWith(CONV_1, { limit: 50 });
    });

    // Inactive CONV_2 must not be refetched yet
    expect(api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2)).toHaveLength(1);

    // A live frame Msg 171 arrives for inactive CONV_2 after reconnect before it is opened
    const msg171 = makeHistoryMessage({
      id: makeMsgUuid(171),
      conversationId: CONV_2,
      text: "Msg 171",
      createdAt: makeTs(171),
    });
    serverConv2Messages.push(msg171);
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: msg171.id,
      conversation_id: CONV_2,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Msg 171"),
      created_at: msg171.createdAt,
    });

    // Open inactive CONV_2 -> fetches 3 pages (171..122, 121..72, 71..22) and stops on overlap with cached 6..55
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(166);
    });

    const conv2CallsAfterOpen = api.fetchMessages.mock.calls.filter(
      ([id]) => id === CONV_2,
    );
    expect(conv2CallsAfterOpen).toHaveLength(4);
    expect(conv2CallsAfterOpen[1]).toEqual([CONV_2, { limit: 50 }]);
    expect(conv2CallsAfterOpen[2]).toEqual([CONV_2, { before: makeMsgUuid(122), limit: 50 }]);
    expect(conv2CallsAfterOpen[3]).toEqual([CONV_2, { before: makeMsgUuid(72), limit: 50 }]);

    // Verify all missed messages (including Msg 56..121 older than newest 50) appear in chronological order with no duplicates
    const msgs = transport.getSnapshot().timelines[CONV_2].messages;
    const ids = msgs.map((m) => m.id);
    expect(new Set(ids).size).toBe(166);
    expect(msgs.map((m) => m.text)).toEqual(
      Array.from({ length: 166 }, (_, idx) => `Msg ${idx + 6}`),
    );
    expect(transport.getSnapshot().timelines[CONV_2].hasMoreOlder).toBe(true);

    // Existing pagination still loads Msg 1..5 cleanly
    await transport.loadOlderMessages(CONV_2);
    expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(171);
    expect(transport.getSnapshot().timelines[CONV_2].messages.map((m) => m.text)).toEqual(
      Array.from({ length: 171 }, (_, idx) => `Msg ${idx + 1}`),
    );
    expect(transport.getSnapshot().timelines[CONV_2].hasMoreOlder).toBe(false);

    // Switching away and back without disconnect does not trigger unnecessary repeated requests
    const callsBeforeSwitch = api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2).length;
    transport.setActiveConversation(CONV_1);
    transport.setActiveConversation(CONV_2);
    await Promise.resolve();
    expect(api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2)).toHaveLength(
      callsBeforeSwitch,
    );

    transport.dispose();
  });

  it("stops backfill when matching cached client_msg_id, coalesces optimistic messages, and retries cleanly after a failed page", async () => {
    const makeMsgUuid = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const makeTs = (n: number) =>
      `2026-12-10T10:00:${String(n).padStart(2, "0")}.000000Z`;
    const optimisticClientId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    const serverConv2Messages: ServerHistoryMessage[] = [
      makeHistoryMessage({
        id: makeMsgUuid(1),
        conversationId: CONV_2,
        text: "Msg 1",
        createdAt: makeTs(1),
      }),
      makeHistoryMessage({
        id: makeMsgUuid(2),
        conversationId: CONV_2,
        text: "Msg 2",
        createdAt: makeTs(2),
      }),
    ];

    let failSecondPage = true;
    const api = createApiMock();
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, makeTs(1)),
      makeConversation(CONV_2, makeTs(2)),
    ]);

    api.fetchMessages.mockImplementation(async (convId, opts) => {
      const limit = opts?.limit ?? 3;
      if (convId === CONV_1) {
        return [
          makeHistoryMessage({
            id: makeMsgUuid(900),
            conversationId: CONV_1,
            text: "Conv 1",
            createdAt: makeTs(1),
          }),
        ];
      }
      if (convId === CONV_2) {
        if (opts?.before && failSecondPage) {
          throw new Error("Temporary network failure");
        }
        const desc = [...serverConv2Messages].reverse();
        const startIdx = opts?.before
          ? desc.findIndex((m) => m.id === opts.before) + 1
          : 0;
        return desc.slice(startIdx, startIdx + limit);
      }
      return [];
    });

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
      pageSize: 3,
      newId: () => optimisticClientId,
    });

    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });

    // Load CONV_2 initial (Msg 1..2, pageSize=3 -> beginning of history)
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2]?.messages).toHaveLength(2);
    });

    // Send optimistic message before ACK arrives; disconnect marks it FAILED locally
    const sent = transport.sendMessage(CONV_2, "Optimistic Msg 3");
    expect(sent.ok).toBe(true);
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    transport.handleConnectionStatus("reconnecting");
    expect(
      transport
        .getSnapshot()
        .timelines[CONV_2].messages.find((m) => m.clientMsgId === optimisticClientId)?.status,
    ).toBe("FAILED");

    // Server actually persisted Msg 3 (with clientMsgId) plus 4 newer messages (Msg 4..7)
    serverConv2Messages.push(
      makeHistoryMessage({
        id: makeMsgUuid(3),
        conversationId: CONV_2,
        senderId: ALICE_ID,
        clientMsgId: optimisticClientId,
        text: "Optimistic Msg 3",
        createdAt: makeTs(3),
      }),
    );
    for (let i = 4; i <= 7; i++) {
      serverConv2Messages.push(
        makeHistoryMessage({
          id: makeMsgUuid(i),
          conversationId: CONV_2,
          text: `Msg ${i}`,
          createdAt: makeTs(i),
        }),
      );
    }

    // Reconnect while CONV_1 is active
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(api.fetchMessages).toHaveBeenCalledWith(CONV_1, { limit: 3 });
    });

    // Open CONV_2: Page 1 (7..5) succeeds, Page 2 fails -> must NOT mark refreshed or leave partial gap
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2].error).toBe("Temporary network failure");
    });
    expect(transport.getSnapshot().timelines[CONV_2].isLoadingInitial).toBe(false);
    expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(3);

    // Reopen CONV_2 (or retry) after failure -> still marked needing refresh, fetches Page 1 (7..5) & Page 2 (4..2, stops via overlap)
    failSecondPage = false;
    transport.setActiveConversation(CONV_1);
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(7);
    });

    const timelineMsgs = transport.getSnapshot().timelines[CONV_2].messages;
    expect(timelineMsgs.map((m) => m.id)).toEqual(
      Array.from({ length: 7 }, (_, idx) => makeMsgUuid(idx + 1)),
    );
    const reconciledOptimistic = timelineMsgs.find((m) => m.clientMsgId === optimisticClientId);
    expect(reconciledOptimistic).toMatchObject({
      localKey: optimisticClientId,
      id: makeMsgUuid(3),
      status: "SENT",
      errorCode: undefined,
      errorMessage: undefined,
    });
    expect(transport.getSnapshot().timelines[CONV_2].error).toBeNull();

    // Switching away and back now makes no repeated request because refresh completed
    const callsAfterSuccess = api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2).length;
    transport.setActiveConversation(CONV_1);
    transport.setActiveConversation(CONV_2);
    await Promise.resolve();
    expect(api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2)).toHaveLength(
      callsAfterSuccess,
    );

    transport.dispose();
  });

  it("backfills missed >50-message gap for an unopened conversation when a live message arrived between two reconnects", async () => {
    const makeMsgUuid = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const makeTs = (n: number) => {
      const mins = Math.floor(n / 60);
      const secs = n % 60;
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      return `2026-12-10T${String(10 + hrs).padStart(2, "0")}:${String(remMins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.000000Z`;
    };

    const serverConv2Messages: ServerHistoryMessage[] = [];
    for (let i = 1; i <= 5; i++) {
      serverConv2Messages.push(
        makeHistoryMessage({
          id: makeMsgUuid(i),
          conversationId: CONV_2,
          text: `Msg ${i}`,
          createdAt: makeTs(i),
        }),
      );
    }

    const api = createApiMock();
    api.listConversations.mockResolvedValue([
      makeConversation(CONV_1, makeTs(1)),
      makeConversation(CONV_2, makeTs(5)),
    ]);

    api.fetchMessages.mockImplementation(async (convId, opts) => {
      const limit = opts?.limit ?? 50;
      if (convId === CONV_1) {
        return [
          makeHistoryMessage({
            id: makeMsgUuid(9001),
            conversationId: CONV_1,
            text: "Conv 1 msg",
            createdAt: makeTs(1),
          }),
        ];
      }
      if (convId === CONV_2) {
        const desc = [...serverConv2Messages].reverse();
        const startIdx = opts?.before
          ? desc.findIndex((m) => m.id === opts.before) + 1
          : 0;
        return desc.slice(startIdx, startIdx + limit);
      }
      return [];
    });

    const transport = createPlaintextTransport({
      userId: ALICE_ID,
      authFetch: vi.fn(),
      sendFrame: vi.fn(),
      api,
    });

    // Connect with CONV_1 active; CONV_2 has never been opened
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(transport.getSnapshot().conversations).toHaveLength(2);
    });
    transport.setActiveConversation(CONV_1);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_1]?.messages).toHaveLength(1);
    });

    // 1st disconnect/reconnect while CONV_2 has never been opened and has 0 cached messages
    transport.handleConnectionStatus("reconnecting");
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(api.fetchMessages).toHaveBeenCalledWith(CONV_1, { limit: 50 });
    });
    expect(api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2)).toHaveLength(0);

    // A live MESSAGE (Msg 6) arrives in unopened CONV_2 between reconnects
    const msg6 = makeHistoryMessage({
      id: makeMsgUuid(6),
      conversationId: CONV_2,
      text: "Msg 6",
      createdAt: makeTs(6),
    });
    serverConv2Messages.push(msg6);
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: msg6.id,
      conversation_id: CONV_2,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Msg 6"),
      created_at: msg6.createdAt,
    });
    expect(transport.getSnapshot().timelines[CONV_2]?.messages).toHaveLength(1);

    // 2nd disconnect: >50 messages (Msg 7..65) arrive in CONV_2 before 2nd reconnect
    transport.handleConnectionStatus("reconnecting");
    for (let i = 7; i <= 65; i++) {
      serverConv2Messages.push(
        makeHistoryMessage({
          id: makeMsgUuid(i),
          conversationId: CONV_2,
          text: `Msg ${i}`,
          createdAt: makeTs(i),
        }),
      );
    }
    transport.handleConnectionStatus("authenticated");
    await vi.waitFor(() => {
      expect(
        api.fetchMessages.mock.calls.filter(([id]) => id === CONV_1).length,
      ).toBe(3);
    });

    // Post-reconnect live frame Msg 66 arrives before CONV_2 is opened; must not truncate backfill
    const msg66 = makeHistoryMessage({
      id: makeMsgUuid(66),
      conversationId: CONV_2,
      text: "Msg 66",
      createdAt: makeTs(66),
    });
    serverConv2Messages.push(msg66);
    transport.handleServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: msg66.id,
      conversation_id: CONV_2,
      sender_id: BOB_ID,
      version_no: 1,
      ctype: 1,
      body: encodePlaintextBody("Msg 66"),
      created_at: msg66.createdAt,
    });

    // Open CONV_2 -> must backfill Page 1 (66..17) and Page 2 (16..1) covering Msg 6..16 gap
    transport.setActiveConversation(CONV_2);
    await vi.waitFor(() => {
      expect(transport.getSnapshot().timelines[CONV_2].messages).toHaveLength(66);
    });

    const conv2Calls = api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2);
    expect(conv2Calls).toEqual([
      [CONV_2, { limit: 50 }],
      [CONV_2, { before: makeMsgUuid(17), limit: 50 }],
    ]);

    const msgs = transport.getSnapshot().timelines[CONV_2].messages;
    expect(new Set(msgs.map((m) => m.id)).size).toBe(66);
    expect(msgs.map((m) => m.text)).toEqual(
      Array.from({ length: 66 }, (_, idx) => `Msg ${idx + 1}`),
    );
    expect(transport.getSnapshot().timelines[CONV_2].hasMoreOlder).toBe(false);

    // Switching away and back does not trigger unnecessary repeated requests
    transport.setActiveConversation(CONV_1);
    transport.setActiveConversation(CONV_2);
    await Promise.resolve();
    expect(api.fetchMessages.mock.calls.filter(([id]) => id === CONV_2)).toHaveLength(2);

    transport.dispose();
  });
});
