/**
 * Integration check: the real client crypto engine against the real backend over HTTP and WebSocket.
 *
 * NOT part of `npm test`. Run it with `python scripts/integration_check.py` from the repository
 * root, which starts the backend on a temporary database, runs this file and then scans the
 * database for plaintext. The tests run in order and share state, like one real session.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpBundleProvider } from "../crypto/bundleProvider";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { ensureKeysPublished } from "../crypto/keyPublisher";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { syncConversationHistory } from "../crypto/historySync";
import { safetyNumberWith } from "../crypto/safetyNumber";
import { SecureMessenger } from "../crypto/secureMessaging";
import { SessionManager } from "../crypto/session";
import { attachVerification, VerificationStore } from "../crypto/verification";
import { maintainPrekeys, wipePrekeyState } from "../crypto/prekeyMaintenance";
import { provisionKeys } from "../crypto/provision";
import { encodeClientFrame, parseServerFrame, type ClientFrame } from "../lib/protocol";
import { createChatApi } from "../lib/chatApi";
import { createWsClient } from "../lib/wsClient";
import { createEncryptedTransport } from "../messaging/encryptedTransport";
import { createMessagingSession } from "../messaging/session";
import { MessageStore } from "../store/messageStore";

const API = String(import.meta.env.VITE_ITEST_API ?? "");
const WS = API.replace(/^http/, "ws") + "/ws";
const PASSWORD = "integration-password-1";
// Every secret contains this marker; the runner scans the whole database for it afterwards.
const MARKER = "NSPLAINTEXT";

async function waitFor(what: string, condition: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

class Client {
  userId = "";
  username = "";
  token = "";
  signal!: IndexedDBSignalStore;
  messages!: MessageStore;
  trust!: VerificationStore;
  sessions!: SessionManager;
  messenger!: SecureMessenger;
  socket: WebSocket | null = null;
  /** Frames the client could not parse, and errors thrown while handling frames. */
  problems: string[] = [];
  /** Every frame this client sent or received, as it appeared on the wire. */
  wire: string[] = [];
  errors: string[] = [];
  acks: string[] = [];
  private chain: Promise<void> = Promise.resolve();

  authFetch = (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    return fetch(`${API}${path}`, { ...init, headers });
  };

  static async register(prefix: string): Promise<Client> {
    const client = new Client();
    client.username = `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
    const created = await fetch(`${API}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: client.username, password: PASSWORD }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    client.userId = ((await created.json()) as { user_id: string }).user_id;
    await client.login();
    client.openStores();
    return client;
  }

  async login(): Promise<void> {
    const res = await fetch(`${API}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: this.username, password: PASSWORD }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    this.token = ((await res.json()) as { access_token: string }).access_token;
  }

  openStores(): void {
    this.signal = new IndexedDBSignalStore(this.userId);
    this.messages = new MessageStore(this.userId);
    this.trust = new VerificationStore(this.userId);
    this.sessions = new SessionManager(
      this.userId,
      this.signal,
      new HttpBundleProvider(API, () => this.token),
    );
    attachVerification(this.sessions, this.trust);
    this.messenger = new SecureMessenger({
      userId: this.userId,
      sessions: this.sessions,
      messages: this.messages,
      send: (frame: ClientFrame) => {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
          throw new Error("socket is not open");
        }
        const text = encodeClientFrame(frame);
        this.wire.push(text);
        this.socket.send(text);
      },
    });
  }

  async publishKeys() {
    return ensureKeysPublished({ userId: this.userId, store: this.signal, authFetch: this.authFetch });
  }

  async connect(): Promise<void> {
    const socket = new WebSocket(WS);
    let authenticated = false;
    await new Promise<void>((resolve, reject) => {
      socket.onerror = () => reject(new Error("websocket failed to connect"));
      socket.onopen = () => socket.send(JSON.stringify({ type: "AUTH", token: this.token }));
      socket.onmessage = (event) => {
        const text = String(event.data);
        this.wire.push(text);
        let frame: ReturnType<typeof parseServerFrame>;
        try {
          frame = parseServerFrame(text);
        } catch (err) {
          this.problems.push(`unparseable server frame ${text}: ${String(err)}`);
          return;
        }
        if (frame.type === "AUTH_OK") {
          authenticated = true;
          resolve();
          return;
        }
        if (frame.type === "PING") {
          socket.send(JSON.stringify({ type: "PONG" }));
          return;
        }
        if (frame.type === "PONG") return;
        if (frame.type === "ERROR") this.errors.push(frame.code);
        if (frame.type === "ACK") this.acks.push(frame.status);
        const serverFrame = frame;
        this.chain = this.chain
          .then(() => this.messenger.onServerFrame(serverFrame))
          .catch((err) => {
            this.problems.push(`handler threw: ${String(err)}`);
          });
      };
      socket.onclose = (event) => {
        if (!authenticated) reject(new Error(`closed before AUTH_OK: ${event.code} ${event.reason}`));
      };
    });
    this.socket = socket;
  }

  async disconnect(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      socket.addEventListener("close", () => resolve());
      socket.close();
    });
  }

  /** Decoded text of the newest version of every message in a conversation, oldest first. */
  async texts(conversationId: string): Promise<string[]> {
    const records = await this.messages.listMessages(conversationId, { limit: 200 });
    const out: string[] = [];
    for (const record of [...records].reverse()) {
      const versions = await this.messages.getVersions(record.id);
      const latest = versions[versions.length - 1];
      if (!latest) continue;
      const payload = decodeMessagePayload(latest.plaintext);
      if (payload.type === "TEXT") out.push(payload.text);
    }
    return out;
  }

  async wipeDevice(): Promise<void> {
    await this.signal.wipe();
    await this.messages.wipe();
    await this.trust.wipe();
    await wipePrekeyState(this.userId);
  }
}

describe("client engine against the real backend", () => {
  let alice: Client;
  let bob: Client;
  let conversationId = "";

  beforeAll(async () => {
    expect(API, "VITE_ITEST_API must be set; run scripts/integration_check.py").not.toBe("");
    alice = await Client.register("alice");
    bob = await Client.register("bob");
  });

  afterAll(async () => {
    for (const client of [alice, bob]) {
      if (!client) continue;
      await client.disconnect();
      await client.wipeDevice();
    }
  });

  it("1. both users publish their keys to the real key directory", async () => {
    for (const client of [alice, bob]) {
      const result = await client.publishKeys();
      expect(result, JSON.stringify(result)).toMatchObject({ status: "ok", published: true });
      const count = await (await client.authFetch("/keys/count")).json();
      expect(count.one_time_prekeys).toBeGreaterThanOrEqual(20);
    }
  });

  it("2. alice finds bob and opens a conversation", async () => {
    const search = await alice.authFetch(`/users/search?q=${bob.username}`);
    expect(search.status).toBe(200);
    expect(JSON.stringify(await search.json())).toContain(bob.userId);
    const res = await alice.authFetch("/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ peer_id: bob.userId }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    conversationId = ((await res.json()) as { id: string }).id;
  });

  it("3. encrypted messages travel both ways over the real socket", async () => {
    await alice.connect();
    await bob.connect();

    await alice.messenger.sendText(conversationId, bob.userId, `${MARKER} hello bob`);
    await waitFor("bob receives the first message", async () => (await bob.texts(conversationId)).length === 1);
    await waitFor("alice is acknowledged", () => alice.acks.length === 1);

    await bob.messenger.sendText(conversationId, alice.userId, `${MARKER} hello alice`);
    await waitFor("alice receives the reply", async () => (await alice.texts(conversationId)).length === 2);

    for (let i = 0; i < 5; i++) {
      await alice.messenger.sendText(conversationId, bob.userId, `${MARKER} burst ${i}`);
    }
    await waitFor("bob receives the burst", async () => (await bob.texts(conversationId)).length === 7);

    const expected = [
      `${MARKER} hello bob`,
      `${MARKER} hello alice`,
      ...[0, 1, 2, 3, 4].map((i) => `${MARKER} burst ${i}`),
    ];
    expect(await bob.texts(conversationId)).toEqual(expected);
    expect(await alice.texts(conversationId)).toEqual(expected);
    expect(await bob.messenger.listFailed(conversationId)).toHaveLength(0);
  });

  it("4. nothing readable ever appeared on the wire", () => {
    const traffic = [...alice.wire, ...bob.wire].join("\n");
    expect(traffic).not.toContain(MARKER);
    expect(traffic).not.toContain(btoa(MARKER).slice(0, 12));
  });

  it("5. both sides compute the same safety number", async () => {
    const fromAlice = await safetyNumberWith(alice.signal, alice.userId, bob.userId);
    const fromBob = await safetyNumberWith(bob.signal, bob.userId, alice.userId);
    expect(fromAlice?.digits).toMatch(/^\d{60}$/);
    expect(fromBob?.digits).toBe(fromAlice?.digits);
  });

  it("6. messages sent while bob is offline are recovered from history", async () => {
    await bob.disconnect();
    const acksBefore = alice.acks.length;
    for (let i = 0; i < 3; i++) {
      await alice.messenger.sendText(conversationId, bob.userId, `${MARKER} offline ${i}`);
    }
    await waitFor("alice gets three acknowledgements", () => alice.acks.length === acksBefore + 3);
    expect(alice.acks.slice(-3)).toEqual(["QUEUED", "QUEUED", "QUEUED"]);

    await bob.connect();
    const sync = await syncConversationHistory({
      messenger: bob.messenger,
      messages: bob.messages,
      conversationId,
      peerId: alice.userId,
      authFetch: bob.authFetch,
    });
    expect(sync.status, JSON.stringify(sync)).toBe("ok");
    if (sync.status === "ok") {
      expect(sync.result.failures).toBe(0);
      expect(sync.result.decrypted).toBe(3);
    }
    const texts = await bob.texts(conversationId);
    expect(texts.slice(-3)).toEqual([0, 1, 2].map((i) => `${MARKER} offline ${i}`));
  });

  it("7. a second sync changes nothing, and the chat continues", async () => {
    const again = await syncConversationHistory({
      messenger: bob.messenger,
      messages: bob.messages,
      conversationId,
      peerId: alice.userId,
      authFetch: bob.authFetch,
    });
    expect(again.status).toBe("ok");
    if (again.status === "ok") expect(again.result.decrypted).toBe(0);

    await alice.messenger.sendText(conversationId, bob.userId, `${MARKER} after sync`);
    await waitFor("bob receives a live message after syncing", async () =>
      (await bob.texts(conversationId)).includes(`${MARKER} after sync`),
    );
  });

  it("8. an outsider cannot post into the conversation", async () => {
    const mallory = await Client.register("mallory");
    try {
      await mallory.publishKeys();
      await mallory.connect();
      const { clientMsgId } = await mallory.messenger.sendText(conversationId, bob.userId, `${MARKER} intrusion`);
      await waitFor("mallory is refused", () => mallory.errors.length === 1);
      expect(mallory.errors).toEqual(["conversation_not_found"]);
      await waitFor("the message is marked failed", async () => {
        const record = await mallory.messages.getMessage(clientMsgId);
        return record?.status === "FAILED";
      });
      expect(mallory.problems).toEqual([]);
    } finally {
      await mallory.disconnect();
      await mallory.wipeDevice();
    }
  });

  it("9. when bob moves to a new device, alice is warned that the key changed", async () => {
    expect((await alice.trust.get(bob.userId))?.state).toBe("UNVERIFIED");
    await alice.trust.markVerified(bob.userId);

    await bob.disconnect();
    await bob.wipeDevice();
    bob.openStores();
    // Automatic startup on a new device refuses to silently overwrite Bob's published identity key (NN5).
    const autoPublished = await bob.publishKeys();
    expect(autoPublished, JSON.stringify(autoPublished)).toMatchObject({
      status: "missing_local_keys",
      published: false,
    });
    // Explicit device re-provisioning generates and uploads Bob's new identity key bundle.
    const { bundle } = await provisionKeys(bob.userId, bob.signal);
    const putRes = await bob.authFetch("/keys/bundle", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(putRes.status, await putRes.clone().text()).toBe(200);
    await maintainPrekeys({ userId: bob.userId, store: bob.signal, authFetch: bob.authFetch });
    await bob.connect();

    await bob.messenger.sendText(conversationId, alice.userId, `${MARKER} new phone`);
    await waitFor("alice receives the message from the new device", async () =>
      (await alice.texts(conversationId)).includes(`${MARKER} new phone`),
    );
    expect((await alice.trust.get(bob.userId))?.state).toBe("KEY_CHANGED");

    await alice.messenger.sendText(conversationId, bob.userId, `${MARKER} welcome back`);
    await waitFor("bob's new device receives the answer", async () =>
      (await bob.texts(conversationId)).includes(`${MARKER} welcome back`),
    );
  });

  it("10. no client ever received a frame it could not handle", () => {
    expect(alice.problems).toEqual([]);
    expect(bob.problems).toEqual([]);
    expect(alice.errors).toEqual([]);
    expect(bob.errors).toEqual([]);
  });

  it("11. a retried refresh is not treated as theft", async () => {
    const username = `grace_${Math.random().toString(36).slice(2, 9)}`;
    const reg = await fetch(`${API}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(reg.status, await reg.clone().text()).toBe(201);

    const login = await fetch(`${API}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(login.status, await login.clone().text()).toBe(200);
    const { refresh_token: tokenA } = (await login.json()) as { refresh_token: string };

    const first = await fetch(`${API}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: tokenA }),
    });
    expect(first.status, await first.clone().text()).toBe(200);

    const retry = await fetch(`${API}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: tokenA }),
    });
    expect(retry.status, await retry.clone().text()).toBe(200);
    const retryBody = (await retry.json()) as { access_token: string; refresh_token: string };

    const followup = await fetch(`${API}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: retryBody.refresh_token }),
    });
    expect(followup.status, await followup.clone().text()).toBe(200);
    const newest = (await followup.json()) as { access_token: string };

    const me = await fetch(`${API}/auth/me`, {
      headers: { Authorization: `Bearer ${newest.access_token}` },
    });
    expect(me.status, await me.clone().text()).toBe(200);
  });

  it("12. app encryptedTransport over WsClient keeps secret marker absent from wire, DB, and server log", async () => {
    async function registerAccount(prefix: string) {
      const username = `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
      const reg = await fetch(`${API}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: PASSWORD }),
      });
      expect(reg.status, await reg.clone().text()).toBe(201);
      const userId = ((await reg.json()) as { user_id: string }).user_id;

      const login = await fetch(`${API}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: PASSWORD }),
      });
      expect(login.status, await login.clone().text()).toBe(200);
      const token = ((await login.json()) as { access_token: string }).access_token;

      const authFetch = (path: string, init: RequestInit = {}): Promise<Response> => {
        const headers = new Headers(init.headers);
        headers.set("Authorization", `Bearer ${token}`);
        return fetch(`${API}${path}`, { ...init, headers });
      };

      return { userId, username, token, authFetch };
    }

    const userA = await registerAccount("enc_alice");
    const userB = await registerAccount("enc_bob");

    const wsA = createWsClient({ url: WS, getToken: () => userA.token });
    const wsB = createWsClient({ url: WS, getToken: () => userB.token });

    const wireFrames: string[] = [];
    const holderA: { transport?: ReturnType<typeof createEncryptedTransport> } = {};
    const holderB: { transport?: ReturnType<typeof createEncryptedTransport> } = {};

    const sessionA = createMessagingSession({
      userId: userA.userId,
      authFetch: userA.authFetch,
      getToken: () => userA.token,
      baseUrl: API,
      sendFrame: (frame) =>
        holderA.transport!.dispatchClientFrame(frame, (f) => {
          wireFrames.push(encodeClientFrame(f));
          wsA.send(f);
        }),
    });
    const sessionB = createMessagingSession({
      userId: userB.userId,
      authFetch: userB.authFetch,
      getToken: () => userB.token,
      baseUrl: API,
      sendFrame: (frame) =>
        holderB.transport!.dispatchClientFrame(frame, (f) => {
          wireFrames.push(encodeClientFrame(f));
          wsB.send(f);
        }),
    });

    const transportA = createEncryptedTransport({
      userId: userA.userId,
      session: sessionA,
      authFetch: userA.authFetch,
      api: createChatApi(userA.authFetch),
      draftStorage: null,
      initialSessionReady: false,
      initialKeysStatus: "publishing",
    });
    holderA.transport = transportA;
    const transportB = createEncryptedTransport({
      userId: userB.userId,
      session: sessionB,
      authFetch: userB.authFetch,
      api: createChatApi(userB.authFetch),
      draftStorage: null,
      initialSessionReady: false,
      initialKeysStatus: "publishing",
    });
    holderB.transport = transportB;

    const unsubAFrame = wsA.on("frame", (f) => transportA.handleServerFrame(f));
    const unsubAStatus = wsA.on("status", (s) => transportA.handleConnectionStatus(s));
    const unsubBFrame = wsB.on("frame", (f) => transportB.handleServerFrame(f));
    const unsubBStatus = wsB.on("status", (s) => transportB.handleConnectionStatus(s));

    try {
      const pubA = await sessionA.publishKeys();
      expect(pubA.status).toBe("ok");
      transportA.markSessionReady(pubA.status);

      const pubB = await sessionB.publishKeys();
      expect(pubB.status).toBe("ok");
      transportB.markSessionReady(pubB.status);

      wsA.connect();
      wsB.connect();

      await waitFor(
        "both transports authenticated",
        () =>
          transportA.getSnapshot().connectionStatus === "authenticated" &&
          transportB.getSnapshot().connectionStatus === "authenticated",
      );

      const started = await transportA.startConversation(userB.userId);
      const convId = started.id;
      await transportB.refreshConversations();

      const secretBody = `${MARKER} via encryptedTransport ${crypto.randomUUID()}`;
      const sendRes = transportA.sendMessage(convId, secretBody);
      expect(sendRes.ok).toBe(true);
      if (!sendRes.ok) return;

      await waitFor("alice message ACKed as SENT", () =>
        (transportA.getSnapshot().timelines[convId]?.messages ?? []).some(
          (m) => m.clientMsgId === sendRes.clientMsgId && m.status === "SENT",
        ),
      );

      await waitFor("bob decrypted message via encryptedTransport", () =>
        (transportB.getSnapshot().timelines[convId]?.messages ?? []).some(
          (m) => m.text === secretBody,
        ),
      );

      expect(wireFrames.length).toBeGreaterThanOrEqual(1);
      for (const frame of wireFrames) {
        expect(frame).not.toContain(MARKER);
        expect(frame).not.toContain(Buffer.from(MARKER, "utf8").toString("base64"));
      }
    } finally {
      unsubAFrame();
      unsubAStatus();
      unsubBFrame();
      unsubBStatus();
      transportA.dispose();
      transportB.dispose();
      wsA.dispose();
      wsB.dispose();
      sessionA.close();
      sessionB.close();
      await sessionA.signalStore.wipe();
      await sessionA.messageStore.wipe();
      await sessionA.verificationStore.wipe();
      await wipePrekeyState(userA.userId);
      await sessionB.signalStore.wipe();
      await sessionB.messageStore.wipe();
      await sessionB.verificationStore.wipe();
      await wipePrekeyState(userB.userId);
    }
  });
});
