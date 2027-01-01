import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDBSignalStore } from "./IndexedDBSignalStore";
import { provisionKeys } from "./provision";
import { SessionManager } from "./session";
import { MessageStore } from "../store/messageStore";
import { SecureMessenger, MessageActionError } from "./secureMessaging";
import { FakeKeyServer } from "../test/fakeKeyServer";
import {
  encodeClientFrame,
  parseServerFrame,
  type ClientFrame,
  type ServerAckFrame,
  type ServerMessageFrame,
  type ServerEditFrame,
  type ServerDeleteFrame,
  type ServerRetractFrame,
  type ServerDeliveredFrame,
  type ServerReadFrame,
  type ServerErrorFrame,
} from "../lib/protocol";
import {
  decodeMessagePayload,
  encodeMessagePayload,
} from "./messagePayload";
import type { MediaPayload } from "./media";
import { monotonicIso } from "../test/monotonicClock";

interface RelayMessageState {
  senderId: string;
  recipientId: string;
  readAt: string | null;
  currentVersion: number;
}

class FakeRelay {
  public recordedFrames: string[] = [];
  public users = new Map<string, SecureMessenger>();
  public conversationPeerMap = new Map<string, [string, string]>();
  public messageState = new Map<string, RelayMessageState>();
  public delaySenderEcho = false;
  public delayedEchoes: Array<() => Promise<void>> = [];

  registerUser(userId: string, messenger: SecureMessenger): void {
    this.users.set(userId, messenger);
  }

  registerConversation(conversationId: string, userA: string, userB: string): void {
    this.conversationPeerMap.set(conversationId, [userA, userB]);
  }

  getRecipientId(conversationId: string, senderId: string): string | undefined {
    const peers = this.conversationPeerMap.get(conversationId);
    if (!peers) return undefined;
    return peers[0] === senderId ? peers[1] : peers[0];
  }

  async markRead(messageId: string): Promise<void> {
    const state = this.messageState.get(messageId);
    if (!state) return;
    state.readAt = new Date().toISOString();

    const senderMessenger = this.users.get(state.senderId);
    if (senderMessenger) {
      // 1. Deliver DELIVERED frame beforehand
      const deliveredRaw: ServerDeliveredFrame = {
        v: 1,
        type: "DELIVERED",
        message_id: messageId,
        delivered_at: new Date().toISOString(),
      };
      const deliveredParsed = parseServerFrame(JSON.stringify(deliveredRaw)) as ServerDeliveredFrame;
      this.recordedFrames.push(JSON.stringify(deliveredParsed));
      await senderMessenger.onServerFrame(deliveredParsed);

      // 2. Deliver READ frame
      const readRaw: ServerReadFrame = {
        v: 1,
        type: "READ",
        message_id: messageId,
        read_at: state.readAt,
      };
      const readParsed = parseServerFrame(JSON.stringify(readRaw)) as ServerReadFrame;
      this.recordedFrames.push(JSON.stringify(readParsed));
      await senderMessenger.onServerFrame(readParsed);
    }
  }

  async flushDelayedEchoes(): Promise<void> {
    while (this.delayedEchoes.length > 0) {
      const fn = this.delayedEchoes.shift();
      if (fn) await fn();
    }
  }

  async handleSend(senderId: string, frame: ClientFrame): Promise<void> {
    const encoded = encodeClientFrame(frame);
    this.recordedFrames.push(encoded);

    if (frame.type === "MESSAGE") {
      const messageId = crypto.randomUUID();
      const createdAt = monotonicIso();
      const recipientId = this.getRecipientId(frame.conversation_id, senderId);
      if (!recipientId) return;

      this.messageState.set(messageId, {
        senderId,
        recipientId,
        readAt: null,
        currentVersion: 1,
      });

      const ackRaw: ServerAckFrame = {
        v: 1,
        type: "ACK",
        client_msg_id: frame.client_msg_id,
        message_id: messageId,
        status: "SENT",
        created_at: createdAt,
      };
      const ackParsed = parseServerFrame(JSON.stringify(ackRaw)) as ServerAckFrame;
      this.recordedFrames.push(JSON.stringify(ackParsed));

      const senderMessenger = this.users.get(senderId);
      if (senderMessenger) {
        await senderMessenger.onServerFrame(ackParsed);
      }

      const msgRaw: ServerMessageFrame = {
        v: 1,
        type: "MESSAGE",
        message_id: messageId,
        conversation_id: frame.conversation_id,
        sender_id: senderId,
        version_no: 1,
        ctype: frame.ctype,
        body: frame.body,
        created_at: createdAt,
      };
      const msgParsed = parseServerFrame(JSON.stringify(msgRaw)) as ServerMessageFrame;
      this.recordedFrames.push(JSON.stringify(msgParsed));

      const recipientMessenger = this.users.get(recipientId);
      if (recipientMessenger) {
        await recipientMessenger.onServerFrame(msgParsed);
      }
    } else if (frame.type === "EDIT") {
      const state = this.messageState.get(frame.message_id);
      if (!state) return;
      if (state.senderId !== senderId) return;

      state.currentVersion += 1;
      const editRaw: ServerEditFrame = {
        v: 1,
        type: "EDIT",
        message_id: frame.message_id,
        version_no: state.currentVersion,
        ctype: frame.ctype,
        body: frame.body,
        edited_at: new Date().toISOString(),
      };
      const editParsed = parseServerFrame(JSON.stringify(editRaw)) as ServerEditFrame;
      this.recordedFrames.push(JSON.stringify(editParsed));

      // Delivered to RECIPIENT ONLY
      const recipientMessenger = this.users.get(state.recipientId);
      if (recipientMessenger) {
        await recipientMessenger.onServerFrame(editParsed);
      }
    } else if (frame.type === "DELETE") {
      const state = this.messageState.get(frame.message_id);
      if (!state) return;
      if (state.senderId !== senderId) return;

      // Refuse if readAt is set
      if (state.readAt !== null) {
        return;
      }

      const deleteRaw: ServerDeleteFrame = {
        v: 1,
        type: "DELETE",
        message_id: frame.message_id,
        at: "2026-11-19T10:00:00.123456Z",
      };
      const deleteParsed = parseServerFrame(JSON.stringify(deleteRaw)) as ServerDeleteFrame;
      this.recordedFrames.push(JSON.stringify(deleteParsed));

      const deliverToRecipient = async () => {
        const recipientMessenger = this.users.get(state.recipientId);
        if (recipientMessenger) {
          await recipientMessenger.onServerFrame(deleteParsed);
        }
      };
      const deliverToSender = async () => {
        const senderMessenger = this.users.get(state.senderId);
        if (senderMessenger) {
          await senderMessenger.onServerFrame(deleteParsed);
        }
      };

      await deliverToRecipient();

      if (this.delaySenderEcho) {
        this.delayedEchoes.push(deliverToSender);
      } else {
        await deliverToSender();
      }
    } else if (frame.type === "RETRACT") {
      const state = this.messageState.get(frame.message_id);
      if (!state) return;
      if (state.senderId !== senderId) return;

      // Refuse unless readAt is set
      if (state.readAt === null) {
        return;
      }

      const retractRaw: ServerRetractFrame = {
        v: 1,
        type: "RETRACT",
        message_id: frame.message_id,
        at: "2026-11-19T10:00:00.123456Z",
      };
      const retractParsed = parseServerFrame(JSON.stringify(retractRaw)) as ServerRetractFrame;
      this.recordedFrames.push(JSON.stringify(retractParsed));

      const recipientMessenger = this.users.get(state.recipientId);
      if (recipientMessenger) {
        await recipientMessenger.onServerFrame(retractParsed);
      }
      const senderMessenger = this.users.get(state.senderId);
      if (senderMessenger) {
        await senderMessenger.onServerFrame(retractParsed);
      }
    }
  }
}

describe("TASK P5.2: Edit, Delete and Retract in Secure Messaging Engine", () => {
  const userIdsToClean = new Set<string>();
  const storesToClean: MessageStore[] = [];
  const signalStoresToClean: IndexedDBSignalStore[] = [];

  function createUserId(): string {
    const id = crypto.randomUUID();
    userIdsToClean.add(id);
    return id;
  }

  async function setupTwoUsers() {
    const aliceId = createUserId();
    const bobId = createUserId();
    const conversationId = crypto.randomUUID();

    const aliceSignalStore = new IndexedDBSignalStore(aliceId);
    const bobSignalStore = new IndexedDBSignalStore(bobId);
    signalStoresToClean.push(aliceSignalStore, bobSignalStore);

    const aliceProv = await provisionKeys(aliceId, aliceSignalStore);
    const bobProv = await provisionKeys(bobId, bobSignalStore);

    const keyServer = new FakeKeyServer(aliceId);
    await keyServer.authFetch("/keys/bundle", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(aliceProv.bundle),
    });
    await keyServer.authFetch("/keys/bundle", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bobProv.bundle),
    });

    const aliceSessions = new SessionManager(aliceId, aliceSignalStore, keyServer);
    const bobSessions = new SessionManager(bobId, bobSignalStore, keyServer);

    const aliceMsgStore = new MessageStore(aliceId);
    const bobMsgStore = new MessageStore(bobId);
    storesToClean.push(aliceMsgStore, bobMsgStore);

    const relay = new FakeRelay();
    relay.registerConversation(conversationId, aliceId, bobId);

    const aliceMessenger = new SecureMessenger({
      userId: aliceId,
      sessions: aliceSessions,
      messages: aliceMsgStore,
      send: (frame) => relay.handleSend(aliceId, frame),
    });

    const bobMessenger = new SecureMessenger({
      userId: bobId,
      sessions: bobSessions,
      messages: bobMsgStore,
      send: (frame) => relay.handleSend(bobId, frame),
    });

    relay.registerUser(aliceId, aliceMessenger);
    relay.registerUser(bobId, bobMessenger);

    return {
      aliceId,
      bobId,
      conversationId,
      aliceSignalStore,
      bobSignalStore,
      aliceSessions,
      bobSessions,
      aliceMsgStore,
      bobMsgStore,
      keyServer,
      relay,
      aliceMessenger,
      bobMessenger,
    };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (storesToClean.length > 0) {
      const s = storesToClean.pop();
      if (s) await s.wipe();
    }
    while (signalStoresToClean.length > 0) {
      const s = signalStoresToClean.pop();
      if (s) await s.wipe();
    }
  });

  it("a. Edit round trip: alice sends and edits twice; bob has versions 1,2,3; alice has 1,2,3; no secret text on wire", async () => {
    const { aliceMessenger, aliceMsgStore, bobMsgStore, conversationId, bobId, relay } =
      await setupTwoUsers();

    const secret1 = "secret version 1";
    const secret2 = "secret version 2 updated";
    const secret3 = "secret version 3 final";

    // Alice sends initial message
    const { clientMsgId } = await aliceMessenger.sendText(conversationId, bobId, secret1);
    expect(clientMsgId).toBeDefined();
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];
    const messageId = aliceMsg.id;

    // Alice edits twice (confirming the first edit before starting the second)
    const editRes1 = await aliceMessenger.sendEdit(conversationId, bobId, messageId, secret2);
    expect(editRes1.versionNo).toBe(2);
    await aliceMsgStore.confirmPendingEdit(messageId, 2, monotonicIso());

    const editRes2 = await aliceMessenger.sendEdit(conversationId, bobId, messageId, secret3);
    expect(editRes2.versionNo).toBe(3);
    await aliceMsgStore.confirmPendingEdit(messageId, 3, monotonicIso());

    // Verify Bob's versions
    const bobVersions = await bobMsgStore.getVersions(messageId);
    expect(bobVersions).toHaveLength(3);
    expect(bobVersions.map((v) => v.versionNo)).toEqual([1, 2, 3]);
    expect(decodeMessagePayload(bobVersions[0].plaintext)).toEqual({ type: "TEXT", text: secret1 });
    expect(decodeMessagePayload(bobVersions[1].plaintext)).toEqual({ type: "TEXT", text: secret2 });
    expect(decodeMessagePayload(bobVersions[2].plaintext)).toEqual({ type: "TEXT", text: secret3 });

    // Verify Alice's local versions
    const aliceVersions = await aliceMsgStore.getVersions(messageId);
    expect(aliceVersions).toHaveLength(3);
    expect(aliceVersions.map((v) => v.versionNo)).toEqual([1, 2, 3]);
    expect(decodeMessagePayload(aliceVersions[0].plaintext)).toEqual({ type: "TEXT", text: secret1 });
    expect(decodeMessagePayload(aliceVersions[1].plaintext)).toEqual({ type: "TEXT", text: secret2 });
    expect(decodeMessagePayload(aliceVersions[2].plaintext)).toEqual({ type: "TEXT", text: secret3 });

    // Wire privacy: secret texts appear nowhere in plain text or base64 across all frames
    for (const frameJson of relay.recordedFrames) {
      for (const secret of [secret1, secret2, secret3]) {
        expect(frameJson).not.toContain(secret);
        const secretB64 = Buffer.from(secret).toString("base64");
        expect(frameJson).not.toContain(secretB64);
      }
    }
  });

  it("b. canEdit and edit rules: not_sender, not_confirmed, deleted, not_text, empty, unchanged; send not called and nothing stored", async () => {
    const {
      aliceMessenger,
      bobMessenger,
      aliceMsgStore,
      conversationId,
      bobId,
      aliceId,
      relay,
    } = await setupTwoUsers();

    // Alice sends initial message
    await aliceMessenger.sendText(conversationId, bobId, "initial text");
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];
    const messageId = aliceMsg.id;

    const sendSpy = vi.spyOn(relay, "handleSend");

    // 1. Not sender (Bob tries to edit Alice's message)
    const canBob = await bobMessenger.canEdit(messageId);
    expect(canBob).toEqual({ allowed: false, reason: "not_sender" });
    await expect(bobMessenger.sendEdit(conversationId, aliceId, messageId, "bob edit")).rejects.toThrow(
      MessageActionError,
    );
    await expect(bobMessenger.sendEdit(conversationId, aliceId, messageId, "bob edit")).rejects.toMatchObject({
      code: "not_sender",
    });

    // 2. Not confirmed (SENDING message)
    const unconfirmedId = crypto.randomUUID();
    await aliceMsgStore.putMessage({
      id: unconfirmedId,
      conversationId,
      senderId: aliceId,
      createdAt: new Date().toISOString(),
      status: "SENDING",
      currentVersion: 1,
    });
    expect(await aliceMessenger.canEdit(unconfirmedId)).toEqual({
      allowed: false,
      reason: "not_confirmed",
    });
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, unconfirmedId, "new text"),
    ).rejects.toThrow(MessageActionError);
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, unconfirmedId, "new text"),
    ).rejects.toMatchObject({ code: "not_confirmed" });

    // 3. Deleted message
    const deletedMsgId = crypto.randomUUID();
    await aliceMsgStore.putMessage({
      id: deletedMsgId,
      conversationId,
      senderId: aliceId,
      createdAt: new Date().toISOString(),
      status: "SENT",
      currentVersion: 1,
      deletedAt: new Date().toISOString(),
    });
    expect(await aliceMessenger.canEdit(deletedMsgId)).toEqual({
      allowed: false,
      reason: "deleted",
    });
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, deletedMsgId, "new text"),
    ).rejects.toThrow(MessageActionError);
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, deletedMsgId, "new text"),
    ).rejects.toMatchObject({ code: "deleted" });

    // 4. Image message -> not_text
    const imagePayload: MediaPayload = {
      type: "IMAGE",
      media_id: crypto.randomUUID(),
      key: btoa("0".repeat(32)),
      iv: btoa("0".repeat(12)),
      sha256: "0".repeat(64),
      mime: "image/png",
      size: 1024,
    };
    const { clientMsgId: imageClientMsgId } = await aliceMessenger.sendPayload(
      conversationId,
      bobId,
      imagePayload,
    );
    // Find the message by its client id. Do NOT assume it is listMessages()[0]: this test also
    // inserts messages by hand with millisecond timestamps, which can tie with the engine's
    // timestamp on a fast machine and then sort by random id (this caused a CI failure).
    const imageMsg = (await aliceMsgStore.listMessages(conversationId)).find(
      (m) => m.clientMsgId === imageClientMsgId,
    );
    if (!imageMsg) {
      throw new Error("image message was not stored");
    }
    expect(await aliceMessenger.canEdit(imageMsg.id)).toEqual({
      allowed: false,
      reason: "not_text",
    });
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, imageMsg.id, "edit image"),
    ).rejects.toThrow(MessageActionError);
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, imageMsg.id, "edit image"),
    ).rejects.toMatchObject({ code: "not_text" });

    // 5. Empty or whitespace-only text
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, messageId, "   "),
    ).rejects.toThrow(MessageActionError);
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, messageId, "   "),
    ).rejects.toMatchObject({ code: "empty" });

    // 6. Unchanged text
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, messageId, "initial text"),
    ).rejects.toThrow(MessageActionError);
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, messageId, "initial text"),
    ).rejects.toMatchObject({ code: "unchanged" });

    // Send was only called for the initial image payload (not for any of the rejected edits)
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // In all rejected cases on messageId, versions remain exactly 1
    const versions = await aliceMsgStore.getVersions(messageId);
    expect(versions).toHaveLength(1);
  });

  it("c. Two quick edits: second is blocked while first is pending, then saves cleanly after refusal", async () => {
    const {
      aliceMessenger,
      aliceMsgStore,
      conversationId,
      bobId,
    } = await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1 original");
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];
    const messageId = aliceMsg.id;

    // First edit stays pending until confirmed or rejected
    const first = await aliceMessenger.sendEdit(conversationId, bobId, messageId, "first try");
    expect(first.versionNo).toBe(2);
    expect(await aliceMessenger.canEdit(messageId)).toEqual({
      allowed: false,
      reason: "edit_pending",
    });

    // Second edit is blocked while the first is unconfirmed
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, messageId, "second try"),
    ).rejects.toMatchObject({ code: "edit_pending" });

    // Server refuses the first edit
    const rejectedEvents: unknown[] = [];
    aliceMessenger.on("actionRejected", (d) => {
      rejectedEvents.push(d);
    });
    const errorFrame: ServerErrorFrame = {
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      message_id: messageId,
    };
    await aliceMessenger.onServerFrame(errorFrame);

    expect(rejectedEvents).toEqual([
      {
        messageId,
        code: "rate_limited",
        detail: undefined,
        action: "EDIT",
        rejectedVersionNo: 2,
        rejectedText: "first try",
      },
    ]);
    const afterReject = await aliceMsgStore.getVersions(messageId);
    expect(afterReject.map((v) => v.versionNo)).toEqual([1]);
    expect(decodeMessagePayload(afterReject[0].plaintext)).toEqual({
      type: "TEXT",
      text: "v1 original",
    });

    // Now the second edit succeeds as v2
    const second = await aliceMessenger.sendEdit(conversationId, bobId, messageId, "second try");
    expect(second.versionNo).toBe(2);
    expect(await aliceMsgStore.getPendingEdit(messageId)).toBeDefined();
  });

  it("c2. ERROR arriving synchronously before send() returns rolls back with no phantom update", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId, relay } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1 sync");
    const msg = (await aliceMsgStore.listMessages(conversationId))[0];

    const updates: unknown[] = [];
    const rejections: unknown[] = [];
    aliceMessenger.on("update", (u) => {
      updates.push(u);
    });
    aliceMessenger.on("actionRejected", (r) => {
      rejections.push(r);
    });

    vi.spyOn(relay, "handleSend").mockImplementationOnce(async () => {
      await aliceMessenger.onServerFrame({
        v: 1,
        type: "ERROR",
        code: "forbidden",
        detail: "only the sender may edit",
        message_id: msg.id,
      });
    });

    await aliceMessenger.sendEdit(conversationId, bobId, msg.id, "rejected immediately");

    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toMatchObject({
      messageId: msg.id,
      code: "forbidden",
      action: "EDIT",
      rejectedText: "rejected immediately",
    });
    // No phantom update carrying versionNo: 2
    expect(updates.some((u) => (u as { versionNo?: number }).versionNo === 2)).toBe(false);
    const versions = await aliceMsgStore.getVersions(msg.id);
    expect(versions.map((v) => v.versionNo)).toEqual([1]);
    expect(await aliceMsgStore.getPendingEdit(msg.id)).toBeUndefined();
  });

  it("c3. confirmEditFromHistory adopts server version_no and createdAt even when different from tempVersionNo", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId, aliceId } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1");
    const msg = (await aliceMsgStore.listMessages(conversationId))[0];

    // Pre-insert a local gap version 2 so the new pending edit gets tempVersionNo = 3
    await aliceMsgStore.addVersion({
      messageId: msg.id,
      versionNo: 2,
      plaintext: encodeMessagePayload({ type: "TEXT", text: "old local gap" }),
      action: "EDIT",
      createdAt: "2026-12-01T10:01:00.000000Z",
    });

    await aliceMessenger.sendEdit(conversationId, bobId, msg.id, "accepted edit");
    const pending = await aliceMsgStore.getPendingEdit(msg.id);
    expect(pending?.tempVersionNo).toBe(3);

    const serverEditedAt = "2026-12-01T10:05:00.123456Z";
    const outcome = await aliceMessenger.confirmEditFromHistory(pending!, {
      id: msg.id,
      conversationId,
      senderId: aliceId,
      clientMsgId: msg.clientMsgId ?? null,
      status: "SENT",
      currentVersion: 2,
      createdAt: msg.createdAt,
      deliveredAt: null,
      readAt: null,
      versions: [
        {
          id: crypto.randomUUID(),
          messageId: msg.id,
          versionNo: 1,
          ctype: 1,
          ciphertext: "AAAA",
          action: "CREATE",
          actorId: aliceId,
          createdAt: msg.createdAt,
          erasedAt: null,
        },
        {
          id: crypto.randomUUID(),
          messageId: msg.id,
          versionNo: 2,
          ctype: 1,
          ciphertext: pending!.sentBody,
          action: "EDIT",
          actorId: aliceId,
          createdAt: serverEditedAt,
          erasedAt: null,
        },
      ],
    });

    expect(outcome).toBe("confirmed");
    expect(await aliceMsgStore.getPendingEdit(msg.id)).toBeUndefined();
    const versions = await aliceMsgStore.getVersions(msg.id);
    expect(versions.map((v) => v.versionNo)).toEqual([1, 2]);
    expect(decodeMessagePayload(versions[1].plaintext)).toEqual({
      type: "TEXT",
      text: "accepted edit",
    });
    expect(versions[1].createdAt).toBe(serverEditedAt);
    expect((await aliceMsgStore.getMessage(msg.id))?.currentVersion).toBe(2);
  });

  it("c4. ERROR with client_msg_id never rejects a pending edit; reconcileHistory never prunes by version_no alone", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId, aliceId } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1");
    const msg = (await aliceMsgStore.listMessages(conversationId))[0];
    await aliceMessenger.sendEdit(conversationId, bobId, msg.id, "pending edit");

    // ERROR carrying client_msg_id must NOT touch pendingEdits
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "ERROR",
      code: "rate_limited",
      client_msg_id: crypto.randomUUID(),
      message_id: msg.id,
    });
    expect(await aliceMsgStore.getPendingEdit(msg.id)).toBeDefined();
    expect((await aliceMsgStore.getVersions(msg.id)).map((v) => v.versionNo)).toEqual([1, 2]);

    // reconcileHistory returning server currentVersion: 1 must NOT prune local version 2 by number alone
    await aliceMessenger.reconcileHistory(bobId, [
      {
        id: msg.id,
        conversationId,
        senderId: aliceId,
        clientMsgId: msg.clientMsgId ?? null,
        status: "SENT",
        currentVersion: 1,
        createdAt: msg.createdAt,
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: msg.id,
            versionNo: 1,
            ctype: 1,
            ciphertext: "AAAA",
            action: "CREATE",
            actorId: aliceId,
            createdAt: msg.createdAt,
            erasedAt: null,
          },
        ],
      },
    ]);
    expect((await aliceMsgStore.getVersions(msg.id)).map((v) => v.versionNo)).toEqual([1, 2]);
  });

  it("d. If send throws during an edit, no local version is added and error propagates", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId, relay } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1 text");
    const msg = (await aliceMsgStore.listMessages(conversationId))[0];

    // Mock send to throw
    vi.spyOn(relay, "handleSend").mockRejectedValueOnce(new Error("socket disconnected"));

    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, msg.id, "v2 should fail"),
    ).rejects.toThrow("socket disconnected");

    const versions = await aliceMsgStore.getVersions(msg.id);
    expect(versions).toHaveLength(1);
    expect(await aliceMsgStore.getPendingEdit(msg.id)).toBeUndefined();
  });

  it("e. Corrupted EDIT frame: nothing stored, decryptFailed event with kind EDIT fires, next valid EDIT works", async () => {
    const { aliceMessenger, bobMessenger, bobMsgStore, conversationId, bobId } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1");
    const bobMsg = (await bobMsgStore.listMessages(conversationId))[0];

    const decryptFailures: unknown[] = [];
    bobMessenger.on("decryptFailed", (f) => {
      decryptFailures.push(f);
    });

    // Deliver a corrupted EDIT frame to Bob
    const corruptFrame: ServerEditFrame = {
      v: 1,
      type: "EDIT",
      message_id: bobMsg.id,
      version_no: 2,
      ctype: 1,
      body: "AQIDBA==", // Invalid ciphertext
      edited_at: new Date().toISOString(),
    };

    await bobMessenger.onServerFrame(corruptFrame);

    expect(decryptFailures).toHaveLength(1);
    expect(decryptFailures[0]).toMatchObject({
      messageId: bobMsg.id,
      kind: "EDIT",
      versionNo: 2,
    });

    // Bob still has only version 1
    expect(await bobMsgStore.getVersions(bobMsg.id)).toHaveLength(1);

    // Next valid edit succeeds
    await aliceMessenger.sendEdit(conversationId, bobId, bobMsg.id, "v2 valid");
    const bobVersions = await bobMsgStore.getVersions(bobMsg.id);
    expect(bobVersions).toHaveLength(2);
    expect(bobVersions[1].versionNo).toBe(2);
    expect(decodeMessagePayload(bobVersions[1].plaintext)).toEqual({
      type: "TEXT",
      text: "v2 valid",
    });
  });

  it("f. Replay: same EDIT frame delivered twice adds one version and decrypt is called once", async () => {
    const { aliceMessenger, bobMessenger, bobSessions, bobMsgStore, conversationId, bobId } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1");
    const bobMsg = (await bobMsgStore.listMessages(conversationId))[0];

    // Spy on Bob's decrypt
    const decryptSpy = vi.spyOn(bobSessions, "decrypt");

    const editRes = await aliceMessenger.sendEdit(conversationId, bobId, bobMsg.id, "v2");
    expect(editRes.versionNo).toBe(2);

    // Bob received and processed edit 2 once. Decrypt was called once.
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    // Get the recorded EDIT frame from relay
    const editFrameRaw: ServerEditFrame = {
      v: 1,
      type: "EDIT",
      message_id: bobMsg.id,
      version_no: 2,
      ctype: 1,
      body: "AAEC",
      edited_at: new Date().toISOString(),
    };

    // Replay: deliver version 2 frame again to Bob
    await bobMessenger.onServerFrame(editFrameRaw);

    // Decrypt is NOT called again (still 1)
    expect(decryptSpy).toHaveBeenCalledTimes(1);
    expect(await bobMsgStore.getVersions(bobMsg.id)).toHaveLength(2);
  });

  it("g. Version gap: an EDIT with version_no 4 arrives when only 1 and 2 exist; stored as [1,2,4], currentVersion is 4", async () => {
    const { aliceMessenger, bobMessenger, bobMsgStore, conversationId, bobId, aliceSessions } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "v1");
    const bobMsg = (await bobMsgStore.listMessages(conversationId))[0];

    await aliceMessenger.sendEdit(conversationId, bobId, bobMsg.id, "v2");
    expect(await bobMsgStore.getVersions(bobMsg.id)).toHaveLength(2);

    // Alice produces an encrypted version 4 payload
    const enc4 = await aliceSessions.encrypt(
      bobId,
      encodeMessagePayload({ type: "TEXT", text: "v4 gap" }),
    );

    const gapFrame: ServerEditFrame = {
      v: 1,
      type: "EDIT",
      message_id: bobMsg.id,
      version_no: 4,
      ctype: enc4.type,
      body: enc4.body,
      edited_at: new Date().toISOString(),
    };

    await bobMessenger.onServerFrame(gapFrame);

    const bobVersions = await bobMsgStore.getVersions(bobMsg.id);
    expect(bobVersions.map((v) => v.versionNo)).toEqual([1, 2, 4]);

    const updatedMsg = await bobMsgStore.getMessage(bobMsg.id);
    expect(updatedMsg?.currentVersion).toBe(4);
  });

  it("h. Delete before read: delayed echo proves local message unchanged before echo; then both stores deleted, plaintext erased, failed envelope purged", async () => {
    const { aliceMessenger, bobMsgStore, aliceMsgStore, conversationId, bobId, relay } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "message to delete");
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];
    const messageId = aliceMsg.id;

    // Enable delayed echo on relay
    relay.delaySenderEcho = true;

    // Alice sends delete
    await aliceMessenger.sendDelete(bobId, messageId);

    // Alice's local store is NOT changed yet!
    const msgBeforeEcho = await aliceMsgStore.getMessage(messageId);
    expect(msgBeforeEcho?.deletedAt).toBeUndefined();
    const verBeforeEcho = await aliceMsgStore.getVersions(messageId);
    expect(verBeforeEcho[0].plaintext).not.toBe("");

    // Bob's store was already updated by the relay
    const bobMsg = await bobMsgStore.getMessage(messageId);
    expect(bobMsg?.deletedAt).toBeDefined();

    // Now flush delayed echo to Alice
    await relay.flushDelayedEchoes();

    // Both stores now have deletedAt set, deletedBy = aliceId, plaintext erased to ""
    const msgAfterEcho = await aliceMsgStore.getMessage(messageId);
    expect(msgAfterEcho?.deletedAt).toBeDefined();
    expect(msgAfterEcho?.deletedBy).toBe(aliceMsg.senderId);

    const verAfterAlice = await aliceMsgStore.getVersions(messageId);
    expect(verAfterAlice[0].plaintext).toBe("");

    const verAfterBob = await bobMsgStore.getVersions(messageId);
    expect(verAfterBob[0].plaintext).toBe("");

    // No failed envelope in either store
    expect(await aliceMsgStore.getFailedEnvelope(messageId)).toBeUndefined();
    expect(await bobMsgStore.getFailedEnvelope(messageId)).toBeUndefined();
  });

  it("i. Delete after read: relay.markRead first; canDelete returns already_read, sendDelete throws already_read and nothing sent", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId, relay } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "read then delete");
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];
    const messageId = aliceMsg.id;

    // Bob marks message as read
    await relay.markRead(messageId);

    // Alice's store updated to READ
    const msgStatus = await aliceMsgStore.getMessage(messageId);
    expect(msgStatus?.status).toBe("READ");

    const can = await aliceMessenger.canDelete(messageId);
    expect(can).toEqual({ allowed: false, reason: "already_read" });

    const sendSpy = vi.spyOn(relay, "handleSend");
    await expect(aliceMessenger.sendDelete(bobId, messageId)).rejects.toMatchObject({
      code: "already_read",
    });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("j. Retract after read: relay.markRead, alice sendRetract; plaintexts KEPT; retract before read throws not_read", async () => {
    const { aliceMessenger, bobMsgStore, aliceMsgStore, conversationId, bobId, relay } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "message to retract");
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];
    const messageId = aliceMsg.id;

    // Retract before read throws not_read
    const canBefore = await aliceMessenger.canRetract(messageId);
    expect(canBefore).toEqual({ allowed: false, reason: "not_read" });
    await expect(aliceMessenger.sendRetract(bobId, messageId)).rejects.toMatchObject({
      code: "not_read",
    });

    // Bob reads message
    await relay.markRead(messageId);

    // Retract after read succeeds
    const canAfter = await aliceMessenger.canRetract(messageId);
    expect(canAfter).toEqual({ allowed: true });

    await aliceMessenger.sendRetract(bobId, messageId);

    // Both stores get retractedAt and retractedBy
    const msgAlice = await aliceMsgStore.getMessage(messageId);
    expect(msgAlice?.retractedAt).toBeDefined();
    expect(msgAlice?.retractedBy).toBe(aliceMsg.senderId);

    const msgBob = await bobMsgStore.getMessage(messageId);
    expect(msgBob?.retractedAt).toBeDefined();
    expect(msgBob?.retractedBy).toBe(aliceMsg.senderId);

    // Plaintexts are KEPT and readable
    const verAlice = await aliceMsgStore.getVersions(messageId);
    expect(decodeMessagePayload(verAlice[0].plaintext)).toEqual({
      type: "TEXT",
      text: "message to retract",
    });

    const verBob = await bobMsgStore.getVersions(messageId);
    expect(decodeMessagePayload(verBob[0].plaintext)).toEqual({
      type: "TEXT",
      text: "message to retract",
    });
  });

  it("k. Tombstone wins: late EDIT after DELETE is ignored; retracted message cannot be edited; DELETE after RETRACT is ignored", async () => {
    const {
      aliceMessenger,
      bobMessenger,
      bobMsgStore,
      aliceMsgStore,
      conversationId,
      bobId,
      relay,
      bobSessions,
    } = await setupTwoUsers();

    // 1. DELETE wins over EDIT
    await aliceMessenger.sendText(conversationId, bobId, "msg for delete tombstone");
    const msg1 = (await aliceMsgStore.listMessages(conversationId))[0];
    await aliceMessenger.sendDelete(bobId, msg1.id);

    const decryptSpy = vi.spyOn(bobSessions, "decrypt");

    // Late EDIT arrives for deleted message
    const lateEdit: ServerEditFrame = {
      v: 1,
      type: "EDIT",
      message_id: msg1.id,
      version_no: 2,
      ctype: 1,
      body: "AAEC",
      edited_at: new Date().toISOString(),
    };
    await bobMessenger.onServerFrame(lateEdit);
    // Decrypt is never called and text stays empty
    expect(decryptSpy).not.toHaveBeenCalled();
    const ver1 = await bobMsgStore.getVersions(msg1.id);
    expect(ver1[0].plaintext).toBe("");

    // 2. Retracted message cannot be edited
    await aliceMessenger.sendText(conversationId, bobId, "msg for retract tombstone");
    const msg2 = (await aliceMsgStore.listMessages(conversationId))[0];
    await relay.markRead(msg2.id);
    await aliceMessenger.sendRetract(bobId, msg2.id);

    expect(await aliceMessenger.canEdit(msg2.id)).toEqual({
      allowed: false,
      reason: "retracted",
    });
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, msg2.id, "try edit"),
    ).rejects.toMatchObject({ code: "retracted" });

    // 3. DELETE frame after RETRACT is ignored
    const lateDelete: ServerDeleteFrame = {
      v: 1,
      type: "DELETE",
      message_id: msg2.id,
      at: "2026-11-19T10:00:00.123456Z",
    };
    await bobMessenger.onServerFrame(lateDelete);
    const rec2 = await bobMsgStore.getMessage(msg2.id);
    expect(rec2?.deletedAt).toBeUndefined();
    expect(rec2?.retractedAt).toBeDefined();
  });

  it("l. Orphan events: EDIT, DELETE and RETRACT for unknown message id do not throw and emit orphanEvent", async () => {
    const { aliceMessenger } = await setupTwoUsers();

    const orphanEvents: Array<{ kind: string; messageId: string }> = [];
    aliceMessenger.on("orphanEvent", (e) => {
      orphanEvents.push(e);
    });

    const unknownId = crypto.randomUUID();

    // Unknown EDIT
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "EDIT",
      message_id: unknownId,
      version_no: 2,
      ctype: 1,
      body: "AAEC",
      edited_at: new Date().toISOString(),
    });

    // Unknown DELETE
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "DELETE",
      message_id: unknownId,
      at: "2026-11-19T10:00:00.123456Z",
    });

    // Unknown RETRACT
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "RETRACT",
      message_id: unknownId,
      at: "2026-11-19T10:00:00.123456Z",
    });

    expect(orphanEvents).toHaveLength(3);
    expect(orphanEvents).toEqual([
      { kind: "EDIT", messageId: unknownId },
      { kind: "DELETE", messageId: unknownId },
      { kind: "RETRACT", messageId: unknownId },
    ]);
  });

  it("m. Status frames: READ after DELIVERED upgrades alice's message; late DELIVERED does not downgrade; unknown ids ignored", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId } = await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "status test");
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];
    const messageId = aliceMsg.id;

    // Initial status is SENT
    expect((await aliceMsgStore.getMessage(messageId))?.status).toBe("SENT");

    // Deliver DELIVERED frame
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "DELIVERED",
      message_id: messageId,
      delivered_at: new Date().toISOString(),
    });
    expect((await aliceMsgStore.getMessage(messageId))?.status).toBe("DELIVERED");

    // Deliver READ frame
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "READ",
      message_id: messageId,
      read_at: new Date().toISOString(),
    });
    expect((await aliceMsgStore.getMessage(messageId))?.status).toBe("READ");

    // Late DELIVERED does not downgrade READ
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "DELIVERED",
      message_id: messageId,
      delivered_at: new Date().toISOString(),
    });
    expect((await aliceMsgStore.getMessage(messageId))?.status).toBe("READ");

    // Unknown message id does not throw
    await expect(
      aliceMessenger.onServerFrame({
        v: 1,
        type: "READ",
        message_id: crypto.randomUUID(),
        read_at: new Date().toISOString(),
      }),
    ).resolves.toBeUndefined();
  });

  it("n. EDIT frame whose message was sent by THIS user is ignored without decrypting", async () => {
    const { aliceMessenger, aliceMsgStore, aliceSessions, conversationId, bobId } =
      await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "self message");
    const aliceMsg = (await aliceMsgStore.listMessages(conversationId))[0];

    const decryptSpy = vi.spyOn(aliceSessions, "decrypt");

    // Malicious/errant server sends EDIT frame back to Alice for her own message
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "EDIT",
      message_id: aliceMsg.id,
      version_no: 2,
      ctype: 1,
      body: "AAEC",
      edited_at: new Date().toISOString(),
    });

    expect(decryptSpy).not.toHaveBeenCalled();
    expect(await aliceMsgStore.getVersions(aliceMsg.id)).toHaveLength(1);
  });

  it("o. ERROR frame without client_msg_id emits protocolError and does not throw", async () => {
    const { aliceMessenger } = await setupTwoUsers();

    const protocolErrors: Array<{ code: string; detail?: string }> = [];
    aliceMessenger.on("protocolError", (e) => {
      protocolErrors.push(e);
    });

    const errorFrame: ServerErrorFrame = {
      v: 1,
      type: "ERROR",
      code: "unauthorized_action",
      detail: "Only original sender may edit",
    };

    await expect(aliceMessenger.onServerFrame(errorFrame)).resolves.toBeUndefined();
    expect(protocolErrors).toHaveLength(1);
    expect(protocolErrors[0]).toEqual({
      code: "unauthorized_action",
      detail: "Only original sender may edit",
    });
  });

  it("p. History survives reload: new MessageStore and SecureMessenger read back versions and retract flags", async () => {
    const {
      aliceMessenger,
      aliceMsgStore,
      bobId,
      conversationId,
      bobSessions,
      bobMsgStore,
      relay,
    } = await setupTwoUsers();

    await aliceMessenger.sendText(conversationId, bobId, "history v1");
    const msg = (await bobMsgStore.listMessages(conversationId))[0];

    await aliceMessenger.sendEdit(conversationId, bobId, msg.id, "history v2");
    await aliceMsgStore.confirmPendingEdit(msg.id, 2, monotonicIso());
    await aliceMessenger.sendEdit(conversationId, bobId, msg.id, "history v3");
    await aliceMsgStore.confirmPendingEdit(msg.id, 3, monotonicIso());
    await relay.markRead(msg.id);
    await aliceMessenger.sendRetract(bobId, msg.id);

    // Create fresh MessageStore for Bob simulating page reload
    const freshBobStore = new MessageStore(bobId);
    storesToClean.push(freshBobStore);

    const reloadedMessenger = new SecureMessenger({
      userId: bobId,
      sessions: bobSessions,
      messages: freshBobStore,
      send: () => {},
    });

    // Validates that reloaded messenger correctly queries the persistent store
    expect(await reloadedMessenger.canEdit(msg.id)).toEqual({
      allowed: false,
      reason: "not_sender",
    });

    const reloadedMsg = await freshBobStore.getMessage(msg.id);
    expect(reloadedMsg).toBeDefined();
    expect(reloadedMsg?.retractedAt).toBeDefined();
    expect(reloadedMsg?.currentVersion).toBe(3);

    const reloadedVersions = await freshBobStore.getVersions(msg.id);
    expect(reloadedVersions).toHaveLength(3);
    expect(decodeMessagePayload(reloadedVersions[2].plaintext)).toEqual({
      type: "TEXT",
      text: "history v3",
    });
  });

  it("P5.3 coverage: confirmEditFromHistory handles deleted (DELETE & erasedAt), retracted, already-deleted/retracted, already-confirmed, and not_found_yet", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId, aliceId } =
      await setupTwoUsers();

    // Helper to create a confirmed message with a pending edit
    async function seedPending(text: string) {
      await aliceMessenger.sendText(conversationId, bobId, text);
      const list = await aliceMsgStore.listMessages(conversationId);
      const msg = list.find((m) => m.senderId === aliceId && m.currentVersion === 1);
      if (!msg) throw new Error("missing seeded message");
      await aliceMessenger.sendEdit(conversationId, bobId, msg.id, `${text} edited`);
      const pending = await aliceMsgStore.getPendingEdit(msg.id);
      if (!pending) throw new Error("missing pending edit");
      return { msg, pending };
    }

    const baseServerMsg = (
      id: string,
      createdAt: string,
      versions: Array<{
        id: string;
        messageId: string;
        versionNo: number;
        ctype: 1 | 3;
        ciphertext: string;
        action: "CREATE" | "EDIT" | "DELETE" | "RETRACT";
        actorId: string;
        createdAt: string;
        erasedAt: string | null;
      }>,
    ) => ({
      id,
      conversationId,
      senderId: aliceId,
      clientMsgId: null,
      status: "SENT" as const,
      currentVersion: versions.reduce((m, v) => Math.max(m, v.versionNo), 1),
      createdAt,
      deliveredAt: null,
      readAt: null,
      versions,
    });

    // 1. Deleted via DELETE action (local not yet deleted)
    const d1 = await seedPending("delete via action");
    const out1 = await aliceMessenger.confirmEditFromHistory(
      d1.pending,
      baseServerMsg(d1.msg.id, d1.msg.createdAt, [
        {
          id: crypto.randomUUID(),
          messageId: d1.msg.id,
          versionNo: 2,
          ctype: 1,
          ciphertext: "",
          action: "DELETE",
          actorId: aliceId,
          createdAt: "2026-12-01T10:10:00.000000Z",
          erasedAt: "2026-12-01T10:10:00.000000Z",
        },
      ]),
    );
    expect(out1).toBe("deleted");
    expect((await aliceMsgStore.getMessage(d1.msg.id))?.deletedAt).toBeDefined();
    expect(await aliceMsgStore.getPendingEdit(d1.msg.id)).toBeUndefined();

    // Calling again when local is already deleted skips markDeleted branch cleanly
    expect(
      await aliceMessenger.confirmEditFromHistory(
        d1.pending,
        baseServerMsg(d1.msg.id, d1.msg.createdAt, [
          {
            id: crypto.randomUUID(),
            messageId: d1.msg.id,
            versionNo: 2,
            ctype: 1,
            ciphertext: "",
            action: "EDIT",
            actorId: aliceId,
            createdAt: "2026-12-01T10:11:00.000000Z",
            erasedAt: "2026-12-01T10:11:00.000000Z",
          },
        ]),
      ),
    ).toBe("deleted");

    // 2. Retracted (local not yet retracted, then already retracted)
    const r1 = await seedPending("retract target");
    const retractServer = baseServerMsg(r1.msg.id, r1.msg.createdAt, [
      {
        id: crypto.randomUUID(),
        messageId: r1.msg.id,
        versionNo: 2,
        ctype: 1,
        ciphertext: "",
        action: "RETRACT",
        actorId: aliceId,
        createdAt: "2026-12-01T10:12:00.000000Z",
        erasedAt: null,
      },
    ]);
    expect(await aliceMessenger.confirmEditFromHistory(r1.pending, retractServer)).toBe("retracted");
    expect((await aliceMsgStore.getMessage(r1.msg.id))?.retractedAt).toBeDefined();
    expect(await aliceMsgStore.getPendingEdit(r1.msg.id)).toBeUndefined();
    expect(await aliceMessenger.confirmEditFromHistory(r1.pending, retractServer)).toBe("retracted");

    // 3. not_found_yet (different ciphertext and non-EDIT version)
    const nf = await seedPending("not found yet");
    expect(
      await aliceMessenger.confirmEditFromHistory(
        nf.pending,
        baseServerMsg(nf.msg.id, nf.msg.createdAt, [
          {
            id: crypto.randomUUID(),
            messageId: nf.msg.id,
            versionNo: 1,
            ctype: 1,
            ciphertext: nf.pending.sentBody,
            action: "CREATE",
            actorId: aliceId,
            createdAt: nf.msg.createdAt,
            erasedAt: null,
          },
          {
            id: crypto.randomUUID(),
            messageId: nf.msg.id,
            versionNo: 2,
            ctype: 1,
            ciphertext: "OTHER_BODY==",
            action: "EDIT",
            actorId: aliceId,
            createdAt: "2026-12-01T10:13:00.000000Z",
            erasedAt: null,
          },
        ]),
      ),
    ).toBe("not_found_yet");

    // 4. Matched when confirmPendingEdit returns false (already confirmed concurrently)
    const updates: unknown[] = [];
    aliceMessenger.on("update", (u) => {
      updates.push(u);
    });
    vi.spyOn(aliceMsgStore, "confirmPendingEdit").mockResolvedValueOnce(false);
    expect(
      await aliceMessenger.confirmEditFromHistory(
        nf.pending,
        baseServerMsg(nf.msg.id, nf.msg.createdAt, [
          {
            id: crypto.randomUUID(),
            messageId: nf.msg.id,
            versionNo: 2,
            ctype: 1,
            ciphertext: nf.pending.sentBody,
            action: "EDIT",
            actorId: aliceId,
            createdAt: "2026-12-01T10:14:00.000000Z",
            erasedAt: null,
          },
        ]),
      ),
    ).toBe("confirmed");
    expect(updates).toHaveLength(0);
  });

  it("P5.3 coverage: sendEdit handles pending_edit_exists race, unexpected savePendingEdit error, missing message after encrypt, and ERROR without pending edit", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId } = await setupTwoUsers();
    await aliceMessenger.sendText(conversationId, bobId, "race base");
    const msg = (await aliceMsgStore.listMessages(conversationId))[0];

    // 1. savePendingEdit throws pending_edit_exists -> mapped to edit_pending
    vi.spyOn(aliceMsgStore, "savePendingEdit").mockRejectedValueOnce(new Error("pending_edit_exists"));
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, msg.id, "race edit 1"),
    ).rejects.toMatchObject({ code: "edit_pending" });

    // 2. savePendingEdit throws unexpected error -> rethrown unchanged
    vi.spyOn(aliceMsgStore, "savePendingEdit").mockRejectedValueOnce(new Error("disk full"));
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, msg.id, "race edit 2"),
    ).rejects.toThrow("disk full");

    // 3. getMessage returns undefined right after encrypt -> not_found
    const realGetMessage = aliceMsgStore.getMessage.bind(aliceMsgStore);
    let getCount = 0;
    vi.spyOn(aliceMsgStore, "getMessage").mockImplementation(async (id) => {
      getCount += 1;
      // Call 1 (canEdit) & call 2 (sendEdit canEdit) return msg; call 3 (post-encrypt) returns undefined
      if (id === msg.id && getCount >= 2) return undefined;
      return realGetMessage(id);
    });
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, msg.id, "race edit 3"),
    ).rejects.toMatchObject({ code: "not_found" });

    // 4. ERROR frame for message with NO pending edit emits plain actionRejected
    const rejections: unknown[] = [];
    aliceMessenger.on("actionRejected", (r) => {
      rejections.push(r);
    });
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "ERROR",
      code: "forbidden",
      detail: "not allowed",
      message_id: msg.id,
    });
    expect(rejections).toEqual([{ messageId: msg.id, code: "forbidden", detail: "not allowed" }]);
  });

  it("P5.4: late MESSAGE frame after tombstone-only record is ignored without decrypting", async () => {
    const { bobMessenger, bobSessions, bobMsgStore, conversationId, aliceId } =
      await setupTwoUsers();
    const tombstoneId = crypto.randomUUID();
    await bobMsgStore.putMessage({
      id: tombstoneId,
      conversationId,
      senderId: aliceId,
      createdAt: "2026-12-01T10:00:00.000000Z",
      status: "DELIVERED",
      currentVersion: 2,
    });
    await bobMsgStore.markDeleted(tombstoneId, {
      at: "2026-12-01T10:00:05.000000Z",
      by: aliceId,
    });

    const decryptSpy = vi.spyOn(bobSessions, "decrypt");
    await bobMessenger.onServerFrame({
      v: 1,
      type: "MESSAGE",
      message_id: tombstoneId,
      conversation_id: conversationId,
      sender_id: aliceId,
      version_no: 1,
      ctype: 1,
      body: "AQID",
      created_at: "2026-12-01T10:00:00.000000Z",
    });

    expect(decryptSpy).not.toHaveBeenCalled();
    expect((await bobMsgStore.getMessage(tombstoneId))?.deletedAt).toBe(
      "2026-12-01T10:00:05.000000Z",
    );
    expect(await bobMsgStore.getVersions(tombstoneId)).toEqual([]);
  });

  it("P5.4: edit/delete/retract clash guards, refusal never cancels pending edit, and clearPendingDeleteOrRetract releases lock", async () => {
    const { aliceMessenger, aliceMsgStore, conversationId, bobId, relay } =
      await setupTwoUsers();
    await aliceMessenger.sendText(conversationId, bobId, "original");
    const msg = (await aliceMsgStore.listMessages(conversationId))[0];

    // 1. Delete and retract are blocked while an edit is pending
    await aliceMessenger.sendEdit(conversationId, bobId, msg.id, "pending edit");
    expect(await aliceMessenger.canDelete(msg.id)).toEqual({
      allowed: false,
      reason: "edit_pending",
    });
    await expect(aliceMessenger.sendDelete(bobId, msg.id)).rejects.toMatchObject({
      code: "edit_pending",
    });
    // Mark READ locally to verify canRetract also blocks on edit_pending
    await aliceMsgStore.setStatus(msg.id, "READ");
    expect(await aliceMessenger.canRetract(msg.id)).toEqual({
      allowed: false,
      reason: "edit_pending",
    });

    // 2. already_read and not_read ERROR frames must NEVER cancel a pending edit
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "ERROR",
      code: "already_read",
      message_id: msg.id,
    });
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "ERROR",
      code: "not_read",
      message_id: msg.id,
    });
    expect(await aliceMsgStore.getPendingEdit(msg.id)).toBeDefined();

    // Confirm edit so we can test pending DELETE blocking EDIT
    await aliceMsgStore.confirmPendingEdit(msg.id, 2, monotonicIso());

    // New unread message for DELETE clash tests
    await aliceMessenger.sendText(conversationId, bobId, "delete clash base");
    const msg2 = (await aliceMsgStore.listMessages(conversationId)).find((m) => m.id !== msg.id)!;

    // Suppress relay echo so DELETE stays pending
    const origSend = relay.handleSend.bind(relay);
    vi.spyOn(relay, "handleSend").mockImplementationOnce(async () => {});
    await aliceMessenger.sendDelete(bobId, msg2.id);

    expect(await aliceMessenger.canEdit(msg2.id)).toEqual({
      allowed: false,
      reason: "delete_pending",
    });
    await expect(
      aliceMessenger.sendEdit(conversationId, bobId, msg2.id, "blocked edit"),
    ).rejects.toMatchObject({ code: "delete_pending" });

    // Refused DELETE ERROR releases the lock without canceling anything
    await aliceMessenger.onServerFrame({
      v: 1,
      type: "ERROR",
      code: "forbidden",
      message_id: msg2.id,
    });
    expect(await aliceMessenger.canEdit(msg2.id)).toEqual({ allowed: true });

    // Send failure on DELETE also releases the lock
    vi.spyOn(relay, "handleSend").mockRejectedValueOnce(new Error("socket closed"));
    await expect(aliceMessenger.sendDelete(bobId, msg2.id)).rejects.toThrow("socket closed");
    expect(await aliceMessenger.canEdit(msg2.id)).toEqual({ allowed: true });

    // Disconnect (clearPendingDeleteOrRetract) releases a stuck pending DELETE
    vi.spyOn(relay, "handleSend").mockImplementationOnce(async () => {});
    await aliceMessenger.sendDelete(bobId, msg2.id);
    expect(await aliceMessenger.canEdit(msg2.id)).toEqual({
      allowed: false,
      reason: "delete_pending",
    });
    aliceMessenger.clearPendingDeleteOrRetract();
    expect(await aliceMessenger.canEdit(msg2.id)).toEqual({ allowed: true });

    // Normal echoed DELETE also works afterwards
    vi.spyOn(relay, "handleSend").mockImplementation(origSend);
    await aliceMessenger.sendDelete(bobId, msg2.id);
    expect((await aliceMsgStore.getMessage(msg2.id))?.deletedAt).toBeDefined();
  });

  it("P5.4: offline recipient skips deleted first message and still decrypts second message", async () => {
    const {
      aliceMessenger,
      aliceMsgStore,
      bobMessenger,
      bobMsgStore,
      conversationId,
      bobId,
      aliceId,
      relay,
    } = await setupTwoUsers();

    // Simulate Bob being truly offline so neither m1 nor m2 is delivered live
    relay.users.delete(bobId);

    // Deliver two messages via reconcileHistory where m1 is deleted on server and m2 is live
    const m1 = await aliceMessenger.sendText(conversationId, bobId, "first deleted");
    const m2 = await aliceMessenger.sendText(conversationId, bobId, "second kept");
    const aliceMsgs = await aliceMsgStore.listMessages(conversationId);
    const m1Rec = aliceMsgs.find((m) => m.clientMsgId === m1.clientMsgId)!;
    const m2Rec = aliceMsgs.find((m) => m.clientMsgId === m2.clientMsgId)!;

    // Extract m2's encrypted frame from relay (client MESSAGE frame sent by Alice)
    const m2FrameJson = relay.recordedFrames.find(
      (f) => f.includes(`"type":"MESSAGE"`) && f.includes(m2.clientMsgId),
    )!;
    const m2Frame = JSON.parse(m2FrameJson) as { ctype: 1 | 3; body: string };

    await bobMessenger.reconcileHistory(aliceId, [
      {
        id: m1Rec.id,
        conversationId,
        senderId: aliceId,
        clientMsgId: m1.clientMsgId,
        status: "QUEUED",
        currentVersion: 2,
        createdAt: m1Rec.createdAt,
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: m1Rec.id,
            versionNo: 1,
            ctype: 1,
            ciphertext: "",
            action: "CREATE",
            actorId: aliceId,
            createdAt: m1Rec.createdAt,
            erasedAt: "2026-12-01T10:01:00.000000Z",
          },
          {
            id: crypto.randomUUID(),
            messageId: m1Rec.id,
            versionNo: 2,
            ctype: 1,
            ciphertext: "",
            action: "DELETE",
            actorId: aliceId,
            createdAt: "2026-12-01T10:01:00.000000Z",
            erasedAt: "2026-12-01T10:01:00.000000Z",
          },
        ],
      },
      {
        id: m2Rec.id,
        conversationId,
        senderId: aliceId,
        clientMsgId: m2.clientMsgId,
        status: "QUEUED",
        currentVersion: 1,
        createdAt: m2Rec.createdAt,
        deliveredAt: null,
        readAt: null,
        versions: [
          {
            id: crypto.randomUUID(),
            messageId: m2Rec.id,
            versionNo: 1,
            ctype: m2Frame.ctype,
            ciphertext: m2Frame.body,
            action: "CREATE",
            actorId: aliceId,
            createdAt: m2Rec.createdAt,
            erasedAt: null,
          },
        ],
      },
    ]);

    expect((await bobMsgStore.getMessage(m1Rec.id))?.deletedAt).toBe(
      "2026-12-01T10:01:00.000000Z",
    );
    expect(await bobMsgStore.getVersions(m1Rec.id)).toEqual([]);
    const m2Versions = await bobMsgStore.getVersions(m2Rec.id);
    expect(m2Versions).toHaveLength(1);
    expect(decodeMessagePayload(m2Versions[0].plaintext)).toEqual({
      type: "TEXT",
      text: "second kept",
    });
  });
});
