/**
 * Integration check: message editing against the real backend over HTTP and WebSocket.
 *
 * NOT part of `npm test`. Run via `python scripts/integration_check.py` from the repository root
 * with Node 22 or newer. The tests run in order and share one conversation.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncConversationHistory } from "../crypto/historySync";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { editFrame, encodeClientFrame } from "../lib/protocol";
import { API, Client, MARKER, waitFor } from "./itestClient";

async function latestText(client: Client, messageId: string): Promise<string | null> {
  const versions = await client.messages.getVersions(messageId);
  const latest = versions[versions.length - 1];
  if (!latest || !latest.plaintext) return null;
  const payload = decodeMessagePayload(latest.plaintext);
  return payload.type === "TEXT" ? payload.text : null;
}

describe("editing a message against the real backend", () => {
  let alice: Client;
  let bob: Client;
  let conversationId = "";
  let e1MsgId = "";
  let e1LatestText = "";

  beforeAll(async () => {
    expect(API, "VITE_ITEST_API must be set; run scripts/integration_check.py").not.toBe("");
    alice = await Client.register("edit_alice");
    bob = await Client.register("edit_bob");

    for (const client of [alice, bob]) {
      const pub = await client.publishKeys();
      expect(pub, JSON.stringify(pub)).toMatchObject({ status: "ok", published: true });
    }

    const res = await alice.authFetch("/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ peer_id: bob.userId }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    conversationId = ((await res.json()) as { id: string }).id;

    await alice.connect();
    await bob.connect();
  });

  afterAll(async () => {
    for (const client of [alice, bob]) {
      if (!client) continue;
      await client.disconnect();
      await client.wipeDevice();
    }
  });

  it("E1. edits a delivered message and updates both sender and recipient", async () => {
    const v1Text = `${MARKER} edit E1 v1`;
    const v2Text = `${MARKER} edit E1 v2`;

    const acksBefore = alice.acks.length;
    const { clientMsgId } = await alice.messenger.sendText(conversationId, bob.userId, v1Text);
    await waitFor("alice receives ACK for E1", () => alice.acks.length === acksBefore + 1);

    let msgId = "";
    await waitFor("alice E1 message is confirmed with server id", async () => {
      const rec = await alice.messages.getByClientMsgId(clientMsgId);
      if (!rec || rec.id === clientMsgId) return false;
      msgId = rec.id;
      return true;
    });

    await waitFor("bob receives E1 v1", async () => (await latestText(bob, msgId)) === v1Text);

    const editResult = await alice.messenger.sendEdit(conversationId, bob.userId, msgId, v2Text);
    expect(editResult).toEqual({ versionNo: 2 });

    await waitFor("bob receives E1 v2", async () => (await latestText(bob, msgId)) === v2Text);
    expect(await latestText(alice, msgId)).toBe(v2Text);
    expect(alice.errors).toEqual([]);
    expect(bob.problems).toEqual([]);

    e1MsgId = msgId;
    e1LatestText = v2Text;
  });

  it("E2. two more edits leave both alice and bob with versions [1,2,3,4] and the latest text", async () => {
    const v3Text = `${MARKER} edit E2 v3`;
    const v4Text = `${MARKER} edit E2 v4`;

    async function confirmLatestPending(messageId: string): Promise<void> {
      const pending = await alice.messages.getPendingEdit(messageId);
      expect(pending).toBeDefined();
      await waitFor("server stores pending edit version", async () => {
        const res = await alice.authFetch(`/conversations/${conversationId}/messages?limit=50`);
        if (!res.ok) return false;
        const body = (await res.json()) as Array<{
          id: string;
          conversation_id: string;
          sender_id: string;
          client_msg_id: string | null;
          status: "SENT" | "QUEUED" | "DELIVERED";
          current_version: number;
          created_at: string;
          delivered_at: string | null;
          read_at: string | null;
          versions: Array<{
            id: string;
            message_id: string;
            version_no: number;
            ctype: 1 | 3;
            ciphertext: string;
            action: "CREATE" | "EDIT" | "DELETE" | "RETRACT";
            actor_id: string;
            created_at: string;
            erased_at: string | null;
          }>;
        }>;
        const found = body.find((m) => m.id === messageId);
        if (!found) return false;
        const outcome = await alice.messenger.confirmEditFromHistory(pending!, {
          id: found.id,
          conversationId: found.conversation_id,
          senderId: found.sender_id,
          clientMsgId: found.client_msg_id,
          status: found.status,
          currentVersion: found.current_version,
          createdAt: found.created_at,
          deliveredAt: found.delivered_at,
          readAt: found.read_at,
          versions: found.versions.map((v) => ({
            id: v.id,
            messageId: v.message_id,
            versionNo: v.version_no,
            ctype: v.ctype,
            ciphertext: v.ciphertext,
            action: v.action,
            actorId: v.actor_id,
            createdAt: v.created_at,
            erasedAt: v.erased_at,
          })),
        });
        return outcome === "confirmed";
      });
    }

    // Confirm E1's pending edit before sending v3 (single unconfirmed edit per message).
    await confirmLatestPending(e1MsgId);

    const res3 = await alice.messenger.sendEdit(conversationId, bob.userId, e1MsgId, v3Text);
    expect(res3).toEqual({ versionNo: 3 });
    await expect(
      alice.messenger.sendEdit(conversationId, bob.userId, e1MsgId, v4Text),
    ).rejects.toMatchObject({ code: "edit_pending" });

    await confirmLatestPending(e1MsgId);

    const res4 = await alice.messenger.sendEdit(conversationId, bob.userId, e1MsgId, v4Text);
    expect(res4).toEqual({ versionNo: 4 });
    await confirmLatestPending(e1MsgId);

    await waitFor("bob has all 4 versions and latest text", async () => {
      const versions = await bob.messages.getVersions(e1MsgId);
      return versions.length === 4 && (await latestText(bob, e1MsgId)) === v4Text;
    });

    const bobVersions = await bob.messages.getVersions(e1MsgId);
    const aliceVersions = await alice.messages.getVersions(e1MsgId);
    expect(bobVersions.map((v) => v.versionNo)).toEqual([1, 2, 3, 4]);
    expect(aliceVersions.map((v) => v.versionNo)).toEqual([1, 2, 3, 4]);
    expect(await latestText(bob, e1MsgId)).toBe(v4Text);
    expect(await latestText(alice, e1MsgId)).toBe(v4Text);

    e1LatestText = v4Text;
  });

  it("E3. bob recovers edited message from history after reconnecting", async () => {
    await bob.disconnect();

    const v1Text = `${MARKER} edit E3 offline v1`;
    const v2Text = `${MARKER} edit E3 offline v2`;

    const acksBefore = alice.acks.length;
    const { clientMsgId } = await alice.messenger.sendText(conversationId, bob.userId, v1Text);
    await waitFor("alice receives ACK for E3", () => alice.acks.length === acksBefore + 1);

    let offlineMsgId = "";
    await waitFor("alice E3 message is confirmed with server id", async () => {
      const rec = await alice.messages.getByClientMsgId(clientMsgId);
      if (!rec || rec.id === clientMsgId) return false;
      offlineMsgId = rec.id;
      return true;
    });

    const editResult = await alice.messenger.sendEdit(conversationId, bob.userId, offlineMsgId, v2Text);
    expect(editResult).toEqual({ versionNo: 2 });

    await waitFor("server stores edit version 2 before bob syncs", async () => {
      const res = await alice.authFetch(`/conversations/${conversationId}/messages?limit=50`);
      if (!res.ok) return false;
      const body = (await res.json()) as Array<{ id: string; current_version: number }>;
      return body.some((m) => m.id === offlineMsgId && m.current_version === 2);
    });

    await bob.login();
    await bob.connect();

    const sync = await syncConversationHistory({
      messenger: bob.messenger,
      messages: bob.messages,
      conversationId,
      peerId: alice.userId,
      authFetch: bob.authFetch,
    });
    expect(sync.status, JSON.stringify(sync)).toBe("ok");
    expect(await latestText(bob, offlineMsgId)).toBe(v2Text);
  });

  it("E4. bob cannot edit alice's message locally or over the wire", async () => {
    await expect(
      bob.messenger.sendEdit(
        conversationId,
        alice.userId,
        e1MsgId,
        `${MARKER} edit E4 client rejected`,
      ),
    ).rejects.toMatchObject({ code: "not_sender" });

    const errsBefore = bob.errors.length;
    const encrypted = await bob.sessions.encrypt(
      alice.userId,
      JSON.stringify({ type: "TEXT", text: `${MARKER} edit E4 forbidden wire` }),
    );
    const raw = encodeClientFrame(editFrame(e1MsgId, encrypted.type, encrypted.body));
    bob.wire.push(raw);
    bob.socket!.send(raw);

    await waitFor("bob receives forbidden error", () => bob.errors.length === errsBefore + 1);
    expect(bob.errors[errsBefore]).toBe("forbidden");
    expect(await latestText(alice, e1MsgId)).toBe(e1LatestText);
  });

  it("E5. server-rejected edit does not overwrite alice's local latest text and both users keep [1]", async () => {
    const originalText = `${MARKER} edit E5 original`;
    const rejectedText = `${MARKER} edit E5 rejected`;

    const bobAcksBefore = bob.acks.length;
    const { clientMsgId } = await bob.messenger.sendText(conversationId, alice.userId, originalText);
    await waitFor("bob receives ACK for E5", () => bob.acks.length === bobAcksBefore + 1);

    let bobMsgId = "";
    await waitFor("bob E5 message is confirmed with server id", async () => {
      const rec = await bob.messages.getByClientMsgId(clientMsgId);
      if (!rec || rec.id === clientMsgId) return false;
      bobMsgId = rec.id;
      return true;
    });

    await waitFor(
      "alice receives E5 original message",
      async () => (await latestText(alice, bobMsgId)) === originalText,
    );

    const rec = await alice.messages.getMessage(bobMsgId);
    expect(rec).toBeDefined();
    await alice.messages.putMessage({ ...rec!, senderId: alice.userId, status: "SENT" });

    const errsBefore = alice.errors.length;
    await alice.messenger.sendEdit(conversationId, bob.userId, bobMsgId, rejectedText);
    await waitFor("alice receives forbidden error for E5", () => alice.errors.length === errsBefore + 1);
    expect(alice.errors[errsBefore]).toBe("forbidden");

    await waitFor(
      "alice restores original text after rejection",
      async () =>
        (await latestText(alice, bobMsgId)) === originalText &&
        (await alice.messages.getPendingEdit(bobMsgId)) === undefined,
    );
    const aliceVersions = await alice.messages.getVersions(bobMsgId);
    const bobVersions = await bob.messages.getVersions(bobMsgId);
    expect(aliceVersions.map((v) => v.versionNo)).toEqual([1]);
    expect(bobVersions.map((v) => v.versionNo)).toEqual([1]);
    expect(await latestText(alice, bobMsgId)).toBe(originalText);
    expect(await latestText(bob, bobMsgId)).toBe(originalText);
  });
});
