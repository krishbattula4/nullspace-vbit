// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { setWebCrypto } from "@privacyresearch/libsignal-protocol-typescript";
import { createJsdomWebCrypto } from "../test/jsdomWebCrypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_STORAGE_KEY } from "../lib/theme";
import { ThemeProvider } from "../lib/ThemeContext";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { toBase64, type PublicPreKeyBundle } from "../crypto/bundle";
import * as keyPublisherModule from "../crypto/keyPublisher";
import { ensureIdentity, generateOneTimePreKeys, generateSignedPreKey } from "../crypto/keys";
import { encodeMessagePayload } from "../crypto/messagePayload";
import { wipePrekeyState } from "../crypto/prekeyMaintenance";
import { SessionManager } from "../crypto/session";
import { VerificationStore } from "../crypto/verification";
import { API_URL } from "../lib/api";
import * as authModule from "../lib/auth";
import * as AuthContextModule from "../lib/AuthContext";
import type { ClientFrame, ClientMessageFrame, ServerFrame } from "../lib/protocol";
import type { WsClient, WsConnectionStatus, WsEventHandler, WsEventName } from "../lib/wsClient";
import { MessagingProvider } from "../messaging/MessagingProvider";
import type { ChatPeer, ConversationItem, MessagingApi } from "../messaging/transport";
import * as useMessagingModule from "../messaging/useMessaging";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { MessageStore } from "../store/messageStore";
import { FakeKeyServer } from "../test/fakeKeyServer";
import { ChatPage } from "./ChatPage";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CAROL_ID = "33333333-3333-4333-8333-333333333333";
const CONV_BOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV_CAROL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const BOB: ChatPeer = {
  user_id: BOB_ID,
  username: "bob_dev",
  display_name: "Bob Builder",
  created_at: "2026-12-01T00:00:00.000000Z",
};

const CAROL: ChatPeer = {
  user_id: CAROL_ID,
  username: "carol_sec",
  display_name: "Carol Danvers",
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
        unreadCount: 1,
      },
      {
        id: CONV_CAROL,
        peer: CAROL,
        createdAt: "2026-12-01T10:00:00.000000Z",
        lastMessageAt: "2026-12-15T10:00:00.000000Z",
        unreadCount: 0,
      },
    ],
    conversationsLoading: false,
    conversationsError: null,
    activeConversationId: null,
    timelines: {},
    drafts: {},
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

function renderChatRoute(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="/chat" element={<ChatPage />} />
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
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

describe("ChatPage", () => {
  const createdUsers = new Set<string>();

  beforeEach(() => {
    localStorage.clear();
    const compatCrypto = createJsdomWebCrypto();
    vi.stubGlobal("crypto", compatCrypto);
    setWebCrypto(compatCrypto);
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const userId of createdUsers) {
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
    createdUsers.clear();
    localStorage.clear();
  });

  it("renders welcome state on /chat, desktop two-pane shell, and no misleading encryption labels", () => {
    const setActiveConversation = vi.fn();
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({ setActiveConversation }),
    );

    renderChatRoute("/chat");

    const shell = screen.getByLabelText("Chat workspace");
    expect(shell).toHaveClass("chat-shell");
    expect(shell).not.toHaveClass("chat-has-active");

    expect(screen.getByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Select a conversation" })).toBeInTheDocument();
    expect(screen.getByText("Bob Builder")).toBeInTheDocument();
    expect(screen.getByText("Carol Danvers")).toBeInTheDocument();
    expect(setActiveConversation).toHaveBeenCalledWith(null);

    // No misleading encryption labels in plaintext P2.6 UI
    expect(screen.queryByText(/end-to-end encrypted/i)).not.toBeInTheDocument();
  });

  it("synchronizes URL conversationId with setActiveConversation, supports switching, and Back navigation", async () => {
    const user = userEvent.setup();
    const setActiveConversation = vi.fn();
    const spy = vi.spyOn(useMessagingModule, "useMessaging");
    const convs: ConversationItem[] = makeMessagingValue().conversations;

    spy.mockReturnValue(
      makeMessagingValue({
        conversations: convs,
        setActiveConversation,
        drafts: {
          [CONV_BOB]: "Bob draft",
          [CONV_CAROL]: "Carol draft",
        },
        timelines: {
          [CONV_BOB]: {
            messages: [
              {
                localKey: "m-bob",
                id: "m-bob",
                clientMsgId: null,
                conversationId: CONV_BOB,
                senderId: BOB_ID,
                isOwn: false,
                text: "Hello from Bob",
                decodeFailed: false,
                createdAt: "2026-12-16T10:00:00.000000Z",
                status: "SENT",
              },
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
          [CONV_CAROL]: {
            messages: [
              {
                localKey: "m-carol",
                id: "m-carol",
                clientMsgId: null,
                conversationId: CONV_CAROL,
                senderId: CAROL_ID,
                isOwn: false,
                text: "Hello from Carol",
                decodeFailed: false,
                createdAt: "2026-12-15T10:00:00.000000Z",
                status: "SENT",
              },
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    const { unmount } = renderChatRoute("/chat");

    // Select Bob from the conversation list
    await user.click(screen.getByRole("button", { name: /Bob Builder/i }));
    expect(screen.getByTestId("pathname")).toHaveTextContent(`/chat/${CONV_BOB}`);
    expect(setActiveConversation).toHaveBeenCalledWith(CONV_BOB);
    expect(screen.getByLabelText("Chat workspace")).toHaveClass("chat-has-active");
    expect(screen.getByRole("heading", { level: 2, name: "Bob Builder" })).toBeInTheDocument();
    expect(screen.getByText("Hello from Bob")).toBeInTheDocument();
    expect(screen.getByLabelText("Message Bob Builder")).toHaveValue("Bob draft");

    // Switch to Carol
    await user.click(screen.getByRole("button", { name: /Carol Danvers/i }));
    expect(screen.getByTestId("pathname")).toHaveTextContent(`/chat/${CONV_CAROL}`);
    expect(setActiveConversation).toHaveBeenCalledWith(CONV_CAROL);
    expect(screen.getByRole("heading", { level: 2, name: "Carol Danvers" })).toBeInTheDocument();
    expect(screen.getByText("Hello from Carol")).toBeInTheDocument();
    expect(screen.getByLabelText("Message Carol Danvers")).toHaveValue("Carol draft");

    // Mobile Back link returns to /chat and clears active conversation
    await user.click(screen.getByRole("link", { name: "Back to conversations" }));
    expect(screen.getByTestId("pathname")).toHaveTextContent("/chat");
    expect(screen.getByLabelText("Chat workspace")).not.toHaveClass("chat-has-active");
    expect(setActiveConversation).toHaveBeenLastCalledWith(null);

    unmount();
    expect(setActiveConversation).toHaveBeenLastCalledWith(null);
  });

  it("handles loading, error, and invalid/nonexistent conversation IDs cleanly", async () => {
    const user = userEvent.setup();
    const refreshConversations = vi.fn().mockResolvedValue(undefined);
    const spy = vi.spyOn(useMessagingModule, "useMessaging");

    // 1. Loading missing conversation
    spy.mockReturnValue(
      makeMessagingValue({
        conversations: [],
        conversationsLoading: true,
        refreshConversations,
      }),
    );
    const { rerender } = render(
      <MemoryRouter initialEntries={["/chat/missing-id"]}>
        <LocationProbe />
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByLabelText("Loading conversation")).toHaveAttribute("aria-busy", "true");

    // 2. Error loading conversations
    spy.mockReturnValue(
      makeMessagingValue({
        conversations: [],
        conversationsLoading: false,
        conversationsError: "Network failure",
        refreshConversations,
      }),
    );
    rerender(
      <MemoryRouter initialEntries={["/chat/missing-id"]}>
        <LocationProbe />
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const mainAlert = screen
      .getByRole("heading", { level: 2, name: "Unable to load conversation" })
      .closest('[role="alert"]');
    expect(mainAlert).not.toBeNull();
    expect(within(mainAlert as HTMLElement).getByText("Network failure")).toBeInTheDocument();
    await user.click(
      within(mainAlert as HTMLElement).getByRole("button", { name: "Try again" }),
    );
    expect(refreshConversations).toHaveBeenCalledTimes(1);

    // 3. Invalid or nonexistent conversation ID after list loaded
    spy.mockReturnValue(
      makeMessagingValue({
        conversations: makeMessagingValue().conversations,
        conversationsLoading: false,
        conversationsError: null,
        refreshConversations,
      }),
    );
    rerender(
      <MemoryRouter initialEntries={["/chat/nonexistent-conv"]}>
        <LocationProbe />
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const notFoundHeading = screen.getByRole("heading", {
      level: 2,
      name: "Conversation not found",
    });
    expect(notFoundHeading).toBeInTheDocument();
    const notFoundCard = notFoundHeading.parentElement as HTMLElement;
    await user.click(within(notFoundCard).getByRole("link", { name: "Back to conversations" }));
    expect(screen.getByTestId("pathname")).toHaveTextContent("/chat");
  });

  it("integrates with live MessagingProvider for loading history, sending, ACK reconciliation, and incoming messages", async () => {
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
      const compatCrypto = createJsdomWebCrypto();
      vi.stubGlobal("crypto", compatCrypto);
      setWebCrypto(compatCrypto);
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
      const bobSignal = await seedTestUserKeys(BOB_ID, keyServer);
      const bobSessions = new SessionManager(BOB_ID, bobSignal, keyServer);
      const historyCipher = await bobSessions.encrypt(
        userId,
        encodeMessagePayload({ type: "TEXT", text: "Earlier history" }),
      );

      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), API_URL);
        if (url.pathname.startsWith("/keys/")) {
          return keyServer.authFetch(url.pathname, init, userId);
        }
        return new Response("{}", { status: 500 });
      });

      class FakeWsClient implements WsClient {
        status: WsConnectionStatus = "disconnected";
        connected = false;
        sentFrames: ClientFrame[] = [];
        listeners = new Map<WsEventName, Set<WsEventHandler<WsEventName>>>();
        connect() {
          this.connected = true;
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

      let wsClient!: FakeWsClient;
      const api: MessagingApi = {
        listConversations: vi.fn().mockResolvedValue([
          {
            id: CONV_BOB,
            peer: BOB,
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-16T09:00:00.000000Z",
            unreadCount: 0,
          },
        ]),
        createConversation: vi.fn(),
        fetchMessages: vi.fn().mockResolvedValue([
          {
            id: "44444444-4444-4444-8444-444444444444",
            conversationId: CONV_BOB,
            senderId: BOB_ID,
            clientMsgId: null,
            status: "SENT",
            currentVersion: 1,
            createdAt: "2026-12-16T09:00:00.000000Z",
            deliveredAt: null,
            readAt: null,
            versions: [
              {
                id: "55555555-5555-4555-8555-555555555555",
                messageId: "44444444-4444-4444-8444-444444444444",
                versionNo: 1,
                ctype: historyCipher.type,
                ciphertext: historyCipher.body,
                action: "CREATE",
                actorId: BOB_ID,
                createdAt: "2026-12-16T09:00:00.000000Z",
                erasedAt: null,
              },
            ],
          },
        ]),
      };

      render(
        <MessagingProvider
          wsClientFactory={() => {
            wsClient = new FakeWsClient();
            return wsClient;
          }}
          transportApi={api}
        >
          <MemoryRouter initialEntries={[`/chat/${CONV_BOB}`]}>
            <Routes>
              <Route path="/chat" element={<ChatPage />} />
              <Route path="/chat/:conversationId" element={<ChatPage />} />
            </Routes>
          </MemoryRouter>
        </MessagingProvider>,
      );

      await waitFor(
        () => {
          expect(wsClient?.connected).toBe(true);
        },
        { timeout: 10_000 },
      );

      await act(async () => {
        wsClient.setStatus("authenticated");
      });

      const logRegion = screen.getByRole("log");
      const convListRegion = screen.getByRole("region", { name: "Conversation list" });
      expect(await within(logRegion).findByText("Earlier history")).toBeInTheDocument();
      await waitFor(() => {
        expect(within(convListRegion).getByText("Earlier history")).toBeInTheDocument();
        // Header keeps @username even when the list row shows a message preview.
        expect(document.querySelector(".chat-header-username")).toHaveTextContent("@bob_dev");
      });
      expect(document.querySelector(".chat-status-pill")).not.toBeInTheDocument();

      const textarea = screen.getByLabelText("Message Bob Builder");
      await user.type(textarea, "Hello live chat!{Enter}");

      await waitFor(
        () => {
          expect(wsClient.sentFrames.filter((f) => f.type === "MESSAGE")).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      const sentFrame = wsClient.sentFrames.find(
        (f): f is ClientMessageFrame => f.type === "MESSAGE",
      )!;
      expect(sentFrame.body).not.toContain("Hello live chat!");
      expect(within(logRegion).getByText("Hello live chat!")).toBeInTheDocument();
      await waitFor(() => {
        expect(within(convListRegion).getByText("You: Hello live chat!")).toBeInTheDocument();
      });
      expect(within(logRegion).getByRole("img", { name: "Sending" })).toBeInTheDocument();

      // Server ACK transitions bubble to single tick (Sent)
      await act(async () => {
        wsClient.emitFrame({
          v: 1,
          type: "ACK",
          client_msg_id: sentFrame.client_msg_id,
          message_id: "66666666-6666-4666-8666-666666666666",
          status: "SENT",
          created_at: "2026-12-16T10:05:00Z",
        });
      });

      await waitFor(() => {
        expect(within(logRegion).getByRole("img", { name: "Sent" })).toHaveAttribute(
          "data-tick-count",
          "1",
        );
      });

      // Server DELIVERED transitions bubble to two ticks with timestamp tooltip
      await act(async () => {
        wsClient.emitFrame({
          v: 1,
          type: "DELIVERED",
          message_id: "66666666-6666-4666-8666-666666666666",
          delivered_at: "2026-12-16T10:05:04Z",
        });
      });

      await waitFor(() => {
        const tick = within(logRegion).getByRole("img", { name: /^Delivered at / });
        expect(tick).toHaveAttribute("data-tick-count", "2");
        expect(tick.getAttribute("title")).toMatch(/^Delivered at /);
      });

      // History load for Bob's undelivered message also queued a DELIVERED receipt
      expect(
        wsClient.sentFrames.some(
          (f) => f.type === "DELIVERED" && f.message_id === "44444444-4444-4444-8444-444444444444",
        ),
      ).toBe(true);

      // Incoming encrypted reply from Bob decrypts and renders in timeline and list preview
      const bobReply = await bobSessions.encrypt(
        userId,
        encodeMessagePayload({ type: "TEXT", text: "Got it!" }),
      );
      await act(async () => {
        wsClient.emitFrame({
          v: 1,
          type: "MESSAGE",
          message_id: "77777777-7777-4777-8777-777777777777",
          conversation_id: CONV_BOB,
          sender_id: BOB_ID,
          version_no: 1,
          ctype: bobReply.type,
          body: bobReply.body,
          created_at: "2026-12-16T10:06:00Z",
        });
      });
      expect(await within(logRegion).findByText("Got it!")).toBeInTheDocument();
      await waitFor(() => {
        expect(within(convListRegion).getByText("Got it!")).toBeInTheDocument();
      });
      bobSignal.close();
    } finally {
      if (origHasInstance) {
        Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInstance);
      }
    }
  });

  it("displays missing_local_keys and KEY_CHANGED security alert banners in ChatPage", () => {
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({
        keysStatus: "missing_local_keys",
        peerTrustStates: {
          [BOB_ID]: "KEY_CHANGED",
        },
      }),
    );

    renderChatRoute(`/chat/${CONV_BOB}`);

    const alerts = screen.getAllByRole("alert");
    const combined = alerts.map((el) => el.textContent ?? "").join("\n");
    expect(combined).toMatch(/already has encryption keys on another browser/i);
    expect(combined).toMatch(/Bob Builder.*their encryption key changed/i);
    expect(screen.getByRole("link", { name: /Key changed/i })).toHaveAttribute(
      "href",
      `/chat/${CONV_BOB}/verify`,
    );
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("enforces scoped 1200px chat container width and 640px responsive mobile layout in CSS", () => {
    const stylesCss = readFileSync(resolve(__dirname, "../styles.css"), "utf8");
    const chatCss = readFileSync(resolve(__dirname, "./chat.css"), "utf8");

    expect(stylesCss).toMatch(/\.content:has\(\.chat-shell\)\s*\{[^}]*max-width:\s*1200px/);
    expect(stylesCss).toMatch(/\.content\s*\{[^}]*max-width:\s*960px/);

    expect(chatCss).toMatch(/grid-template-columns:\s*320px\s+minmax\(0,\s*1fr\)/);
    expect(chatCss).toMatch(/@media\s*\(max-width:\s*640px\)/);
    expect(chatCss).toMatch(/\.chat-shell:not\(\.chat-has-active\)\s+\.chat-main-pane/);
    expect(chatCss).toMatch(/\.chat-shell\.chat-has-active\s+\.chat-sidebar-pane/);
    expect(chatCss).toMatch(/prefers-reduced-motion:\s*reduce/);
  });

  it("renders ChatPage conversation list, timeline, and composer cleanly in dark and light themes", async () => {
    const user = userEvent.setup();
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const chatCss = readFileSync(resolve(__dirname, "./chat.css"), "utf8");

    expect(chatCss).toContain("var(--surface)");
    expect(chatCss).toContain("var(--accent)");
    expect(chatCss).toContain("var(--notice-bg)");
    expect(chatCss).toContain("var(--error-bg)");

    const mockState = makeMessagingValue({
      drafts: {
        [CONV_BOB]: "Saved dark draft",
      },
      timelines: {
        [CONV_BOB]: {
          messages: [
            {
              localKey: "m-bob",
              id: "m-bob",
              clientMsgId: null,
              conversationId: CONV_BOB,
              senderId: BOB_ID,
              isOwn: false,
              text: "Hi from Bob",
              decodeFailed: false,
              createdAt: "2026-12-16T10:00:00.000000Z",
              status: "SENT",
            },
            {
              localKey: "m-alice",
              id: "m-alice",
              clientMsgId: "cm-alice",
              conversationId: CONV_BOB,
              senderId: ALICE_ID,
              isOwn: true,
              text: "Hi back from Alice",
              decodeFailed: false,
              createdAt: "2026-12-16T10:01:00.000000Z",
              status: "SENT",
            },
          ],
          isLoadingInitial: false,
          isLoadingOlder: false,
          hasMoreOlder: false,
          error: null,
        },
      },
    });
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(mockState);

    const { rerender } = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={[`/chat/${CONV_BOB}`]}>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/chat/:conversationId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>,
    );

    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(screen.getByLabelText("Search conversations or users")).toBeInTheDocument();
    expect(screen.getByText("Hi from Bob")).toBeInTheDocument();
    expect(screen.getByText("Hi back from Alice")).toBeInTheDocument();

    const composer = screen.getByLabelText("Message Bob Builder");
    expect(composer).toHaveValue("Saved dark draft");
    await user.type(composer, "!");
    expect(mockState.setDraft).toHaveBeenCalledWith(CONV_BOB, "Saved dark draft!");

    localStorage.setItem(THEME_STORAGE_KEY, "light");
    rerender(
      <ThemeProvider>
        <MemoryRouter initialEntries={[`/chat/${CONV_BOB}`]}>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/chat/:conversationId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>,
    );
    expect(screen.getByText("Hi back from Alice")).toBeInTheDocument();

    document.documentElement.removeAttribute("data-theme");
    localStorage.removeItem(THEME_STORAGE_KEY);
  });

  it("hides connection pill when authenticated and shows friendly pills otherwise", () => {
    const spy = vi.spyOn(useMessagingModule, "useMessaging");
    const statuses: Array<{
      status: MessagingContextValue["connectionStatus"];
      expected: string | null;
      cls?: string;
    }> = [
      { status: "authenticated", expected: null },
      { status: "connecting", expected: "Reconnecting\u2026", cls: "chat-status-warn" },
      { status: "authenticating", expected: "Reconnecting\u2026", cls: "chat-status-warn" },
      { status: "reconnecting", expected: "Reconnecting\u2026", cls: "chat-status-warn" },
      { status: "disconnected", expected: "Reconnecting\u2026", cls: "chat-status-warn" },
      { status: "auth_failed", expected: "Please log in again", cls: "chat-status-error" },
    ];

    let rerenderFn: ((ui: React.ReactElement) => void) | null = null;
    for (const entry of statuses) {
      spy.mockReturnValue(
        makeMessagingValue({
          connectionStatus: entry.status,
        }),
      );
      const tree = (
        <MemoryRouter initialEntries={[`/chat/${CONV_BOB}`]}>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/chat/:conversationId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );
      if (!rerenderFn) {
        rerenderFn = render(tree).rerender;
      } else {
        rerenderFn(tree);
      }

      const pill = document.querySelector(".chat-status-pill");
      if (entry.expected === null) {
        expect(pill).not.toBeInTheDocument();
      } else {
        expect(pill).toBeInTheDocument();
        expect(pill).toHaveAttribute("role", "status");
        expect(pill).toHaveTextContent(entry.expected);
        expect(pill).toHaveClass(entry.cls!);
      }
    }
  });

  it("P3.18: preserves Back link name, all three badge states with full text and links, single status element, and @username in DOM", () => {
    const spy = vi.spyOn(useMessagingModule, "useMessaging");
    const badgeStates: Array<{
      state: "VERIFIED" | "UNVERIFIED" | "KEY_CHANGED";
      label: string;
    }> = [
      { state: "VERIFIED", label: "Verified" },
      { state: "UNVERIFIED", label: "Unverified" },
      { state: "KEY_CHANGED", label: "Key changed" },
    ];

    for (const bs of badgeStates) {
      spy.mockReturnValue(
        makeMessagingValue({
          connectionStatus: "reconnecting",
          peerTrustStates: { [BOB.user_id]: bs.state },
        }),
      );
      const { unmount } = render(
        <MemoryRouter initialEntries={[`/chat/${CONV_BOB}`]}>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/chat/:conversationId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>,
      );

      const header = document.querySelector(".chat-pane-header") as HTMLElement;
      expect(header).toHaveClass("chat-pane-header-active");
      expect(header).toHaveClass("chat-pane-header-has-status");

      const backLink = within(header).getByRole("link", { name: "Back to conversations" });
      expect(backLink).toHaveAttribute("href", "/chat");

      const badgeLink = within(header).getByRole("link", {
        name: new RegExp(bs.label, "i"),
      });
      expect(badgeLink).toHaveTextContent(bs.label);
      expect(badgeLink).toHaveAttribute("href", `/chat/${encodeURIComponent(CONV_BOB)}/verify`);

      // Exactly ONE role="status" element inside the header
      expect(within(header).getAllByRole("status")).toHaveLength(1);
      // @username remains present in the page
      expect(within(header).getByText(`@${BOB.username}`)).toBeInTheDocument();

      unmount();
    }

    // Not-found header also keeps Back accessible name/link and single status element
    spy.mockReturnValue(makeMessagingValue({ connectionStatus: "auth_failed" }));
    render(
      <MemoryRouter initialEntries={["/chat/missing-id"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const nfHeader = document.querySelector(".chat-pane-header") as HTMLElement;
    expect(nfHeader).not.toHaveClass("chat-pane-header-active");
    expect(nfHeader).toHaveClass("chat-pane-header-has-status");
    expect(within(nfHeader).getByRole("link", { name: "Back to conversations" })).toHaveAttribute(
      "href",
      "/chat",
    );
    expect(within(nfHeader).getAllByRole("status")).toHaveLength(1);
  });
});
