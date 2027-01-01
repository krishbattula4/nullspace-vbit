// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { setWebCrypto } from "@privacyresearch/libsignal-protocol-typescript";
import React from "react";
import { createJsdomWebCrypto } from "../test/jsdomWebCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { wipePrekeyState } from "../crypto/prekeyMaintenance";
import { VerificationStore } from "../crypto/verification";
import { encodeMessagePayload } from "../crypto/messagePayload";
import { ensureKeysPublished } from "../crypto/keyPublisher";
import { SessionManager } from "../crypto/session";
import { API_URL } from "../lib/api";
import type { AuthUser } from "../lib/auth";
import type { ServerFrame } from "../lib/protocol";
import { MessageStore } from "../store/messageStore";
import { FakeKeyServer } from "../test/fakeKeyServer";
import type { MessagingSession } from "./session";
import type { MessagingApi, MessagingTransport, MessagingTransportSnapshot } from "./transport";
import {
  KEY_PUBLISH_INTERVAL_MS,
  MessagingProvider,
  type MessagingSocket,
  type MessagingTimer,
} from "./MessagingProvider";
import { useMessaging } from "./useMessaging";
import type { WsClient, WsConnectionStatus, WsEventHandler, WsEventName } from "../lib/wsClient";
import type { ClientFrame } from "../lib/protocol";

const sessionTracker = vi.hoisted(() => ({
  created: [] as MessagingSession[],
  closedCount: 0,
  openSet: new Set<MessagingSession>(),
}));

const authMock = vi.hoisted(() => ({
  user: null as AuthUser | null,
  authFetch: vi.fn<
    (path: string, init?: RequestInit) => Promise<Response>
  >(),
  getAccessToken: vi.fn<() => string | null>(() => "test-access-token"),
}));

vi.mock("./session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session")>();
  return {
    ...actual,
    createMessagingSession: (
      options: Parameters<typeof actual.createMessagingSession>[0],
    ) => {
      const session = actual.createMessagingSession(options);
      sessionTracker.created.push(session);
      sessionTracker.openSet.add(session);
      const originalClose = session.close.bind(session);
      session.close = () => {
        if (sessionTracker.openSet.has(session)) {
          sessionTracker.openSet.delete(session);
          sessionTracker.closedCount++;
        }
        originalClose();
      };
      return session;
    },
  };
});

vi.mock("../lib/AuthContext", () => ({
  useAuth: () => ({
    user: authMock.user,
    isLoading: false,
    isAuthenticated: authMock.user !== null,
    isOffline: false,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    retryConnection: vi.fn(),
  }),
}));

vi.mock("../lib/auth", () => ({
  authFetch: (path: string, init?: RequestInit) => authMock.authFetch(path, init),
  getAccessToken: () => authMock.getAccessToken(),
  getRefreshToken: () => null,
  refreshAccessToken: vi.fn(),
}));

function makeAuthUser(userId: string, username: string): AuthUser {
  return {
    user_id: userId,
    username,
    display_name: username,
    created_at: "2026-12-15T00:00:00Z",
  };
}

function getOpenDbConnectionCount(
  cls: unknown,
  dbName: string,
): number {
  const map = (cls as { activeConnections: Map<string, Set<unknown>> })
    .activeConnections;
  return map.get(dbName)?.size ?? 0;
}

function Probe() {
  const { status, session, keysStatus } = useMessaging();
  return (
    <div data-testid="messaging-probe">
      <span data-testid="status">{status}</span>
      <span data-testid="keys-status">{keysStatus}</span>
      <span data-testid="session-user">{session?.userId ?? "none"}</span>
      <span data-testid="app-alive">app rendered</span>
    </div>
  );
}

describe("MessagingProvider & useMessaging", () => {
  const userIdsToClean = new Set<string>();
  let keyServer: FakeKeyServer;
  let hasInstanceRestore: (() => void) | null = null;

  function trackUserId(prefix: string): string {
    const id = `${prefix}-${crypto.randomUUID()}`;
    userIdsToClean.add(id);
    return id;
  }

  beforeEach(() => {
    localStorage.clear();
    const compatCrypto = createJsdomWebCrypto();
    vi.stubGlobal("crypto", compatCrypto);
    setWebCrypto(compatCrypto);
    // Prevent existing key-publishing tests from opening real network WebSockets in jsdom.
    vi.stubGlobal(
      "WebSocket",
      class NoopWebSocket {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSING = 2;
        static readonly CLOSED = 3;
        readyState = 0;
        onopen: ((ev: unknown) => void) | null = null;
        onmessage: ((ev: unknown) => void) | null = null;
        onclose: ((ev: unknown) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        send() {}
        close() {
          this.readyState = 3;
        }
      },
    );
    // jsdom's ArrayBuffer differs from Node's realm ArrayBuffer returned by fake-indexeddb/structuredClone
    const origHasInstance = Object.getOwnPropertyDescriptor(
      ArrayBuffer,
      Symbol.hasInstance,
    );
    Object.defineProperty(ArrayBuffer, Symbol.hasInstance, {
      value: (instance: unknown) =>
        Object.prototype.toString.call(instance) === "[object ArrayBuffer]",
      configurable: true,
    });
    hasInstanceRestore = () => {
      if (origHasInstance) {
        Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInstance);
      } else {
        delete (ArrayBuffer as unknown as Record<symbol, unknown>)[
          Symbol.hasInstance
        ];
      }
    };
    sessionTracker.created.length = 0;
    sessionTracker.closedCount = 0;
    sessionTracker.openSet.clear();
    authMock.user = null;

    keyServer = new FakeKeyServer("default");
    authMock.authFetch.mockImplementation((path, init) => {
      const uid = authMock.user?.user_id ?? "default";
      return keyServer.authFetch(path, init, uid);
    });

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), API_URL);
      if (url.pathname.startsWith("/keys/")) {
        const uid = authMock.user?.user_id ?? "default";
        return keyServer.authFetch(url.pathname, init, uid);
      }
      throw new Error(`Unexpected real network fetch in test: ${url.toString()}`);
    });
  });

  afterEach(async () => {
    cleanup();
    for (const s of Array.from(sessionTracker.openSet)) {
      s.close();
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
        await new VerificationStore(userId).wipe();
      } catch {
        // ignore cleanup error
      }
      try {
        await wipePrekeyState(userId);
      } catch {
        // ignore cleanup error
      }
    }
    userIdsToClean.clear();
    hasInstanceRestore?.();
    hasInstanceRestore = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stays idle when no user is logged in and creates a session when user logs in", async () => {
    const { rerender } = render(
      <MessagingProvider>
        <Probe />
      </MessagingProvider>,
    );

    expect(screen.getByTestId("status")).toHaveTextContent("idle");
    expect(screen.getByTestId("keys-status")).toHaveTextContent("idle");
    expect(screen.getByTestId("session-user")).toHaveTextContent("none");
    expect(sessionTracker.created).toHaveLength(0);

    const aliceId = trackUserId("alice");
    authMock.user = makeAuthUser(aliceId, "alice");
    rerender(
      <MessagingProvider>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("status")).toHaveTextContent("ready");
        expect(screen.getByTestId("keys-status")).toHaveTextContent("ok");
      },
      { timeout: 10_000 },
    );

    expect(screen.getByTestId("session-user")).toHaveTextContent(aliceId);
    expect(sessionTracker.openSet.size).toBe(1);
    expect(keyServer.putCalls).toBe(1);
  });

  it("StrictMode double mount leaves exactly one open session and leaks no IndexedDB handles", async () => {
    const aliceId = trackUserId("strict-alice");
    authMock.user = makeAuthUser(aliceId, "alice");

    const { unmount } = render(
      <React.StrictMode>
        <MessagingProvider>
          <Probe />
        </MessagingProvider>
      </React.StrictMode>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("status")).toHaveTextContent("ready");
        expect(screen.getByTestId("keys-status")).toHaveTextContent("ok");
      },
      { timeout: 10_000 },
    );

    // StrictMode ran mount -> cleanup -> mount, so at most 1 session remains open
    expect(sessionTracker.openSet.size).toBe(1);
    expect(sessionTracker.created.length).toBeGreaterThanOrEqual(2);
    expect(sessionTracker.closedCount).toBe(sessionTracker.created.length - 1);
    expect(keyServer.putCalls).toBe(1);

    // Only the active session's signal store should hold an open connection (at most 1)
    const signalDbName = `nullspace-signal-${aliceId}`;
    expect(getOpenDbConnectionCount(IndexedDBSignalStore, signalDbName)).toBeLessThanOrEqual(1);

    unmount();
    expect(sessionTracker.openSet.size).toBe(0);
    expect(getOpenDbConnectionCount(IndexedDBSignalStore, signalDbName)).toBe(0);
    expect(getOpenDbConnectionCount(MessageStore, `nullspace-messages-${aliceId}`)).toBe(0);
    expect(getOpenDbConnectionCount(VerificationStore, `nullspace-trust-${aliceId}`)).toBe(0);
  });

  it("closes the session on logout and switches sessions cleanly when user changes", async () => {
    const aliceId = trackUserId("alice");
    const bobId = trackUserId("bob");
    authMock.user = makeAuthUser(aliceId, "alice");

    const { rerender } = render(
      <MessagingProvider>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("keys-status")).toHaveTextContent("ok");
      },
      { timeout: 10_000 },
    );
    const aliceSession = Array.from(sessionTracker.openSet)[0];
    expect(aliceSession.userId).toBe(aliceId);

    // Switch to Bob
    authMock.user = makeAuthUser(bobId, "bob");
    rerender(
      <MessagingProvider>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("session-user")).toHaveTextContent(bobId);
        expect(screen.getByTestId("keys-status")).toHaveTextContent("ok");
      },
      { timeout: 10_000 },
    );

    expect(sessionTracker.openSet.has(aliceSession)).toBe(false);
    expect(sessionTracker.openSet.size).toBe(1);
    expect(getOpenDbConnectionCount(IndexedDBSignalStore, `nullspace-signal-${aliceId}`)).toBe(0);

    // Logout
    authMock.user = null;
    rerender(
      <MessagingProvider>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("status")).toHaveTextContent("idle");
    });

    expect(screen.getByTestId("keys-status")).toHaveTextContent("idle");
    expect(screen.getByTestId("session-user")).toHaveTextContent("none");
    expect(sessionTracker.openSet.size).toBe(0);
    expect(getOpenDbConnectionCount(IndexedDBSignalStore, `nullspace-signal-${bobId}`)).toBe(0);
  });

  it("sets keysStatus to failed when publishKeys fails, without crashing or stopping the app", async () => {
    const aliceId = trackUserId("fail-alice");
    authMock.user = makeAuthUser(aliceId, "alice");
    keyServer.putStatus = 500;

    render(
      <MessagingProvider>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("keys-status")).toHaveTextContent("failed");
      },
      { timeout: 10_000 },
    );

    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(screen.getByTestId("app-alive")).toHaveTextContent("app rendered");
    expect(sessionTracker.openSet.size).toBe(1);
  });

  it("runs publishKeys on a 6-hour interval via the injectable timer and clears it on logout", async () => {
    const aliceId = trackUserId("timer-alice");
    authMock.user = makeAuthUser(aliceId, "alice");

    let registeredMs = 0;
    let registeredCb: (() => void) | null = null;
    let cleared = false;

    const fakeTimer: MessagingTimer = {
      setInterval: (cb, ms) => {
        registeredCb = cb;
        registeredMs = ms;
        return 42;
      },
      clearInterval: (id) => {
        if (id === 42) cleared = true;
      },
    };

    const { rerender } = render(
      <MessagingProvider timer={fakeTimer}>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("keys-status")).toHaveTextContent("ok");
      },
      { timeout: 10_000 },
    );

    expect(registeredMs).toBe(KEY_PUBLISH_INTERVAL_MS);
    expect(registeredMs).toBe(6 * 60 * 60 * 1000);
    // ensureKeysPublished calls /keys/count once itself and once inside maintainPrekeys
    expect(keyServer.countCalls).toBe(2);

    const activeSession = Array.from(sessionTracker.openSet)[0];
    const publishSpy = vi.spyOn(activeSession, "publishKeys");

    await act(async () => {
      registeredCb?.();
    });

    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(1);
      expect(keyServer.countCalls).toBe(4);
    });
    expect(keyServer.putCalls).toBe(1);

    authMock.user = null;
    rerender(
      <MessagingProvider timer={fakeTimer}>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("status")).toHaveTextContent("idle");
    });
    expect(cleared).toBe(true);
  });

  it("subscribes to optional socket frames and cleans up on unmount", async () => {
    const aliceId = trackUserId("socket-alice");
    authMock.user = makeAuthUser(aliceId, "alice");

    let frameHandler: ((frame: ServerFrame) => void) | null = null;
    const unsubSpy = vi.fn();
    const socket: MessagingSocket = {
      on: (event, handler) => {
        if (event === "frame") {
          frameHandler = handler;
        }
        return unsubSpy;
      },
    };

    const { unmount } = render(
      <MessagingProvider socket={socket}>
        <Probe />
      </MessagingProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("status")).toHaveTextContent("ready");
        expect(screen.getByTestId("keys-status")).toHaveTextContent("ok");
      },
      { timeout: 10_000 },
    );

    const activeSession = Array.from(sessionTracker.openSet)[0];
    const handleSpy = vi.spyOn(activeSession, "handleServerFrame");
    expect(frameHandler).not.toBeNull();

    const typingFrame: ServerFrame = {
      v: 1,
      type: "TYPING",
      conversation_id: crypto.randomUUID(),
      user_id: crypto.randomUUID(),
    };
    frameHandler!(typingFrame);
    await waitFor(() => {
      expect(handleSpy).toHaveBeenCalledTimes(1);
      expect(handleSpy).toHaveBeenCalledWith(typingFrame);
    });

    unmount();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
  });

  it("wires one WsClient for outgoing SecureMessenger frames and single-delivery incoming frames, and isolates drafts per user", async () => {
    const aliceId = crypto.randomUUID();
    const bobId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    const msgId = crypto.randomUUID();
    userIdsToClean.add(aliceId);
    userIdsToClean.add(bobId);

    // Provision Bob's keys on FakeKeyServer so Alice and Bob can exchange real E2EE messages
    const bobSignal = new IndexedDBSignalStore(bobId);
    await ensureKeysPublished({
      userId: bobId,
      store: bobSignal,
      authFetch: keyServer.createAuthFetch(bobId),
    });
    const bobSessions = new SessionManager(bobId, bobSignal, keyServer);

    class MockWsClient implements WsClient {
      status: WsConnectionStatus = "disconnected";
      disposed = false;
      connected = false;
      sentFrames: ClientFrame[] = [];
      listeners = new Map<WsEventName, Set<WsEventHandler<WsEventName>>>();

      connect() {
        this.connected = true;
      }
      disconnect() {
        this.setStatus("disconnected");
      }
      dispose() {
        this.disposed = true;
        this.listeners.clear();
      }
      send(frame: ClientFrame) {
        this.sentFrames.push(frame);
      }
      isAuthenticated() {
        return this.status === "authenticated";
      }
      isDisposed() {
        return this.disposed;
      }
      getStatus() {
        return this.status;
      }
      getUserId() {
        return authMock.user?.user_id ?? null;
      }
      on<K extends WsEventName>(event: K, handler: WsEventHandler<K>) {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(handler as WsEventHandler<WsEventName>);
        return () => set?.delete(handler as WsEventHandler<WsEventName>);
      }
      setStatus(next: WsConnectionStatus) {
        this.status = next;
        for (const h of this.listeners.get("status") ?? []) {
          (h as WsEventHandler<"status">)(next);
        }
      }
      emitFrame(frame: ServerFrame) {
        for (const h of this.listeners.get("frame") ?? []) {
          (h as WsEventHandler<"frame">)(frame);
        }
      }
    }

    const clients: MockWsClient[] = [];
    const api: MessagingApi = {
      listConversations: vi.fn().mockResolvedValue([
        {
          id: convId,
          peer: {
            user_id: bobId,
            username: "bob",
            display_name: "Bob",
            created_at: "2026-12-01T00:00:00.000000Z",
          },
          createdAt: "2026-12-01T00:00:00.000000Z",
          lastMessageAt: null,
          unreadCount: 0,
        },
      ]),
      createConversation: vi.fn(),
      fetchMessages: vi.fn().mockResolvedValue([]),
    };

    let latestCtx!: ReturnType<typeof useMessaging>;
    function TransportProbe() {
      latestCtx = useMessaging();
      return (
        <div>
          <span data-testid="keys-status">{latestCtx.keysStatus}</span>
          <span data-testid="conn-status">{latestCtx.connectionStatus}</span>
          <span data-testid="conv-count">{latestCtx.conversations.length}</span>
          <span data-testid="draft-val">{latestCtx.drafts[convId] ?? ""}</span>
          <span data-testid="msg-count">
            {latestCtx.timelines[convId]?.messages.length ?? 0}
          </span>
        </div>
      );
    }

    authMock.user = makeAuthUser(aliceId, "alice");
    const { rerender } = render(
      <MessagingProvider
        wsClientFactory={() => {
          const c = new MockWsClient();
          clients.push(c);
          return c;
        }}
        transportApi={api}
      >
        <TransportProbe />
      </MessagingProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("keys-status")).toHaveTextContent("ok");
      },
      { timeout: 10_000 },
    );

    await waitFor(() => {
      expect(clients).toHaveLength(1);
      expect(clients[0].connected).toBe(true);
    });

    const activeSession = Array.from(sessionTracker.openSet)[0];
    const secureHandleSpy = vi.spyOn(activeSession, "handleServerFrame");
    const decryptSpy = vi.spyOn(activeSession.sessions, "decrypt");

    await act(async () => {
      clients[0].setStatus("authenticated");
    });

    await waitFor(() => {
      expect(screen.getByTestId("conn-status")).toHaveTextContent("authenticated");
      expect(screen.getByTestId("conv-count")).toHaveTextContent("1");
    });

    // Save a draft for Alice
    await act(async () => {
      latestCtx.setDraft(convId, "Alice draft");
    });
    expect(screen.getByTestId("draft-val")).toHaveTextContent("Alice draft");

    // Outgoing sendMessage encrypts via SecureMessenger and sends ciphertext over the single WsClient
    await act(async () => {
      latestCtx.sendMessage(convId, "Secret outgoing text");
    });
    await waitFor(() => {
      expect(clients[0].sentFrames).toHaveLength(1);
    });
    const sentFrame = clients[0].sentFrames[0];
    expect(sentFrame.type).toBe("MESSAGE");
    if (sentFrame.type === "MESSAGE") {
      expect(sentFrame.body).not.toContain("Secret outgoing text");
      expect(sentFrame.body).not.toContain(btoa("Secret outgoing text").slice(0, 10));
    }

    // Incoming encrypted MESSAGE frame reaches SecureMessenger once and decrypts
    const encryptedFromBob = await bobSessions.encrypt(
      aliceId,
      encodeMessagePayload({ type: "TEXT", text: "Encrypted hello" }),
    );
    await act(async () => {
      clients[0].emitFrame({
        v: 1,
        type: "MESSAGE",
        message_id: msgId,
        conversation_id: convId,
        sender_id: bobId,
        version_no: 1,
        ctype: encryptedFromBob.type,
        body: encryptedFromBob.body,
        created_at: "2026-12-10T12:00:00Z",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("msg-count")).toHaveTextContent("2");
    });
    expect(
      latestCtx.timelines[convId].messages.some((m) => m.text === "Encrypted hello"),
    ).toBe(true);
    expect(secureHandleSpy).toHaveBeenCalledTimes(1);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    // Switch to Bob: Alice's WsClient is disposed, Bob has no Alice draft or messages
    authMock.user = makeAuthUser(bobId, "bob");
    rerender(
      <MessagingProvider
        wsClientFactory={() => {
          const c = new MockWsClient();
          clients.push(c);
          return c;
        }}
        transportApi={api}
      >
        <TransportProbe />
      </MessagingProvider>,
    );

    await waitFor(() => {
      expect(clients[0].disposed).toBe(true);
      expect(clients).toHaveLength(2);
    });
    expect(screen.getByTestId("draft-val")).toHaveTextContent("");
    expect(screen.getByTestId("msg-count")).toHaveTextContent("0");
    bobSignal.close();
  });

  it("supports swapping transport via createTransport boundary", async () => {
    const aliceId = trackUserId("swap-alice");
    authMock.user = makeAuthUser(aliceId, "alice");

    const customSnapshot: MessagingTransportSnapshot = {
      connectionStatus: "authenticated",
      conversations: [],
      conversationsLoading: false,
      conversationsError: null,
      activeConversationId: null,
      timelines: {},
      drafts: { c1: "from-custom-transport" },
    };

    const customTransport: MessagingTransport = {
      getSnapshot: () => customSnapshot,
      subscribe: () => () => {},
      handleServerFrame: vi.fn(),
      handleConnectionStatus: vi.fn(),
      setActiveConversation: vi.fn(),
      refreshConversations: vi.fn().mockResolvedValue(undefined),
      startConversation: vi.fn(),
      loadOlderMessages: vi.fn().mockResolvedValue(undefined),
      retryLoadMessages: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "custom-id" }),
      retryMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "custom-id" }),
      markPeerVerified: vi.fn().mockResolvedValue(undefined),
      continueWithNewKey: vi.fn().mockResolvedValue({ ok: true, clientMsgId: "custom-id" }),
      setDraft: vi.fn(),
      markConversationRead: vi.fn(),
      dispose: vi.fn(),
    };

    function SwapProbe() {
      const ctx = useMessaging();
      return (
        <div>
          <span data-testid="swap-status">{ctx.connectionStatus}</span>
          <span data-testid="swap-draft">{ctx.drafts.c1}</span>
        </div>
      );
    }

    const { unmount } = render(
      <MessagingProvider createTransport={() => customTransport}>
        <SwapProbe />
      </MessagingProvider>,
    );

    expect(screen.getByTestId("swap-status")).toHaveTextContent("authenticated");
    expect(screen.getByTestId("swap-draft")).toHaveTextContent("from-custom-transport");
    unmount();
    expect(customTransport.dispose).toHaveBeenCalledTimes(1);
  });

  it("P6.3: forwards sendMedia options (onBubbleCreated) through the real MessagingProvider", async () => {
    const aliceId = trackUserId("fwd-alice");
    authMock.user = makeAuthUser(aliceId, "alice");
    const customSnapshot: MessagingTransportSnapshot = {
      connectionStatus: "authenticated",
      conversations: [],
      conversationsLoading: false,
      conversationsError: null,
      activeConversationId: null,
      timelines: {},
      drafts: {},
    };
    const sendMedia = vi.fn(
      async (
        _cid: string,
        _prepared: unknown,
        options?: { onBubbleCreated?: () => void },
      ) => {
        options?.onBubbleCreated?.();
        return { ok: true as const, clientMsgId: "cm-forwarded" };
      },
    );
    const customTransport: MessagingTransport = {
      getSnapshot: () => customSnapshot,
      subscribe: () => () => {},
      handleServerFrame: vi.fn(),
      handleConnectionStatus: vi.fn(),
      setActiveConversation: vi.fn(),
      refreshConversations: vi.fn().mockResolvedValue(undefined),
      startConversation: vi.fn(),
      loadOlderMessages: vi.fn().mockResolvedValue(undefined),
      retryLoadMessages: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "x" }),
      retryMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "x" }),
      sendMedia,
      markPeerVerified: vi.fn().mockResolvedValue(undefined),
      continueWithNewKey: vi.fn().mockResolvedValue({ ok: true, clientMsgId: "x" }),
      setDraft: vi.fn(),
      markConversationRead: vi.fn(),
      dispose: vi.fn(),
    };

    let ctxRef!: ReturnType<typeof useMessaging>;
    function Probe() {
      ctxRef = useMessaging();
      return null;
    }

    render(
      <MessagingProvider createTransport={() => customTransport}>
        <Probe />
      </MessagingProvider>,
    );

    const onBubbleCreated = vi.fn();
    const res = await ctxRef.sendMedia!(
      "c-1",
      {
        bytes: new Uint8Array([1, 2, 3]),
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/gif" }),
        mime: "image/gif",
      },
      { onBubbleCreated },
    );

    expect(res).toEqual({ ok: true, clientMsgId: "cm-forwarded" });
    expect(onBubbleCreated).toHaveBeenCalledTimes(1);
    expect(sendMedia).toHaveBeenCalledWith(
      "c-1",
      expect.objectContaining({ mime: "image/gif" }),
      { onBubbleCreated },
    );
  });
});
