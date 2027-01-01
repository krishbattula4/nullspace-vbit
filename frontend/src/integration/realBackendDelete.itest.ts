/**
 * Integration check: delete before read against the real backend over HTTP and WebSocket.
 * NOT part of `npm test`. Run via `python scripts/integration_check.py`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncConversationHistory } from "../crypto/historySync";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { readFrame, encodeClientFrame } from "../lib/protocol";
import { API, Client, MARKER, waitFor } from "./itestClient";

async function latestText(client: Client, messageId: string): Promise<string | null> {
  const versions = await client.messages.getVersions(messageId);
  const latest = versions[versions.length - 1];
  if (!latest || !latest.plaintext) return null;
  const payload = decodeMessagePayload(latest.plaintext);
  return payload.type === "TEXT" ? payload.text : null;
}

describe("deleting a message before read against the real backend", () => {
  let alice: Client;
  let bob: Client;
  let conversationId = "";

  beforeAll(async () => {
    expect(API, "VITE_ITEST_API must be set; run scripts/integration_check.py").not.toBe("");
    alice = await Client.register("del_alice");
    bob = await Client.register("del_bob");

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

  it("D1. deletes an edited unread message, erases server ciphertext, and syncs tombstone to both users", async () => {
    const v1 = `${MARKER} del D1 v1`;
    const v2 = `${MARKER} del D1 v2`;

    const acksBefore = alice.acks.length;
    const { clientMsgId } = await alice.messenger.sendText(conversationId, bob.userId, v1);
    await waitFor("alice receives ACK for D1", () => alice.acks.length === acksBefore + 1);

    let msgId = "";
    await waitFor("alice D1 confirmed", async () => {
      const rec = await alice.messages.getByClientMsgId(clientMsgId);
      if (!rec || rec.id === clientMsgId) return false;
      msgId = rec.id;
      return true;
    });

    await waitFor("bob receives D1 v1", async () => (await latestText(bob, msgId)) === v1);

    await alice.messenger.sendEdit(conversationId, bob.userId, msgId, v2);
    await waitFor("bob receives D1 v2", async () => (await latestText(bob, msgId)) === v2);

    // Wait for server to store v2 then confirm pending edit on Alice
    const pending = await alice.messages.getPendingEdit(msgId);
    expect(pending).toBeDefined();
    await waitFor("alice confirms D1 v2", async () => {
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
      const found = body.find((m) => m.id === msgId);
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

    await alice.messenger.sendDelete(bob.userId, msgId);

    await waitFor("both alice and bob mark D1 deleted", async () => {
      const aRec = await alice.messages.getMessage(msgId);
      const bRec = await bob.messages.getMessage(msgId);
      return Boolean(aRec?.deletedAt && bRec?.deletedAt);
    });

    const aRec = await alice.messages.getMessage(msgId);
    const bRec = await bob.messages.getMessage(msgId);
    expect(aRec?.deletedAt).toBe(bRec?.deletedAt);
    expect(await latestText(alice, msgId)).toBeNull();
    expect(await latestText(bob, msgId)).toBeNull();

    // Server history has zero ciphertext on every version
    const histRes = await alice.authFetch(`/conversations/${conversationId}/messages?limit=50`);
    expect(histRes.status).toBe(200);
    const histMsg = ((await histRes.json()) as Array<{
      id: string;
      versions: Array<{ ciphertext: string; erased_at: string | null }>;
    }>).find((m) => m.id === msgId);
    expect(histMsg).toBeDefined();
    expect(histMsg!.versions.length).toBe(3);
    for (const v of histMsg!.versions) {
      expect(v.ciphertext).toBe("");
      expect(v.erased_at).not.toBeNull();
    }
  });

  it("D2. refuses deleting a read message with already_read", async () => {
    const text = `${MARKER} del D2 read`;
    const acksBefore = alice.acks.length;
    const { clientMsgId } = await alice.messenger.sendText(conversationId, bob.userId, text);
    await waitFor("alice receives ACK for D2", () => alice.acks.length === acksBefore + 1);

    let msgId = "";
    await waitFor("alice D2 confirmed", async () => {
      const rec = await alice.messages.getByClientMsgId(clientMsgId);
      if (!rec || rec.id === clientMsgId) return false;
      msgId = rec.id;
      return true;
    });
    await waitFor("bob receives D2", async () => (await latestText(bob, msgId)) === text);

    // Bob marks message read over WS
    const raw = encodeClientFrame(readFrame(msgId));
    bob.wire.push(raw);
    bob.socket!.send(raw);
    await waitFor("alice sees READ", async () => (await alice.messages.getMessage(msgId))?.status === "READ");

    await expect(alice.messenger.sendDelete(bob.userId, msgId)).rejects.toMatchObject({
      code: "already_read",
    });
    expect(await latestText(bob, msgId)).toBe(text);
  });

  it("D3. offline recipient: delete 1st message, keep 2nd; on sync 2nd decrypts and 1st is never shown", async () => {
    await bob.disconnect();

    const m1Text = `${MARKER} del D3 deleted first`;
    const m2Text = `${MARKER} del D3 kept second`;

    const acksBefore = alice.acks.length;
    const { clientMsgId: c1 } = await alice.messenger.sendText(conversationId, bob.userId, m1Text);
    const { clientMsgId: c2 } = await alice.messenger.sendText(conversationId, bob.userId, m2Text);
    await waitFor("alice receives both ACKs for D3", () => alice.acks.length === acksBefore + 2);

    let m1Id = "";
    let m2Id = "";
    await waitFor("alice both D3 confirmed", async () => {
      const r1 = await alice.messages.getByClientMsgId(c1);
      const r2 = await alice.messages.getByClientMsgId(c2);
      if (!r1 || r1.id === c1 || !r2 || r2.id === c2) return false;
      m1Id = r1.id;
      m2Id = r2.id;
      return true;
    });

    await alice.messenger.sendDelete(bob.userId, m1Id);
    await waitFor("alice sees m1 deleted", async () => Boolean((await alice.messages.getMessage(m1Id))?.deletedAt));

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
    expect((await bob.messages.getMessage(m1Id))?.deletedAt).toBeDefined();
    expect(await latestText(bob, m1Id)).toBeNull();
    expect(await latestText(bob, m2Id)).toBe(m2Text);
  });
});
