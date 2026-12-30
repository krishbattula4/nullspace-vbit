// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { setWebCrypto } from "@privacyresearch/libsignal-protocol-typescript";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { toBase64, type PublicPreKeyBundle } from "../crypto/bundle";
import * as keyPublisherModule from "../crypto/keyPublisher";
import { ensureIdentity, generateOneTimePreKeys, generateSignedPreKey } from "../crypto/keys";
import { wipePrekeyState } from "../crypto/prekeyMaintenance";
import { safetyNumberWith } from "../crypto/safetyNumber";
import { VerificationStore, type VerificationState } from "../crypto/verification";
import { API_URL } from "../lib/api";
import * as authModule from "../lib/auth";
import * as AuthContextModule from "../lib/AuthContext";
import type { ClientFrame, ClientMessageFrame, ServerFrame } from "../lib/protocol";
import type { WsClient, WsConnectionStatus, WsEventHandler, WsEventName } from "../lib/wsClient";
import { MessagingProvider } from "../messaging/MessagingProvider";
import type { ChatPeer, MessagingApi } from "../messaging/transport";
import * as useMessagingModule from "../messaging/useMessaging";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { ChatPage } from "../pages/ChatPage";
import { MessageStore } from "../store/messageStore";
import { FakeKeyServer } from "../test/fakeKeyServer";
import { createJsdomWebCrypto } from "../test/jsdomWebCrypto";
import { HeaderBadge } from "./HeaderBadge";
import { KeyChangedBanner } from "./KeyChangedBanner";
import { StatusDot } from "./StatusDot";
import { VerificationScreen } from "./VerificationScreen";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,FAKEQR"),
  },
}));

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CONV_BOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const BOB: ChatPeer = {
  user_id: BOB_ID,
  username: "bob_dev",
  display_name: "Bob Builder",
  created_at: "2026-12-01T00:00:00.000000Z",
};

function makeMessagingValue(
  overrides: Partial<MessagingContextValue> = {},
): MessagingContextValue {
  return {
    status: "ready",
    session: null,
    keysStatus: "ok",
    connectionStatus: "authenticated",
    conversations: [
      {
        id: CONV_BOB,
        peer: BOB,
        createdAt: "2026-12-01T10:00:00.000000Z",
        lastMessageAt: "2026-12-16T10:00:00.000000Z",
        unreadCount: 0,
      },
    ],
    conversationsLoading: false,
    conversationsError: null,
    activeConversationId: CONV_BOB,
    timelines: {},
    drafts: {},
    peerTrustStates: { [BOB_ID]: "UNVERIFIED" },
    peerKeyChangeTokens: {},
    setActiveConversation: vi.fn(),
    refreshConversations: vi.fn().mockResolvedValue(undefined),
    startConversation: vi.fn(),
    loadOlderMessages: vi.fn().mockResolvedValue(undefined),
    retryLoadMessages: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "cm-1" }),
    retryMessage: vi.fn(),
    markPeerVerified: vi.fn().mockResolvedValue(undefined),
    continueWithNewKey: vi.fn().mockResolvedValue({ ok: true, clientMsgId: "cm-1" }),
    setDraft: vi.fn(),
    markConversationRead: vi.fn(),
    ...overrides,
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <span data-testid="pathname">{loc.pathname}</span>;
}

async function seedTestUserKeys(
  userId: string,
  keyServer: FakeKeyServer,
): Promise<IndexedDBSignalStore> {
  const store = new IndexedDBSignalStore(userId);
  const { identityKeyPair, registrationId } = await ensureIdentity(store);
  const signedPreKey = await generateSignedPreKey(store, identityKeyPair, 1);
  const oneTimePreKeys = await generateOneTimePreKeys(store, 1, 2);
  const bundle: PublicPreKeyBundle = {
    userId,
    registrationId,
    identityKey: toBase64(identityKeyPair.pubKey),
    signedPreKey: {
      keyId: signedPreKey.keyId,
      publicKey: toBase64(signedPreKey.publicKey),
      signature: toBase64(signedPreKey.signature),
    },
    oneTimePreKeys: oneTimePreKeys.map((k) => ({
      keyId: k.keyId,
      publicKey: toBase64(k.publicKey),
    })),
    createdAt: new Date().toISOString(),
  };
  const putRes = await keyServer.authFetch(
    "/keys/bundle",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    },
    userId,
  );
  if (!putRes.ok) {
    throw new Error(`Failed to seed keys for ${userId}: HTTP ${putRes.status}`);
  }
  return store;
}

describe("Verification UI (TASK P4.6)", () => {
  const createdUsers = new Set<string>();
  let origIsSecureContext: boolean;

  const origHasInstance = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);

  beforeEach(() => {
    localStorage.clear();
    origIsSecureContext = window.isSecureContext;
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: false,
    });
    const compatCrypto = createJsdomWebCrypto();
    vi.stubGlobal("crypto", compatCrypto);
    setWebCrypto(compatCrypto);
    Object.defineProperty(ArrayBuffer, Symbol.hasInstance, {
      value: (instance: unknown) =>
        Object.prototype.toString.call(instance) === "[object ArrayBuffer]",
      configurable: true,
    });
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (origHasInstance) {
      Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInstance);
    }
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: origIsSecureContext,
    });
    for (const userId of createdUsers) {
      await new IndexedDBSignalStore(userId).wipe().catch(() => {});
      await new MessageStore(userId).wipe().catch(() => {});
      await new VerificationStore(userId).wipe().catch(() => {});
      await wipePrekeyState(userId).catch(() => {});
    }
    createdUsers.clear();
  });

  it("renders label, icon, and colour class for all three states on StatusDot and HeaderBadge", () => {
    const cases: Array<{ state: VerificationState; label: string; cls: string }> = [
      { state: "UNVERIFIED", label: "Unverified", cls: "verify-status-amber" },
      { state: "VERIFIED", label: "Verified", cls: "verify-status-green" },
      { state: "KEY_CHANGED", label: "Key changed", cls: "verify-status-red" },
    ];

    for (const item of cases) {
      const { container, unmount } = render(
        <MemoryRouter>
          <StatusDot state={item.state} />
          <HeaderBadge state={item.state} to={`/chat/${CONV_BOB}/verify`} peerName="Bob Builder" />
        </MemoryRouter>,
      );

      const dot = container.querySelector(".verify-status-dot")!;
      expect(dot).toHaveClass(item.cls);
      expect(dot).toHaveTextContent(item.label);
      expect(dot.querySelector("svg")).not.toBeNull();

      const badge = screen.getByRole("link", { name: new RegExp(item.label, "i") });
      expect(badge).toHaveClass(item.cls);
      expect(badge).toHaveAttribute("href", `/chat/${CONV_BOB}/verify`);
      expect(badge.querySelector("svg")).not.toBeNull();
      unmount();
    }
  });

  it("KeyChangedBanner shows only Verify again and I understand, ignores Escape/outside clicks, hides in memory, and returns on remount", async () => {
    const user = userEvent.setup();
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({
        peerTrustStates: { [BOB_ID]: "KEY_CHANGED" },
        peerKeyChangeTokens: { [BOB_ID]: "2026-12-18T12:00:00Z#1" },
      }),
    );

    const mountTree = () =>
      render(
        <MemoryRouter initialEntries={[`/chat/${CONV_BOB}`]}>
          <LocationProbe />
          <Routes>
            <Route path="/chat/:conversationId" element={<ChatPage />} />
            <Route path="/chat/:conversationId/verify" element={<div>Verify Route</div>} />
          </Routes>
        </MemoryRouter>,
      );

    const first = mountTree();
    const banner = screen.getByRole("alert");
    expect(banner).toHaveTextContent(/Bob Builder/i);
    expect(banner).toHaveTextContent(/their encryption key changed/i);
    expect(banner).toHaveTextContent(/reinstalled or cleared their browser data, or if someone is intercepting/i);

    const bannerButtons = within(banner).getAllByRole("button");
    expect(bannerButtons.map((b) => b.textContent)).toEqual(["Verify again", "I understand"]);

    // Escape and clicking outside do not dismiss the banner.
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("heading", { name: "Bob Builder" }));
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // "I understand" hides banner in memory, while sidebar StatusDot and HeaderBadge remain red.
    await user.click(screen.getByRole("button", { name: "I understand" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Key changed/i })).toHaveClass("verify-status-red");
    const sidebarDot = document.querySelector(".conv-list .verify-status-dot")!;
    expect(sidebarDot).toHaveClass("verify-status-red");
    expect(sidebarDot).toHaveTextContent("Key changed");

    // Remounting (like a reload) brings the banner back.
    first.unmount();
    mountTree();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/their encryption key changed/i);

    // "Verify again" navigates to the verification screen.
    await user.click(screen.getByRole("button", { name: "Verify again" }));
    expect(screen.getByTestId("pathname")).toHaveTextContent(`/chat/${CONV_BOB}/verify`);
  });

  it("KeyChangedBanner renders standalone with strictly two buttons", () => {
    const onDismiss = vi.fn();
    render(
      <MemoryRouter>
        <KeyChangedBanner peerName="Bob Builder" conversationId={CONV_BOB} onDismiss={onDismiss} />
      </MemoryRouter>,
    );
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveTextContent("Verify again");
    expect(buttons[1]).toHaveTextContent("I understand");
  });

  it("VerificationScreen shows 'Send a message first so you can verify' when peer has no trust record key yet", async () => {
    const aliceId = ALICE_ID;
    createdUsers.add(aliceId);
    const signalStore = new IndexedDBSignalStore(aliceId);
    await ensureIdentity(signalStore);
    const verificationStore = new VerificationStore(aliceId);

    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue({
      user: {
        user_id: aliceId,
        username: "alice",
        display_name: "Alice",
        created_at: "2026-12-01T00:00:00Z",
      },
      isLoading: false,
      isAuthenticated: true,
      isOffline: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      retryConnection: vi.fn(),
    });

    const mockSession = {
      signalStore,
      verificationStore,
    } as unknown as NonNullable<MessagingContextValue["session"]>;

    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({ session: mockSession }),
    );

    render(
      <MemoryRouter initialEntries={[`/chat/${CONV_BOB}/verify`]}>
        <Routes>
          <Route path="/chat/:conversationId/verify" element={<VerificationScreen />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Send a message first so you can verify")).toBeInTheDocument();
  });

  it("VerificationScreen computes 12x5 safety number from TrustRecord matching safetyNumberWith, supports KEY_CHANGED before acceptNewIdentity, and handles Verify", async () => {
    const user = userEvent.setup();
    const aliceId = ALICE_ID;
    const bobId = BOB_ID;
    createdUsers.add(aliceId);
    createdUsers.add(bobId);

    const aliceSignal = new IndexedDBSignalStore(aliceId);
    await ensureIdentity(aliceSignal);
    const bobSignal1 = new IndexedDBSignalStore(bobId);
    const bobKeys1 = await ensureIdentity(bobSignal1);

    // Store bobKeys1 in Signal store AND TrustRecord (normal established state).
    await aliceSignal.saveIdentity(`${bobId}.1`, bobKeys1.identityKeyPair.pubKey);
    const verificationStore = new VerificationStore(aliceId);
    await verificationStore.recordFirstUse(bobId, bobKeys1.identityKeyPair.pubKey);

    const normalExpected = await safetyNumberWith(aliceSignal, aliceId, bobId);
    expect(normalExpected).not.toBeNull();
    expect(normalExpected!.groups).toHaveLength(12);

    const bobSignal2 = new IndexedDBSignalStore(`${bobId}-2`);
    createdUsers.add(`${bobId}-2`);
    const bobKeys2 = await ensureIdentity(bobSignal2);

    let trustState: VerificationState = "UNVERIFIED";
    const markPeerVerified = vi.fn(async () => {
      const rec = await verificationStore.markVerified(bobId);
      trustState = rec.state;
    });

    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue({
      user: {
        user_id: aliceId,
        username: "alice",
        display_name: "Alice",
        created_at: "2026-12-01T00:00:00Z",
      },
      isLoading: false,
      isAuthenticated: true,
      isOffline: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      retryConnection: vi.fn(),
    });

    const mockSession = {
      signalStore: aliceSignal,
      verificationStore,
    } as unknown as NonNullable<MessagingContextValue["session"]>;

    const spy = vi.spyOn(useMessagingModule, "useMessaging");
    spy.mockImplementation(() =>
      makeMessagingValue({
        session: mockSession,
        peerTrustStates: { [bobId]: trustState },
        markPeerVerified,
      }),
    );

    const { rerender } = render(
      <MemoryRouter initialEntries={[`/chat/${CONV_BOB}/verify`]}>
        <Routes>
          <Route path="/chat/:conversationId/verify" element={<VerificationScreen />} />
        </Routes>
      </MemoryRouter>,
    );

    // 12 groups of 5 digits rendered and identical to safetyNumberWith in normal case.
    const grid = await screen.findByLabelText("Safety number digits", undefined, {
      timeout: 10_000,
    });
    const renderedGroups = Array.from(grid.querySelectorAll(".verify-digit-group")).map(
      (el) => el.textContent,
    );
    expect(renderedGroups).toHaveLength(12);
    for (const grp of renderedGroups) {
      expect(grp).toMatch(/^\d{5}$/);
    }
    expect(renderedGroups).toEqual(normalExpected!.groups);

    // Simulate KEY_CHANGED in TrustRecord BEFORE acceptNewIdentity runs (SignalStore still holds bobKeys1).
    await verificationStore.observeIdentity(bobId, bobKeys2.identityKeyPair.pubKey);
    trustState = "KEY_CHANGED";
    rerender(
      <MemoryRouter initialEntries={[`/chat/${CONV_BOB}/verify`]}>
        <Routes>
          <Route path="/chat/:conversationId/verify" element={<VerificationScreen />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(
      async () => {
        const updatedGroups = Array.from(
          screen.getByLabelText("Safety number digits").querySelectorAll(".verify-digit-group"),
        ).map((el) => el.textContent);
        expect(updatedGroups).not.toEqual(normalExpected!.groups);
      },
      { timeout: 10_000 },
    );

    // Compare aloud marks verified.
    await user.click(screen.getByRole("button", { name: "We compared the numbers aloud" }));
    expect(markPeerVerified).toHaveBeenCalledWith(bobId, CONV_BOB);
  });

  it("live MessagingProvider flow: live key-change updates dot/badge/banner, blocked send recovers once via Continue with new key, and re-verify clears banner even if server fails", async () => {
    const user = userEvent.setup();
    const userId = ALICE_ID;
    createdUsers.add(userId);
    createdUsers.add(BOB_ID);

    const origHasInstance = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);
    Object.defineProperty(ArrayBuffer, Symbol.hasInstance, {
      value: (instance: unknown) =>
        Object.prototype.toString.call(instance) === "[object ArrayBuffer]",
      configurable: true,
    });

    try {
      vi.spyOn(AuthContextModule, "useAuth").mockReturnValue({
        user: {
          user_id: userId,
          username: "alice",
          display_name: "Alice",
          created_at: "2026-12-01T00:00:00Z",
        },
        isLoading: false,
        isAuthenticated: true,
        isOffline: false,
        login: vi.fn(),
        register: vi.fn(),
        logout: vi.fn(),
        retryConnection: vi.fn(),
      });

      const keyServer = new FakeKeyServer(userId);
      vi.spyOn(authModule, "getAccessToken").mockReturnValue("test-access-token");
      vi.spyOn(authModule, "authFetch").mockImplementation((path, init) =>
        keyServer.authFetch(path, init, userId),
      );
      vi.spyOn(keyPublisherModule, "ensureKeysPublished").mockResolvedValue({
        status: "ok",
        published: false,
      });

      const aliceSignal = await seedTestUserKeys(userId, keyServer);
      aliceSignal.close();
      const bobSignal1 = await seedTestUserKeys(BOB_ID, keyServer);

      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), API_URL);
        if (url.pathname.startsWith("/keys/")) {
          return keyServer.authFetch(url.pathname, init, userId);
        }
        return new Response("{}", { status: 500 });
      });

      class FakeWsClient implements WsClient {
        status: WsConnectionStatus = "disconnected";
        sentFrames: ClientFrame[] = [];
        listeners = new Map<WsEventName, Set<WsEventHandler<WsEventName>>>();
        connect() {
          this.setStatus("authenticated");
        }
        disconnect() {}
        dispose() {
          this.listeners.clear();
        }
        send(frame: ClientFrame) {
          this.sentFrames.push(frame);
        }
        isAuthenticated() {
          return this.status === "authenticated";
        }
        isDisposed() {
          return false;
        }
        getStatus() {
          return this.status;
        }
        getUserId() {
          return userId;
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
          for (const h of this.listeners.get("status") ?? []) h(next);
        }
        emitFrame(frame: ServerFrame) {
          for (const h of this.listeners.get("frame") ?? []) h(frame);
        }
      }

      const wsClient = new FakeWsClient();
      const verifyConversation = vi.fn().mockRejectedValue(new Error("Server verify failed"));
      const transportApi: MessagingApi = {
        listConversations: vi.fn().mockResolvedValue([
          {
            id: CONV_BOB,
            peer: BOB,
            createdAt: "2026-12-01T10:00:00.000000Z",
            lastMessageAt: "2026-12-16T10:00:00.000000Z",
            unreadCount: 0,
          },
        ]),
        createConversation: vi.fn(),
        fetchMessages: vi.fn().mockResolvedValue([]),
        verifyConversation,
      };

      let sessionRef: MessagingContextValue["session"] = null;
      function SessionSpy() {
        sessionRef = useMessagingModule.useMessaging().session;
        return null;
      }

      function AppHarness() {
        const [tick, setTick] = useState(0);
        return (
          <MessagingProvider
            wsClientFactory={() => wsClient}
            transportApi={transportApi}
            draftStorage={null}
          >
            <SessionSpy />
            <button type="button" onClick={() => setTick((t) => t + 1)}>
              RemountChat
            </button>
            <MemoryRouter initialEntries={[`/chat/${CONV_BOB}`]}>
              <Routes>
                <Route path="/chat/:conversationId" element={<ChatPage key={tick} />} />
                <Route path="/chat/:conversationId/verify" element={<VerificationScreen />} />
              </Routes>
            </MemoryRouter>
          </MessagingProvider>
        );
      }

      render(<AppHarness />);

      // Starts Unverified.
      expect(await screen.findByRole("link", { name: /Unverified/i })).toHaveClass(
        "verify-status-amber",
      );

      // Send initial message to establish Bob's first identity key.
      await user.type(screen.getByLabelText("Message Bob Builder"), "First msg{Enter}");
      await waitFor(
        () => {
          expect(wsClient.sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      const firstFrame = wsClient.sentFrames[0] as ClientMessageFrame;
      await act(async () => {
        wsClient.emitFrame({
          v: 1,
          type: "ACK",
          client_msg_id: firstFrame.client_msg_id,
          message_id: "55555555-5555-4555-8555-555555555555",
          status: "SENT",
          created_at: "2026-12-16T10:01:00Z",
        });
      });

      // Bob wipes and publishes a new identity key; Alice clears session (without acceptNewIdentity) so next send detects change.
      await bobSignal1.wipe();
      await wipePrekeyState(BOB_ID);
      await seedTestUserKeys(BOB_ID, keyServer);
      await sessionRef!.signalStore.removeAllSessions(BOB_ID);
      await sessionRef!.signalStore.removeSession(`${BOB_ID}.1`);

      const acceptSpy = vi.spyOn(sessionRef!.sessions, "acceptNewIdentity");

      // Blocked send triggers KEY_CHANGED -> updates dot, badge, and banner without reload.
      await user.type(screen.getByLabelText("Message Bob Builder"), "Blocked msg{Enter}");

      const continueBtn = await screen.findByRole("button", { name: "Continue with new key" });
      expect(continueBtn).toBeInTheDocument();
      expect(acceptSpy).not.toHaveBeenCalled();
      expect(wsClient.sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);

      await waitFor(() => {
        expect(screen.getByRole("link", { name: /Key changed/i })).toHaveClass(
          "verify-status-red",
        );
        const sidebarDot = document.querySelector(".conv-list .verify-status-dot");
        expect(sidebarDot).toHaveClass("verify-status-red");
        expect(sidebarDot).toHaveTextContent("Key changed");
        const bannerEl = document.querySelector(".key-changed-banner");
        expect(bannerEl).toHaveAttribute("role", "alert");
        expect(bannerEl).toHaveTextContent(/their encryption key changed/i);
      });

      // Clicking "Continue with new key" calls acceptNewIdentity once and retries once; state stays KEY_CHANGED.
      await user.click(continueBtn);
      await waitFor(() => {
        expect(acceptSpy).toHaveBeenCalledTimes(1);
        expect(wsClient.sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(2);
      });
      expect(screen.getByRole("link", { name: /Key changed/i })).toHaveClass("verify-status-red");

      // Navigate to VerificationScreen and mark verified even though POST /verify fails.
      await user.click(screen.getByRole("link", { name: /Key changed/i }));
      const aloudBtn = await screen.findByRole(
        "button",
        {
          name: "We compared the numbers aloud",
        },
        { timeout: 10_000 },
      );
      await user.click(aloudBtn);

      await waitFor(async () => {
        expect(verifyConversation).toHaveBeenCalledWith(CONV_BOB);
        expect((await sessionRef!.verificationStore.get(BOB_ID))?.state).toBe("VERIFIED");
      });

      // Return to chat: banner is gone, dot and header badge are green.
      await user.click(screen.getByRole("link", { name: /Back to chat/i }));
      expect(await screen.findByRole("link", { name: /Verified/i })).toHaveClass(
        "verify-status-green",
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      const verifiedDot = document.querySelector(".conv-list .verify-status-dot")!;
      expect(verifiedDot).toHaveClass("verify-status-green");
      expect(verifiedDot).toHaveTextContent("Verified");
    } finally {
      if (origHasInstance) {
        Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInstance);
      }
    }
  });
});
