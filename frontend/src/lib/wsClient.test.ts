import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryBundleProvider } from "../crypto/bundleProvider";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { provisionKeys } from "../crypto/provision";
import { SecureMessenger } from "../crypto/secureMessaging";
import { SessionManager } from "../crypto/session";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { MessageStore } from "../store/messageStore";
import { FakeHistoryServer } from "../test/fakeHistoryServer";
import { monotonicIso } from "../test/monotonicClock";
import { clearTokens, getAccessToken, setTokens } from "./auth";
import {
  MAX_BODY_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  messageFrame,
  typingFrame,
  type ServerAckFrame,
  type ServerDeleteFrame,
  type ServerDeliveredFrame,
  type ServerEditFrame,
  type ServerErrorFrame,
  type ServerMessageFrame,
  type ServerPresenceFrame,
  type ServerReadFrame,
  type ServerRetractFrame,
  type ServerTypingFrame,
} from "./protocol";
import {
  MAX_WIRE_FRAME_BYTES,
  createWsClient,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  type WsClient,
} from "./wsClient";

const USER_ALICE = "11111111-1111-1111-1111-111111111111";
const USER_BOB = "22222222-2222-2222-2222-222222222222";
const CONV_ID = "33333333-3333-3333-3333-333333333333";
const MSG_ID_1 = "44444444-4444-4444-4444-444444444444";
const MSG_ID_2 = "55555555-5555-5555-5555-555555555555";
const CLIENT_MSG_ID = "66666666-6666-6666-6666-666666666666";

class FakeWebSocket implements WebSocketLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  sentFrames: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) {
      throw new Error("FakeWebSocket is not OPEN");
    }
    this.sentFrames.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  receiveRaw(data: unknown): void {
    this.onmessage?.({ data });
  }

  receiveJson(frame: unknown): void {
    this.receiveRaw(JSON.stringify(frame));
  }

  serverClose(code = 1006, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  triggerError(event: unknown = new Error("socket error")): void {
    this.onerror?.(event);
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function openAndAuth(
  socket: FakeWebSocket,
  userId = USER_ALICE,
): Promise<void> {
  socket.open();
  await flushMicrotasks();
  socket.receiveJson({ type: "AUTH_OK", user_id: userId });
  await flushMicrotasks();
}

describe("WebSocket Client (P2.5)", () => {
  const clientsToDispose: WsClient[] = [];
  const storesToWipe: Array<{ wipe: () => Promise<void> }> = [];

  function trackClient(client: WsClient): WsClient {
    clientsToDispose.push(client);
    return client;
  }

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    clearTokens();
  });

  afterEach(async () => {
    for (const c of clientsToDispose.splice(0)) {
      c.dispose();
    }
    for (const s of storesToWipe.splice(0)) {
      await s.wipe();
    }
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearTokens();
  });

  it("connects to default endpoint or VITE_WS_URL without putting tokens in the URL", async () => {
    const defaultClient = trackClient(
      createWsClient({
        getToken: () => "secret-jwt-token",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    defaultClient.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toBe("ws://localhost:8000/ws");
    expect(FakeWebSocket.instances[0].url).not.toContain("token");
    expect(FakeWebSocket.instances[0].url).not.toContain("secret-jwt-token");

    vi.stubEnv("VITE_WS_URL", "wss://msg.nullspace.test/ws");
    const envClient = trackClient(
      createWsClient({
        getToken: () => "secret-jwt-token",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    envClient.connect();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1].url).toBe("wss://msg.nullspace.test/ws");
    expect(FakeWebSocket.instances[1].url).not.toContain("secret-jwt-token");
  });

  it("sends AUTH as the first outgoing frame and rejects data before AUTH_OK", async () => {
    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "access-token-1",
        WebSocketImpl: FakeWebSocket,
      }),
    );

    const frame = typingFrame(CONV_ID);
    expect(() => client.send(frame)).toThrow(/not open/i);

    client.connect();
    const ws = FakeWebSocket.instances[0];
    expect(() => client.send(frame)).toThrow(/not open/i);

    ws.open();
    await flushMicrotasks();

    // AUTH must be the very first outgoing frame without protocol version v
    expect(ws.sentFrames).toHaveLength(1);
    expect(JSON.parse(ws.sentFrames[0])).toEqual({
      type: "AUTH",
      token: "access-token-1",
    });

    // Socket is OPEN, but AUTH_OK has not arrived yet -> sending data must throw
    expect(client.isAuthenticated()).toBe(false);
    expect(() => client.send(frame)).toThrow(/not authenticated/i);
    expect(ws.sentFrames).toHaveLength(1);
  });

  it("becomes authenticated after AUTH_OK and transmits encoded client frames", async () => {
    const statuses: string[] = [];
    const authOkEvents: Array<{ type: string; user_id: string }> = [];

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "access-token-ok",
        WebSocketImpl: FakeWebSocket,
      }),
    );

    client.on("status", (s) => statuses.push(s));
    client.on("auth_ok", (f) => authOkEvents.push(f));

    client.connect();
    const ws = FakeWebSocket.instances[0];
    await openAndAuth(ws, USER_ALICE);

    expect(client.isAuthenticated()).toBe(true);
    expect(client.getStatus()).toBe("authenticated");
    expect(client.getUserId()).toBe(USER_ALICE);
    expect(statuses).toEqual(["connecting", "authenticating", "authenticated"]);
    expect(authOkEvents).toEqual([{ type: "AUTH_OK", user_id: USER_ALICE }]);

    const frame = typingFrame(CONV_ID);
    client.send(frame);
    expect(ws.sentFrames).toHaveLength(2);
    expect(JSON.parse(ws.sentFrames[1])).toEqual({
      v: PROTOCOL_VERSION,
      type: "TYPING",
      conversation_id: CONV_ID,
    });
  });

  it("replies to server PING with PONG control frame and ignores heartbeats as app events", async () => {
    const messengerMock = {
      onServerFrame: vi.fn(),
    } as unknown as SecureMessenger;
    const anyFrames: unknown[] = [];

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        messenger: messengerMock,
        getConversations: () => [],
      }),
    );
    client.on("frame", (f) => anyFrames.push(f));

    client.connect();
    const ws = FakeWebSocket.instances[0];
    await openAndAuth(ws);

    ws.receiveJson({ type: "PING" });
    ws.receiveJson({ type: "PONG" });
    await flushMicrotasks();

    expect(ws.sentFrames).toHaveLength(2);
    const pong = JSON.parse(ws.sentFrames[1]) as Record<string, unknown>;
    expect(pong).toEqual({ type: "PONG" });
    expect("v" in pong).toBe(false);

    expect(messengerMock.onServerFrame).not.toHaveBeenCalled();
    expect(anyFrames).toHaveLength(0);
  });

  it("reconnects on unexpected close codes (1006, 4408, 1011) with exponential backoff and jitter", async () => {
    vi.useFakeTimers();

    // Fixed random = 1 -> equal jitter factor 1.0 -> exact base delays: 500, 1000, 2000, 4000, 8000, 8000
    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        random: () => 1,
      }),
    );

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);

    const expectedDelays = [500, 1000, 2000, 4000, 8000, 8000];
    const closeCodes = [1006, 4408, 1011, 1006, 1006, 1006];

    for (let i = 0; i < expectedDelays.length; i += 1) {
      const current = FakeWebSocket.instances[i];
      current.serverClose(closeCodes[i]);
      expect(client.getStatus()).toBe("reconnecting");

      await vi.advanceTimersByTimeAsync(expectedDelays[i] - 1);
      expect(FakeWebSocket.instances).toHaveLength(i + 1);

      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWebSocket.instances).toHaveLength(i + 2);
    }

    // Also verify jitter uses injected random() (random = 0 -> equal jitter factor 0.5 -> 250ms)
    const jitteredClient = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        random: () => 0,
      }),
    );
    const beforeCount = FakeWebSocket.instances.length;
    jitteredClient.connect();
    FakeWebSocket.instances[beforeCount].serverClose(1006);

    await vi.advanceTimersByTimeAsync(249);
    expect(FakeWebSocket.instances).toHaveLength(beforeCount + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(beforeCount + 2);
  });

  it("resets backoff retry count after successful AUTH_OK", async () => {
    vi.useFakeTimers();

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        random: () => 1,
      }),
    );

    client.connect();

    // Fail twice -> delays 500ms, then 1000ms
    FakeWebSocket.instances[0].serverClose(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.instances[1].serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(3);

    // Authenticate on attempt 3 -> resets backoff
    await openAndAuth(FakeWebSocket.instances[2]);
    expect(client.isAuthenticated()).toBe(true);

    // Disconnect again -> delay must reset back to 500ms, NOT 2000ms
    FakeWebSocket.instances[2].serverClose(1006);
    await vi.advanceTimersByTimeAsync(499);
    expect(FakeWebSocket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it("preserves event handlers across reconnections, supports unsubscribe, and isolates throwing handlers", async () => {
    vi.useFakeTimers();

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const receivedTyping: ServerTypingFrame[] = [];
    const receivedPresence: ServerPresenceFrame[] = [];
    const unsubscribableEvents: ServerTypingFrame[] = [];

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        random: () => 1,
      }),
    );

    client.on("TYPING", () => {
      throw new Error("boom in listener");
    });
    client.on("TYPING", (frame) => {
      receivedTyping.push(frame);
    });
    client.on("PRESENCE", (frame) => {
      receivedPresence.push(frame);
    });
    const unsubscribe = client.on("TYPING", (frame) => {
      unsubscribableEvents.push(frame);
    });

    // Also verify all server event types are subscribable
    const otherEvents: string[] = [];
    client.on("MESSAGE", (f) => {
      otherEvents.push(f.type);
    });
    client.on("ACK", (f) => {
      otherEvents.push(f.type);
    });
    client.on("DELIVERED", (f) => {
      otherEvents.push(f.type);
    });
    client.on("READ", (f) => {
      otherEvents.push(f.type);
    });
    client.on("EDIT", (f) => {
      otherEvents.push(f.type);
    });
    client.on("DELETE", (f) => {
      otherEvents.push(f.type);
    });
    client.on("RETRACT", (f) => {
      otherEvents.push(f.type);
    });
    client.on("ERROR", (f) => {
      otherEvents.push(f.type);
    });

    client.connect();
    await openAndAuth(FakeWebSocket.instances[0]);

    const typing1: ServerTypingFrame = {
      v: 1,
      type: "TYPING",
      conversation_id: CONV_ID,
      user_id: USER_BOB,
    };
    FakeWebSocket.instances[0].receiveJson(typing1);
    await flushMicrotasks();

    expect(receivedTyping).toEqual([typing1]);
    expect(unsubscribableEvents).toEqual([typing1]);
    expect(errorSpy).toHaveBeenCalled();

    // Unsubscribe and reconnect
    unsubscribe();
    unsubscribe(); // idempotent

    FakeWebSocket.instances[0].serverClose(1006);
    await vi.advanceTimersByTimeAsync(500);
    await openAndAuth(FakeWebSocket.instances[1]);

    const typing2: ServerTypingFrame = {
      v: 1,
      type: "TYPING",
      conversation_id: CONV_ID,
      user_id: USER_BOB,
    };
    const presenceFrame: ServerPresenceFrame = {
      v: 1,
      type: "PRESENCE",
      user_id: USER_BOB,
      online: true,
    };
    FakeWebSocket.instances[1].receiveJson(typing2);
    FakeWebSocket.instances[1].receiveJson(presenceFrame);

    const serverFrames: Array<
      | ServerMessageFrame
      | ServerAckFrame
      | ServerDeliveredFrame
      | ServerReadFrame
      | ServerEditFrame
      | ServerDeleteFrame
      | ServerRetractFrame
      | ServerErrorFrame
    > = [
      {
        v: 1,
        type: "MESSAGE",
        message_id: MSG_ID_1,
        conversation_id: CONV_ID,
        sender_id: USER_BOB,
        version_no: 1,
        ctype: 1,
        body: "AQID",
        created_at: "2026-12-14T12:00:00Z",
      },
      {
        v: 1,
        type: "ACK",
        client_msg_id: CLIENT_MSG_ID,
        message_id: MSG_ID_1,
        status: "SENT",
        created_at: "2026-12-14T12:00:01Z",
      },
      {
        v: 1,
        type: "DELIVERED",
        message_id: MSG_ID_1,
        delivered_at: "2026-12-14T12:00:02Z",
      },
      {
        v: 1,
        type: "READ",
        message_id: MSG_ID_1,
        read_at: "2026-12-14T12:00:03Z",
      },
      {
        v: 1,
        type: "EDIT",
        message_id: MSG_ID_1,
        version_no: 2,
        ctype: 1,
        body: "BAUG",
        edited_at: "2026-12-14T12:00:04Z",
      },
      {
        v: 1,
        type: "DELETE",
        message_id: MSG_ID_1,
        at: "2026-12-14T12:00:05Z",
      },
      {
        v: 1,
        type: "RETRACT",
        message_id: MSG_ID_1,
        at: "2026-12-14T12:00:06Z",
      },
      {
        v: 1,
        type: "ERROR",
        code: "invalid_frame",
        detail: "bad field",
      },
    ];
    for (const f of serverFrames) {
      FakeWebSocket.instances[1].receiveJson(f);
    }
    await flushMicrotasks(50);

    expect(receivedTyping).toEqual([typing1, typing2]);
    expect(unsubscribableEvents).toEqual([typing1]);
    expect(receivedPresence).toEqual([presenceFrame]);
    expect(otherEvents).toEqual([
      "MESSAGE",
      "ACK",
      "DELIVERED",
      "READ",
      "EDIT",
      "DELETE",
      "RETRACT",
      "ERROR",
    ]);
  });

  it("refreshes access token via lib/auth.ts on 4401 and reconnects once", async () => {
    setTokens("expired-access", "refresh-1");

    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        access_token: "refreshed-access",
        refresh_token: "refresh-2",
        token_type: "bearer",
        expires_in: 900,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const authFailedEvents: unknown[] = [];
    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    client.on("auth_failed", (e) => authFailedEvents.push(e));

    client.connect();
    const ws1 = FakeWebSocket.instances[0];
    ws1.open();
    await flushMicrotasks();
    expect(JSON.parse(ws1.sentFrames[0])).toEqual({
      type: "AUTH",
      token: "expired-access",
    });

    // Server closes with 4401 token_expired
    ws1.serverClose(4401, "token_expired");
    await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/auth\/refresh$/);
    expect(getAccessToken()).toBe("refreshed-access");

    const ws2 = FakeWebSocket.instances[1];
    await openAndAuth(ws2, USER_ALICE);

    expect(JSON.parse(ws2.sentFrames[0])).toEqual({
      type: "AUTH",
      token: "refreshed-access",
    });
    expect(client.isAuthenticated()).toBe(true);
    expect(authFailedEvents).toHaveLength(0);
  });

  it("prevents infinite 4401 authentication retry loops and emits auth_failed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    setTokens("expired-access", "refresh-1");

    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        access_token: "still-rejected-access",
        refresh_token: "refresh-2",
        token_type: "bearer",
        expires_in: 900,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const authFailedEvents: Array<{ reason: string; code?: number }> = [];
    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    client.on("auth_failed", (e) => authFailedEvents.push(e));

    client.connect();
    FakeWebSocket.instances[0].open();
    await flushMicrotasks();

    // First 4401 refreshes and retries once
    FakeWebSocket.instances[0].serverClose(4401, "token_expired");
    await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second 4401 must NOT refresh or reconnect again
    FakeWebSocket.instances[1].open();
    await flushMicrotasks();
    FakeWebSocket.instances[1].serverClose(4401, "invalid_token");
    await flushMicrotasks(15);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe("auth_failed");
    expect(authFailedEvents).toEqual([{ reason: "invalid_token", code: 4401 }]);
  });

  it("stops retries and emits auth_failed on session_revoked or failed refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    setTokens("acc-1", "revoked-refresh");

    // 1. session_revoked 4401 must stop immediately without calling refresh
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ detail: "refresh_reuse_detected" }, 401));
    vi.stubGlobal("fetch", fetchMock);

    const revokedEvents: Array<{ reason: string; code?: number }> = [];
    const client1 = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    client1.on("auth_failed", (e) => revokedEvents.push(e));

    client1.connect();
    await openAndAuth(FakeWebSocket.instances[0]);
    FakeWebSocket.instances[0].serverClose(4401, "session_revoked");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(client1.getStatus()).toBe("auth_failed");
    expect(revokedEvents).toEqual([{ reason: "session_revoked", code: 4401 }]);

    // 2. Refresh failure on 4401 emits auth_failed and stops retries
    const refreshFailEvents: Array<{ reason: string; code?: number }> = [];
    const client2 = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    client2.on("auth_failed", (e) => refreshFailEvents.push(e));

    client2.connect();
    FakeWebSocket.instances[1].open();
    await flushMicrotasks();
    FakeWebSocket.instances[1].serverClose(4401, "token_expired");
    await vi.waitFor(() => {
      expect(refreshFailEvents).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(20_000);

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client2.getStatus()).toBe("auth_failed");
    expect(refreshFailEvents[0].reason).toBe("refresh_failed");
    expect(refreshFailEvents[0].code).toBe(4401);

    // 3. Missing access token with no refresh token emits auth_failed without retrying
    clearTokens();
    const missingTokenEvents: Array<{ reason: string }> = [];
    const client3 = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    client3.on("auth_failed", (e) => missingTokenEvents.push(e));

    client3.connect();
    FakeWebSocket.instances[2].open();
    await vi.waitFor(() => {
      expect(missingTokenEvents).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(20_000);

    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(client3.getStatus()).toBe("auth_failed");
    expect(missingTokenEvents[0].reason).toBe("missing_token");
  });

  it("logs and ignores malformed, non-text, unversioned, or unknown incoming frames safely", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onServerFrame = vi.fn();
    const receivedFrames: unknown[] = [];

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        messenger: { onServerFrame } as unknown as SecureMessenger,
        getConversations: () => [],
      }),
    );
    client.on("frame", (f) => receivedFrames.push(f));

    client.connect();
    const ws = FakeWebSocket.instances[0];
    await openAndAuth(ws);

    ws.receiveRaw("not valid json {{{");
    ws.receiveRaw(new Uint8Array([1, 2, 3]));
    ws.receiveJson([1, 2, 3]);
    ws.receiveJson({ type: "TYPING", conversation_id: CONV_ID, user_id: USER_BOB }); // missing v
    ws.receiveJson({ v: 99, type: "TYPING", conversation_id: CONV_ID, user_id: USER_BOB }); // bad v
    ws.receiveJson({ v: 1, type: "UNKNOWN_EVENT" }); // unknown type
    ws.receiveJson({ v: 1, type: "TYPING", conversation_id: "not-a-uuid", user_id: USER_BOB }); // invalid field

    // Valid frame afterwards must still process normally
    const validFrame: ServerTypingFrame = {
      v: 1,
      type: "TYPING",
      conversation_id: CONV_ID,
      user_id: USER_BOB,
    };
    ws.receiveJson(validFrame);
    await flushMicrotasks(15);

    expect(warnSpy).toHaveBeenCalled();
    expect(onServerFrame).toHaveBeenCalledTimes(1);
    expect(onServerFrame).toHaveBeenCalledWith(validFrame);
    expect(receivedFrames).toEqual([validFrame]);
    expect(client.isAuthenticated()).toBe(true);
  });

  it("processes incoming application frames sequentially in arrival order via promise chain", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const messengerMock = {
      onServerFrame: vi.fn(async (frame: { type: string; message_id?: string }) => {
        const label = `${frame.type}:${frame.message_id ?? ""}`;
        events.push(`start:${label}`);
        if (frame.message_id === MSG_ID_1) {
          await firstGate;
        }
        events.push(`end:${label}`);
      }),
    } as unknown as SecureMessenger;

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        messenger: messengerMock,
        getConversations: () => [],
      }),
    );

    client.on("MESSAGE", (f) => {
      events.push(`emit:${f.message_id}`);
    });

    client.connect();
    const ws = FakeWebSocket.instances[0];
    await openAndAuth(ws);

    ws.receiveJson({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_ID_1,
      conversation_id: CONV_ID,
      sender_id: USER_BOB,
      version_no: 1,
      ctype: 1,
      body: "AQID",
      created_at: "2026-12-14T12:00:00Z",
    });
    ws.receiveJson({
      v: 1,
      type: "MESSAGE",
      message_id: MSG_ID_2,
      conversation_id: CONV_ID,
      sender_id: USER_BOB,
      version_no: 1,
      ctype: 1,
      body: "BAUG",
      created_at: "2026-12-14T12:00:01Z",
    });

    await flushMicrotasks();
    // Second frame must not start until first frame finishes
    expect(events).toEqual([`start:MESSAGE:${MSG_ID_1}`]);

    releaseFirst();
    await flushMicrotasks(15);

    expect(events).toEqual([
      `start:MESSAGE:${MSG_ID_1}`,
      `end:MESSAGE:${MSG_ID_1}`,
      `emit:${MSG_ID_1}`,
      `start:MESSAGE:${MSG_ID_2}`,
      `end:MESSAGE:${MSG_ID_2}`,
      `emit:${MSG_ID_2}`,
    ]);
  });

  it("integrates with SecureMessenger so unauthenticated sends throw and mark messages FAILED", async () => {
    const keyServer = new InMemoryBundleProvider();
    const aliceSignal = new IndexedDBSignalStore(USER_ALICE);
    const bobSignal = new IndexedDBSignalStore(USER_BOB);
    const aliceMessages = new MessageStore(USER_ALICE);
    storesToWipe.push(aliceSignal, bobSignal, aliceMessages);

    const aliceProvision = await provisionKeys(USER_ALICE, aliceSignal);
    const bobProvision = await provisionKeys(USER_BOB, bobSignal);
    keyServer.register(aliceProvision.bundle);
    keyServer.register(bobProvision.bundle);

    const aliceSessions = new SessionManager(USER_ALICE, aliceSignal, keyServer);

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
      }),
    );

    const messenger = new SecureMessenger({
      userId: USER_ALICE,
      sessions: aliceSessions,
      messages: aliceMessages,
      send: client.send,
    });
    client.setMessenger(messenger, aliceMessages);

    // 1. Disconnected -> sendText throws and marks record FAILED (not stuck in SENDING)
    await expect(messenger.sendText(CONV_ID, USER_BOB, "offline msg")).rejects.toThrow();
    const afterOffline = await aliceMessages.listMessages(CONV_ID);
    expect(afterOffline).toHaveLength(1);
    expect(afterOffline[0].status).toBe("FAILED");

    // 2. Socket OPEN but before AUTH_OK -> sendText throws and marks record FAILED
    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flushMicrotasks();
    expect(ws.sentFrames).toHaveLength(1); // only AUTH

    await expect(messenger.sendText(CONV_ID, USER_BOB, "pre-auth msg")).rejects.toThrow();
    const afterPreAuth = await aliceMessages.listMessages(CONV_ID);
    expect(afterPreAuth).toHaveLength(2);
    expect(afterPreAuth.every((m) => m.status === "FAILED")).toBe(true);
    expect(ws.sentFrames).toHaveLength(1); // nothing queued or sent
  });

  it("rejects outgoing encoded JSON frames larger than 65,536 bytes and handles 1009 without retrying", async () => {
    vi.useFakeTimers();

    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        random: () => 1,
      }),
    );
    const errors: Array<{ code: string }> = [];
    client.on("error", (e) => errors.push(e));

    client.connect();
    const ws = FakeWebSocket.instances[0];
    await openAndAuth(ws);

    // Decoded body of 50,000 bytes passes validateBase64Body (<= 65,536 decoded),
    // but base64 + JSON envelope exceeds MAX_WIRE_FRAME_BYTES (65,536 bytes).
    const rawBytes = new Uint8Array(50_000).fill(65);
    let binary = "";
    for (let i = 0; i < rawBytes.length; i += 1) {
      binary += String.fromCharCode(rawBytes[i]);
    }
    const largeBodyBase64 = btoa(binary);
    const oversizedFrame = messageFrame(CONV_ID, CLIENT_MSG_ID, 1, largeBodyBase64);
    expect(JSON.stringify(oversizedFrame).length).toBeGreaterThan(MAX_WIRE_FRAME_BYTES);
    expect(rawBytes.length).toBeLessThanOrEqual(MAX_BODY_BYTES);

    expect(() => client.send(oversizedFrame)).toThrowError(ProtocolError);
    try {
      client.send(oversizedFrame);
    } catch (err) {
      expect((err as ProtocolError).code).toBe("frame_too_large");
    }
    // Only AUTH was sent; oversized frame never left on the wire
    expect(ws.sentFrames).toHaveLength(1);

    // Server close 1009 emits error and reconnects cleanly without resending any frame
    ws.serverClose(1009, "message_too_big");
    expect(errors.some((e) => e.code === "message_too_big")).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await openAndAuth(FakeWebSocket.instances[1]);
    expect(FakeWebSocket.instances[1].sentFrames).toHaveLength(1); // only AUTH
  });

  it("dispose() stops reconnect timers, closes the active socket, clears listeners, and blocks future connects", async () => {
    vi.useFakeTimers();

    const statusEvents: string[] = [];
    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
        random: () => 1,
      }),
    );
    client.on("status", (s) => statusEvents.push(s));

    // Case 1: dispose while a reconnect timer is pending
    client.connect();
    const ws1 = FakeWebSocket.instances[0];
    await openAndAuth(ws1);
    ws1.serverClose(1006);
    expect(client.getStatus()).toBe("reconnecting");

    client.dispose();
    expect(client.isDisposed()).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Calling connect() after dispose() is a no-op
    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Case 2: dispose while socket is OPEN closes active socket
    const client2 = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "tok",
        WebSocketImpl: FakeWebSocket,
      }),
    );
    client2.connect();
    const ws2 = FakeWebSocket.instances[1];
    await openAndAuth(ws2);
    expect(ws2.readyState).toBe(FakeWebSocket.OPEN);

    client2.dispose();
    expect(ws2.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ws2.closedWith?.code).toBe(1000);
    expect(client2.isAuthenticated()).toBe(false);
  });

  it("synchronizes conversation history after every successful AUTH_OK and handles skipped sync safely", async () => {
    const keyServer = new InMemoryBundleProvider();
    const historyServer = new FakeHistoryServer();

    const aliceSignal = new IndexedDBSignalStore(USER_ALICE);
    const bobSignal = new IndexedDBSignalStore(USER_BOB);
    const aliceMessages = new MessageStore(USER_ALICE);
    const bobMessages = new MessageStore(USER_BOB);
    storesToWipe.push(aliceSignal, bobSignal, aliceMessages, bobMessages);

    keyServer.register((await provisionKeys(USER_ALICE, aliceSignal)).bundle);
    keyServer.register((await provisionKeys(USER_BOB, bobSignal)).bundle);

    const aliceSessions = new SessionManager(USER_ALICE, aliceSignal, keyServer);
    const bobSessions = new SessionManager(USER_BOB, bobSignal, keyServer);

    // Alice encrypts a message while Bob is offline and puts it into FakeHistoryServer
    const aliceMessenger = new SecureMessenger({
      userId: USER_ALICE,
      sessions: aliceSessions,
      messages: aliceMessages,
      send: (frame) => {
        if (frame.type === "MESSAGE") {
          historyServer.addMessageFromFrame(
            {
              v: 1,
              type: "MESSAGE",
              message_id: MSG_ID_1,
              conversation_id: CONV_ID,
              sender_id: USER_ALICE,
              version_no: 1,
              ctype: frame.ctype,
              body: frame.body,
              created_at: monotonicIso(),
            },
            USER_ALICE,
            CONV_ID,
            frame.client_msg_id,
          );
        }
      },
    });
    await aliceMessenger.sendText(CONV_ID, USER_BOB, "missed while offline");

    const bobMessenger = new SecureMessenger({
      userId: USER_BOB,
      sessions: bobSessions,
      messages: bobMessages,
      send: () => {
        throw new Error("not used in test");
      },
    });

    const bobAuthFetch = vi.fn(async (path: string) => {
      if (path === "/conversations") {
        return jsonResponse([
          {
            id: CONV_ID,
            user_a_id: USER_ALICE,
            user_b_id: USER_BOB,
            peer: {
              user_id: USER_ALICE,
              username: "alice",
              display_name: "Alice",
              created_at: "2026-12-14T00:00:00Z",
            },
            verified_by_me: false,
            verified_by_peer: false,
            created_at: "2026-12-14T00:00:00Z",
            last_message_at: null,
            unread_count: 1,
          },
        ]);
      }
      return historyServer.authFetch(path);
    });

    const syncEvents: Array<{ userId: string; results: Array<{ status?: string }> }> = [];
    const client = trackClient(
      createWsClient({
        url: "ws://localhost:8000/ws",
        getToken: () => "bob-token",
        WebSocketImpl: FakeWebSocket,
        random: () => 0,
        messenger: bobMessenger,
        messages: bobMessages,
        authFetch: bobAuthFetch,
      }),
    );
    client.on("history_synced", (e) => {
      syncEvents.push({
        userId: e.userId,
        results: e.results.map((r) => ({ status: r.sync.status })),
      });
    });

    // 1. Initial AUTH_OK triggers history sync for Bob's conversation
    client.connect();
    FakeWebSocket.instances[0].open();
    await flushMicrotasks();
    FakeWebSocket.instances[0].receiveJson({ type: "AUTH_OK", user_id: USER_BOB });

    await vi.waitFor(() => {
      expect(syncEvents).toHaveLength(1);
    });
    expect(syncEvents[0]).toEqual({
      userId: USER_BOB,
      results: [{ status: "ok" }],
    });

    const storedAfterFirstSync = await bobMessages.listMessages(CONV_ID);
    expect(storedAfterFirstSync).toHaveLength(1);
    const versions1 = await bobMessages.getVersions(storedAfterFirstSync[0].id);
    expect(decodeMessagePayload(versions1[0].plaintext)).toEqual({
      type: "TEXT",
      text: "missed while offline",
    });

    // 2. Simulate disconnect + reconnect; sync multiple conversations where one succeeds and one is skipped safely
    const CONV_ID_2 = "77777777-7777-7777-7777-777777777777";
    const USER_CAROL = "88888888-8888-8888-8888-888888888888";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    bobAuthFetch.mockImplementation(async (path: string) => {
      if (path === "/conversations") {
        return jsonResponse([
          { id: CONV_ID, peer: { user_id: USER_ALICE } },
          { id: CONV_ID_2, user_a_id: USER_BOB, user_b_id: USER_CAROL },
        ]);
      }
      if (path.includes(CONV_ID_2)) {
        return jsonResponse({ detail: "boom" }, 500);
      }
      return historyServer.authFetch(path);
    });

    FakeWebSocket.instances[0].serverClose(1006);
    await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
    FakeWebSocket.instances[1].open();
    await flushMicrotasks();
    FakeWebSocket.instances[1].receiveJson({ type: "AUTH_OK", user_id: USER_BOB });

    await vi.waitFor(() => {
      expect(syncEvents).toHaveLength(2);
    });
    expect(syncEvents[1]).toEqual({
      userId: USER_BOB,
      results: [{ status: "ok" }, { status: "skipped" }],
    });
    expect(warnSpy).toHaveBeenCalled();
    expect(client.isAuthenticated()).toBe(true);
  });
});
