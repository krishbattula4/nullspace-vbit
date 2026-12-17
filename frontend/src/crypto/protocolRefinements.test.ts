import { afterEach, describe, expect, it } from "vitest";
import { MessageStore } from "../store/messageStore";
import { parseServerFrame, type ServerFrame } from "../lib/protocol";
import { encodeMessagePayload } from "./messagePayload";
import { SecureMessenger } from "./secureMessaging";

const M = "44444444-4444-4444-8444-444444444444";
const C = "33333333-3333-4333-8333-333333333333";
const T = "2026-11-19T10:00:00.123456Z";

describe("parseServerFrame: refined frames", () => {
  const ack = { v: 1, type: "ACK", client_msg_id: C, message_id: M, status: "SENT", created_at: T };
  const del = { v: 1, type: "DELETE", message_id: M, at: T };
  const retract = { v: 1, type: "RETRACT", message_id: M, at: T };

  it("accepts the new shapes", () => {
    expect(parseServerFrame(JSON.stringify(ack))).toEqual(ack);
    expect(parseServerFrame(JSON.stringify(del))).toEqual(del);
    expect(parseServerFrame(JSON.stringify(retract))).toEqual(retract);
    const err = { v: 1, type: "ERROR", code: "forbidden", message_id: M };
    expect(parseServerFrame(JSON.stringify(err))).toEqual(err);
  });

  it("rejects the old shapes and bad values", () => {
    const withoutStamp = { v: 1, type: "ACK", client_msg_id: C, message_id: M, status: "SENT" };
    expect(() => parseServerFrame(JSON.stringify(withoutStamp))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({ v: 1, type: "DELETE", message_id: M }))).toThrow();
    expect(() => parseServerFrame(JSON.stringify({ v: 1, type: "RETRACT", message_id: M }))).toThrow();
    for (const bad of ["", "yesterday", "2026-11-19 10:00:00", 12345]) {
      expect(() => parseServerFrame(JSON.stringify({ ...ack, created_at: bad }))).toThrow();
      expect(() => parseServerFrame(JSON.stringify({ ...del, at: bad }))).toThrow();
    }
    expect(() =>
      parseServerFrame(JSON.stringify({ v: 1, type: "ERROR", code: "x", message_id: "NOT-A-UUID" })),
    ).toThrow();
  });
});

describe("SecureMessenger uses the server's times and error details", () => {
  const stores: MessageStore[] = [];
  afterEach(async () => {
    while (stores.length > 0) {
      const s = stores.pop();
      if (s) await s.wipe();
    }
  });

  function setup() {
    const userId = crypto.randomUUID();
    const peerId = crypto.randomUUID();
    const conversationId = crypto.randomUUID();
    const messages = new MessageStore(userId);
    stores.push(messages);
    const messenger = new SecureMessenger({
      userId,
      sessions: { encrypt: async () => ({ type: 1 as const, body: "AAEC" }), decrypt: async () => "" },
      messages,
      send: () => {},
    });
    return { userId, peerId, conversationId, messages, messenger };
  }

  async function storedMessage(
    messages: MessageStore,
    conversationId: string,
    senderId: string,
    text: string,
  ): Promise<string> {
    const id = crypto.randomUUID();
    await messages.putMessage({
      id,
      conversationId,
      senderId,
      createdAt: "2026-11-19T09:00:00.000000Z",
      status: "DELIVERED",
      currentVersion: 1,
    });
    await messages.addVersion({
      messageId: id,
      versionNo: 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text }),
      action: "CREATE",
      createdAt: "2026-11-19T09:00:00.000000Z",
    });
    return id;
  }

  const frame = (f: object) => f as ServerFrame;

  it("adopts the server created_at from the ACK, so the order follows the server", async () => {
    const { peerId, conversationId, messages, messenger } = setup();
    const first = await messenger.sendText(conversationId, peerId, "first");
    const second = await messenger.sendText(conversationId, peerId, "second");
    const idFirst = crypto.randomUUID();
    const idSecond = crypto.randomUUID();

    // The server says "second" was created BEFORE "first" (for example another device's clock).
    await messenger.onServerFrame(
      frame({ v: 1, type: "ACK", client_msg_id: first.clientMsgId, message_id: idFirst, status: "SENT", created_at: "2026-11-19T10:00:05.000000Z" }),
    );
    await messenger.onServerFrame(
      frame({ v: 1, type: "ACK", client_msg_id: second.clientMsgId, message_id: idSecond, status: "SENT", created_at: "2026-11-19T10:00:01.000000Z" }),
    );

    const newestFirst = await messages.listMessages(conversationId);
    expect(newestFirst.map((m) => m.id)).toEqual([idFirst, idSecond]);
    expect(newestFirst[0].createdAt).toBe("2026-11-19T10:00:05.000000Z");
    expect(newestFirst[1].createdAt).toBe("2026-11-19T10:00:01.000000Z");
    expect(await messages.getMessage(first.clientMsgId)).toBeUndefined();
  });

  it("uses the server time `at` for a delete and for a retract", async () => {
    const { conversationId, peerId, messages, messenger } = setup();
    const toDelete = await storedMessage(messages, conversationId, peerId, "secret one");
    const toRetract = await storedMessage(messages, conversationId, peerId, "secret two");

    await messenger.onServerFrame(frame({ v: 1, type: "DELETE", message_id: toDelete, at: "2026-11-19T12:34:56.654321Z" }));
    await messenger.onServerFrame(frame({ v: 1, type: "RETRACT", message_id: toRetract, at: "2026-11-19T13:00:00.000001Z" }));

    const deleted = await messages.getMessage(toDelete);
    expect(deleted?.deletedAt).toBe("2026-11-19T12:34:56.654321Z");
    expect(deleted?.deletedBy).toBe(peerId);
    const retracted = await messages.getMessage(toRetract);
    expect(retracted?.retractedAt).toBe("2026-11-19T13:00:00.000001Z");
    expect(retracted?.retractedBy).toBe(peerId);
  });

  it("tells the UI which message an ERROR concerns", async () => {
    const { conversationId, peerId, userId, messages, messenger } = setup();
    const mine = await storedMessage(messages, conversationId, userId, "my text");
    const sending = await messenger.sendText(conversationId, peerId, "pending");

    const rejected: unknown[] = [];
    const protocol: unknown[] = [];
    messenger.on("actionRejected", (d) => {
      rejected.push(d);
    });
    messenger.on("protocolError", (d) => {
      protocol.push(d);
    });

    // an edit/delete/retract refused for an existing message: nothing changes locally
    await messenger.onServerFrame(frame({ v: 1, type: "ERROR", code: "forbidden", detail: "only the sender", message_id: mine }));
    expect(rejected).toEqual([{ messageId: mine, code: "forbidden", detail: "only the sender" }]);
    expect(protocol).toEqual([]);
    expect((await messages.getMessage(mine))?.deletedAt).toBeUndefined();

    // a refused MESSAGE still marks the outgoing bubble failed and is not an actionRejected
    await messenger.onServerFrame(frame({ v: 1, type: "ERROR", code: "conversation_not_found", client_msg_id: sending.clientMsgId }));
    expect((await messages.getMessage(sending.clientMsgId))?.status).toBe("FAILED");
    expect(rejected).toHaveLength(1);

    // an error that names nothing is a generic protocol error
    await messenger.onServerFrame(frame({ v: 1, type: "ERROR", code: "unsupported_version" }));
    expect(protocol).toEqual([{ code: "unsupported_version", detail: undefined }]);
  });
});
