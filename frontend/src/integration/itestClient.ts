import { expect } from "vitest";
import { HttpBundleProvider } from "../crypto/bundleProvider";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { ensureKeysPublished } from "../crypto/keyPublisher";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { wipePrekeyState } from "../crypto/prekeyMaintenance";
import { SecureMessenger } from "../crypto/secureMessaging";
import { SessionManager } from "../crypto/session";
import { attachVerification, VerificationStore } from "../crypto/verification";
import { encodeClientFrame, parseServerFrame, type ClientFrame } from "../lib/protocol";
import { MessageStore } from "../store/messageStore";

export const API = String(import.meta.env.VITE_ITEST_API ?? "");
export const WS = API.replace(/^http/, "ws") + "/ws";
export const PASSWORD = "integration-password-1";
// Every secret contains this marker; the runner scans the whole database for it afterwards.
export const MARKER = "NSPLAINTEXT";

export async function waitFor(
  what: string,
  condition: () => Promise<boolean> | boolean,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

export class Client {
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
    return ensureKeysPublished({
      userId: this.userId,
      store: this.signal,
      authFetch: this.authFetch,
    });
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
