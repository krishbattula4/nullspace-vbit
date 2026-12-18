import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDBSignalStore, areArrayBuffersEqual } from "../crypto/IndexedDBSignalStore";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { maintainPrekeys, wipePrekeyState } from "../crypto/prekeyMaintenance";
import { provisionKeys } from "../crypto/provision";
import type { KeyChangeEvent } from "../crypto/session";
import type { TrustRecord } from "../crypto/verification";
import { API_URL } from "../lib/api";
import {
  encodeClientFrame,
  parseServerFrame,
  type ClientFrame,
  type ServerAckFrame,
  type ServerMessageFrame,
} from "../lib/protocol";
import { MessageStore } from "../store/messageStore";
import { FakeKeyServer } from "../test/fakeKeyServer";
import { monotonicIso } from "../test/monotonicClock";
import { createMessagingSession, type MessagingSession } from "./session";

class FakeRelay {
  public recordedFrames: string[] = [];
  public deliveredMessageFrames: ServerMessageFrame[] = [];
  private sessionsByUser = new Map<string, Set<MessagingSession>>();
  private conversationPeerMap = new Map<string, [string, string]>();

  registerSession(session: MessagingSession): void {
    let set = this.sessionsByUser.get(session.userId);
    if (!set) {
      set = new Set();
      this.sessionsByUser.set(session.userId, set);
    }
    set.add(session);
  }

  unregisterSession(session: MessagingSession): void {
    this.sessionsByUser.get(session.userId)?.delete(session);
  }

  registerConversation(conversationId: string, userA: string, userB: string): void {
    this.conversationPeerMap.set(conversationId, [userA, userB]);
  }

  private getRecipientId(conversationId: string, senderId: string): string | undefined {
    const peers = this.conversationPeerMap.get(conversationId);
    if (!peers) return undefined;
    return peers[0] === senderId ? peers[1] : peers[0];
  }

  async handleSend(senderId: string, frame: ClientFrame): Promise<void> {
    const encoded = encodeClientFrame(frame);
    this.recordedFrames.push(encoded);

    if (frame.type === "MESSAGE") {
      const messageId = crypto.randomUUID();
      const createdAt = monotonicIso();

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

      const senderSessions = Array.from(this.sessionsByUser.get(senderId) ?? []);
      await Promise.all(senderSessions.map((s) => s.handleServerFrame(ackParsed)));

      const recipientId = this.getRecipientId(frame.conversation_id, senderId);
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
      this.deliveredMessageFrames.push(msgParsed);

      if (recipientId) {
        const recipientSessions = Array.from(this.sessionsByUser.get(recipientId) ?? []);
        await Promise.all(recipientSessions.map((s) => s.handleServerFrame(msgParsed)));
      }
    }
  }
}

function stubBundleFetch(keyServer: FakeKeyServer): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), API_URL);
    if (url.pathname.startsWith("/keys/")) {
      return keyServer.authFetch(url.pathname, init);
    }
    throw new Error(`Unexpected real network fetch in test: ${url.toString()}`);
  });
}

describe("messaging/session: createMessagingSession", () => {
  const userIdsToClean = new Set<string>();
  const sessionsToClose: MessagingSession[] = [];

  function newUserId(): string {
    const id = crypto.randomUUID();
    userIdsToClean.add(id);
    return id;
  }

  function trackSession(session: MessagingSession): MessagingSession {
    sessionsToClose.push(session);
    return session;
  }

  afterEach(async () => {
    while (sessionsToClose.length > 0) {
      sessionsToClose.pop()?.close();
    }
    for (const userId of userIdsToClean) {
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
        await new IndexedDBSignalStore(userId).wipe();
      } catch {
        // ignore cleanup error
      }
      try {
        await wipePrekeyState(userId);
      } catch {
        // ignore cleanup error
      }
      // Also wipe trust store
      try {
        const { VerificationStore } = await import("../crypto/verification");
        await new VerificationStore(userId).wipe();
      } catch {
        // ignore cleanup error
      }
    }
    userIdsToClean.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("a. two users A and B exchange encrypted text via fake relay; relay never sees plaintext", async () => {
    const userA = newUserId();
    const userB = newUserId();
    const conversationId = crypto.randomUUID();

    const keyServer = new FakeKeyServer(userA);
    stubBundleFetch(keyServer);

    const relay = new FakeRelay();
    relay.registerConversation(conversationId, userA, userB);

    const sessionA = trackSession(
      createMessagingSession({
        userId: userA,
        authFetch: keyServer.createAuthFetch(userA),
        getToken: () => "token-a",
        sendFrame: (frame) => relay.handleSend(userA, frame),
      }),
    );
    const sessionB = trackSession(
      createMessagingSession({
        userId: userB,
        authFetch: keyServer.createAuthFetch(userB),
        getToken: () => "token-b",
        sendFrame: (frame) => relay.handleSend(userB, frame),
      }),
    );

    relay.registerSession(sessionA);
    relay.registerSession(sessionB);

    expect((await sessionA.publishKeys()).status).toBe("ok");
    expect((await sessionB.publishKeys()).status).toBe("ok");

    const secretText = "meet at the secret observatory at 21:45";
    await sessionA.messenger.sendText(conversationId, userB, secretText);

    const bobMessages = await sessionB.messageStore.listMessages(conversationId);
    expect(bobMessages).toHaveLength(1);
    const bobVersions = await sessionB.messageStore.getVersions(bobMessages[0].id);
    expect(bobVersions).toHaveLength(1);
    expect(decodeMessagePayload(bobVersions[0].plaintext)).toEqual({
      type: "TEXT",
      text: secretText,
    });

    const aliceMessages = await sessionA.messageStore.listMessages(conversationId);
    expect(aliceMessages).toHaveLength(1);
    expect(aliceMessages[0].status).toBe("SENT");

    expect(relay.recordedFrames.length).toBeGreaterThanOrEqual(3);
    const b64Plaintext = btoa(secretText);
    for (const rawFrame of relay.recordedFrames) {
      expect(rawFrame).not.toContain(secretText);
      expect(rawFrame).not.toContain("observatory");
      expect(rawFrame).not.toContain(b64Plaintext);
    }
  });

  it("b. publishKeys uploads once for a fresh user, uploads nothing on second call, and returns failed on server error without throwing", async () => {
    const userA = newUserId();
    const keyServer = new FakeKeyServer(userA);
    stubBundleFetch(keyServer);

    const sessionA = trackSession(
      createMessagingSession({
        userId: userA,
        authFetch: keyServer.createAuthFetch(userA),
        getToken: () => "token-a",
        sendFrame: () => {},
      }),
    );

    const first = await sessionA.publishKeys();
    expect(first).toEqual({ status: "ok", published: true });
    expect(keyServer.putCalls).toBe(1);

    const second = await sessionA.publishKeys();
    expect(second).toEqual({ status: "ok", published: false });
    expect(keyServer.putCalls).toBe(1);

    // Failing server on fresh user returns failed and never throws
    const userFailing = newUserId();
    const failingServer = new FakeKeyServer(userFailing);
    failingServer.putStatus = 500;

    const sessionFail = trackSession(
      createMessagingSession({
        userId: userFailing,
        authFetch: failingServer.createAuthFetch(userFailing),
        getToken: () => "token-fail",
        sendFrame: () => {},
      }),
    );

    const failedRes = await sessionFail.publishKeys();
    expect(failedRes.status).toBe("failed");
    expect(failedRes.published).toBe(false);
  });

  it("c. close() is idempotent and preserves messageStore & signalStore history for a new session", async () => {
    const userA = newUserId();
    const userB = newUserId();
    const conversationId = crypto.randomUUID();
    const keyServer = new FakeKeyServer(userA);
    stubBundleFetch(keyServer);

    const relay = new FakeRelay();
    relay.registerConversation(conversationId, userA, userB);

    const sessionA1 = trackSession(
      createMessagingSession({
        userId: userA,
        authFetch: keyServer.createAuthFetch(userA),
        getToken: () => "token-a",
        sendFrame: (frame) => relay.handleSend(userA, frame),
      }),
    );
    const sessionB = trackSession(
      createMessagingSession({
        userId: userB,
        authFetch: keyServer.createAuthFetch(userB),
        getToken: () => "token-b",
        sendFrame: (frame) => relay.handleSend(userB, frame),
      }),
    );
    relay.registerSession(sessionA1);
    relay.registerSession(sessionB);

    await sessionA1.publishKeys();
    await sessionB.publishKeys();

    await sessionA1.messenger.sendText(conversationId, userB, "persisted message");

    const idKeyBefore = await sessionA1.signalStore.getIdentityKeyPair();
    expect(idKeyBefore).toBeDefined();

    // close() must be idempotent
    sessionA1.close();
    sessionA1.close();

    // New session for the same user reads old history and identity keys
    const sessionA2 = trackSession(
      createMessagingSession({
        userId: userA,
        authFetch: keyServer.createAuthFetch(userA),
        getToken: () => "token-a",
        sendFrame: (frame) => relay.handleSend(userA, frame),
      }),
    );

    const storedMessages = await sessionA2.messageStore.listMessages(conversationId);
    expect(storedMessages).toHaveLength(1);
    const versions = await sessionA2.messageStore.getVersions(storedMessages[0].id);
    expect(decodeMessagePayload(versions[0].plaintext)).toEqual({
      type: "TEXT",
      text: "persisted message",
    });

    const idKeyAfter = await sessionA2.signalStore.getIdentityKeyPair();
    expect(idKeyAfter).toBeDefined();
    expect(areArrayBuffersEqual(idKeyBefore!.pubKey, idKeyAfter!.pubKey)).toBe(true);
  });

  it("d. switching user A to user B closes A's session and keeps databases isolated", async () => {
    const userA = newUserId();
    const userB = newUserId();
    const conversationId = crypto.randomUUID();
    const keyServer = new FakeKeyServer(userA);
    stubBundleFetch(keyServer);

    const sessionA = trackSession(
      createMessagingSession({
        userId: userA,
        authFetch: keyServer.createAuthFetch(userA),
        getToken: () => "token-a",
        sendFrame: () => {},
      }),
    );
    await sessionA.publishKeys();
    await sessionA.messageStore.putMessage({
      id: crypto.randomUUID(),
      conversationId,
      senderId: userA,
      createdAt: monotonicIso(),
      status: "SENT",
      currentVersion: 1,
    });

    const signalCloseSpy = vi.spyOn(sessionA.signalStore, "close");
    const msgCloseSpy = vi.spyOn(sessionA.messageStore, "close");
    const verifyCloseSpy = vi.spyOn(sessionA.verificationStore, "close");

    sessionA.close();
    expect(signalCloseSpy).toHaveBeenCalledTimes(1);
    expect(msgCloseSpy).toHaveBeenCalledTimes(1);
    expect(verifyCloseSpy).toHaveBeenCalledTimes(1);

    const sessionB = trackSession(
      createMessagingSession({
        userId: userB,
        authFetch: keyServer.createAuthFetch(userB),
        getToken: () => "token-b",
        sendFrame: () => {},
      }),
    );

    expect(sessionB.signalStore.dbName).not.toBe(sessionA.signalStore.dbName);
    expect(sessionB.messageStore.dbName).not.toBe(sessionA.messageStore.dbName);
    expect(sessionB.verificationStore.dbName).not.toBe(sessionA.verificationStore.dbName);

    expect(await sessionB.messageStore.listMessages(conversationId)).toHaveLength(0);
    expect(await sessionB.signalStore.getIdentityKeyPair()).toBeUndefined();
  });

  it("e. onKeyChanged fires when peer B re-provisions new keys", async () => {
    const userA = newUserId();
    const userB = newUserId();
    const conversationId = crypto.randomUUID();
    const keyServer = new FakeKeyServer(userA);
    stubBundleFetch(keyServer);

    const relay = new FakeRelay();
    relay.registerConversation(conversationId, userA, userB);

    const sessionA = trackSession(
      createMessagingSession({
        userId: userA,
        authFetch: keyServer.createAuthFetch(userA),
        getToken: () => "token-a",
        sendFrame: (frame) => relay.handleSend(userA, frame),
      }),
    );
    const sessionB1 = trackSession(
      createMessagingSession({
        userId: userB,
        authFetch: keyServer.createAuthFetch(userB),
        getToken: () => "token-b",
        sendFrame: (frame) => relay.handleSend(userB, frame),
      }),
    );
    relay.registerSession(sessionA);
    relay.registerSession(sessionB1);

    await sessionA.publishKeys();
    await sessionB1.publishKeys();

    // Establish initial session and trust record
    await sessionA.messenger.sendText(conversationId, userB, "hello b1");
    await sessionB1.messenger.sendText(conversationId, userA, "hello a1");
    await sessionA.verificationStore.markVerified(userB);

    const bobOldKey = (await sessionB1.signalStore.getIdentityKeyPair())!.pubKey;

    const keyChangeCallbacks: { event: KeyChangeEvent; record: TrustRecord }[] = [];
    const unsubscribe = sessionA.onKeyChanged((event, record) => {
      keyChangeCallbacks.push({ event, record });
    });

    // Re-provision Bob on a fresh device (wipe old signal + prekey stores, keep keyServer)
    relay.unregisterSession(sessionB1);
    sessionB1.close();
    await sessionB1.signalStore.wipe();
    await wipePrekeyState(userB);

    const sessionB2 = trackSession(
      createMessagingSession({
        userId: userB,
        authFetch: keyServer.createAuthFetch(userB),
        getToken: () => "token-b2",
        sendFrame: (frame) => relay.handleSend(userB, frame),
      }),
    );
    relay.registerSession(sessionB2);
    // Explicit device re-provisioning (ensureKeysPublished refuses to silently overwrite server keys per NN5)
    const bobAuthFetch = keyServer.createAuthFetch(userB);
    const { bundle } = await provisionKeys(userB, sessionB2.signalStore);
    const putRes = await bobAuthFetch("/keys/bundle", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(putRes.ok).toBe(true);
    await maintainPrekeys({ userId: userB, store: sessionB2.signalStore, authFetch: bobAuthFetch });

    const bobNewKey = (await sessionB2.signalStore.getIdentityKeyPair())!.pubKey;
    expect(areArrayBuffersEqual(bobOldKey, bobNewKey)).toBe(false);

    // New Bob sends a message to Alice
    await sessionB2.messenger.sendText(conversationId, userA, "I reinstalled");

    expect(keyChangeCallbacks).toHaveLength(1);
    expect(keyChangeCallbacks[0].event.peerId).toBe(userB);
    expect(keyChangeCallbacks[0].event.direction).toBe("incoming");
    expect(areArrayBuffersEqual(keyChangeCallbacks[0].event.previousKey!, bobOldKey)).toBe(true);
    expect(areArrayBuffersEqual(keyChangeCallbacks[0].event.newKey, bobNewKey)).toBe(true);
    expect(keyChangeCallbacks[0].record.state).toBe("KEY_CHANGED");

    // Unsubscribe stops further notifications
    unsubscribe();
  });

  it("g. two sessions of the same user (two tabs) both receive the same MESSAGE frame; stores one decrypted message", async () => {
    const userA = newUserId();
    const userB = newUserId();
    const conversationId = crypto.randomUUID();
    const keyServer = new FakeKeyServer(userA);
    stubBundleFetch(keyServer);

    // FIFO Web Locks stand-in shared by both tabs of userB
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

    const relay = new FakeRelay();
    relay.registerConversation(conversationId, userA, userB);

    const sessionA = trackSession(
      createMessagingSession({
        userId: userA,
        authFetch: keyServer.createAuthFetch(userA),
        getToken: () => "token-a",
        sendFrame: (frame) => relay.handleSend(userA, frame),
      }),
    );
    const tab1 = trackSession(
      createMessagingSession({
        userId: userB,
        authFetch: keyServer.createAuthFetch(userB),
        getToken: () => "token-b1",
        sendFrame: (frame) => relay.handleSend(userB, frame),
      }),
    );
    const tab2 = trackSession(
      createMessagingSession({
        userId: userB,
        authFetch: keyServer.createAuthFetch(userB),
        getToken: () => "token-b2",
        sendFrame: (frame) => relay.handleSend(userB, frame),
      }),
    );

    relay.registerSession(sessionA);
    relay.registerSession(tab1);
    relay.registerSession(tab2);

    await sessionA.publishKeys();
    await tab1.publishKeys();

    const failures: unknown[] = [];
    tab1.messenger.on("decryptFailed", (e) => {
      failures.push(e);
    });
    tab2.messenger.on("decryptFailed", (e) => {
      failures.push(e);
    });

    await sessionA.messenger.sendText(conversationId, userB, "delivered to two tabs");

    expect(failures).toHaveLength(0);
    expect(lockNames).toContain(`nullspace-peer-${userB}-${userA}`);

    const tab1Messages = await tab1.messageStore.listMessages(conversationId);
    const tab2Messages = await tab2.messageStore.listMessages(conversationId);
    expect(tab1Messages).toHaveLength(1);
    expect(tab2Messages).toHaveLength(1);
    expect(tab1Messages[0].id).toBe(tab2Messages[0].id);
    expect(tab1Messages[0].decryptFailed).not.toBe(true);

    const versions = await tab1.messageStore.getVersions(tab1Messages[0].id);
    expect(versions).toHaveLength(1);
    expect(decodeMessagePayload(versions[0].plaintext)).toEqual({
      type: "TEXT",
      text: "delivered to two tabs",
    });
  });
});
