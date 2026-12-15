// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { webcrypto } from "node:crypto";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { wipePrekeyState } from "../crypto/prekeyMaintenance";
import { VerificationStore } from "../crypto/verification";
import { API_URL } from "../lib/api";
import type { AuthUser } from "../lib/auth";
import type { ServerFrame } from "../lib/protocol";
import { MessageStore } from "../store/messageStore";
import { FakeKeyServer } from "../test/fakeKeyServer";
import type { MessagingSession } from "./session";
import {
  KEY_PUBLISH_INTERVAL_MS,
  MessagingProvider,
  type MessagingSocket,
  type MessagingTimer,
} from "./MessagingProvider";
import { useMessaging } from "./useMessaging";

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
    vi.stubGlobal("crypto", webcrypto);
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

    await waitFor(() => {
      expect(screen.getByTestId("status")).toHaveTextContent("ready");
    });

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
    expect(handleSpy).toHaveBeenCalledWith(typingFrame);

    unmount();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
  });
});
