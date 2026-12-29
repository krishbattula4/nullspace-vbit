// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as AuthContextModule from "../lib/AuthContext";
import type { AuthContextValue } from "../lib/AuthContext";
import type { ChatPeer, ConversationItem } from "../messaging/transport";
import * as useMessagingModule from "../messaging/useMessaging";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { InvitePage } from "./InvitePage";

const ALICE = {
  user_id: "11111111-1111-4111-8111-111111111111",
  username: "alice",
  display_name: "Alice",
  created_at: "2026-12-01T00:00:00.000000Z",
};

const BOB: ChatPeer = {
  user_id: "22222222-2222-4222-8222-222222222222",
  username: "bob",
  display_name: "Bob Builder",
  created_at: "2026-12-01T00:00:00.000000Z",
};

const BOB_PREFIX: ChatPeer = {
  user_id: "33333333-3333-4333-8333-333333333333",
  username: "bobby",
  display_name: "Bobby Tables",
  created_at: "2026-12-01T00:00:00.000000Z",
};

function makeAuthValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
    user: ALICE,
    isLoading: false,
    isAuthenticated: true,
    isOffline: false,
    authEndReason: "none",
    storageKind: "session",
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    retryConnection: vi.fn(),
    ...overrides,
  };
}

function makeMessagingValue(
  overrides: Partial<MessagingContextValue> = {},
): MessagingContextValue {
  return {
    status: "ready",
    session: null,
    keysStatus: "ok",
    connectionStatus: "authenticated",
    conversations: [],
    conversationsLoading: false,
    conversationsError: null,
    activeConversationId: null,
    timelines: {},
    drafts: {},
    peerTrustStates: {},
    peerKeyChangeTokens: {},
    setActiveConversation: vi.fn(),
    refreshConversations: vi.fn().mockResolvedValue(undefined),
    startConversation: vi.fn(),
    loadOlderMessages: vi.fn().mockResolvedValue(undefined),
    retryLoadMessages: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "msg-1" }),
    retryMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "msg-1" }),
    markPeerVerified: vi.fn().mockResolvedValue(undefined),
    continueWithNewKey: vi.fn().mockResolvedValue({ ok: true, clientMsgId: "msg-1" }),
    setDraft: vi.fn(),
    markConversationRead: vi.fn(),
    ...overrides,
  };
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderInvite(
  path: string,
  searchUsers: (query: string, options?: { signal?: AbortSignal }) => Promise<ChatPeer[]>,
) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/invite/:username" element={<InvitePage searchUsers={searchUsers} />} />
        <Route path="/chat" element={<h1>Chat home</h1>} />
        <Route path="/chat/:conversationId" element={<h1>Conversation view</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("InvitePage", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("rejects prefix-only non-exact matches and shows unknown user message", async () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(makeMessagingValue());
    const searchUsers = vi.fn().mockResolvedValue([BOB_PREFIX]);

    renderInvite("/invite/bob", searchUsers);

    expect(await screen.findByRole("heading", { name: "User not found" })).toBeInTheDocument();
    expect(screen.getByText(/couldn't find/i)).toHaveTextContent("@bob");
    expect(screen.queryByRole("heading", { name: /Start a chat/i })).not.toBeInTheDocument();
  });

  it("shows friendly message when no user matches", async () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(makeMessagingValue());
    const searchUsers = vi.fn().mockResolvedValue([]);

    renderInvite("/invite/ghost_user", searchUsers);

    expect(await screen.findByRole("heading", { name: "User not found" })).toBeInTheDocument();
    expect(screen.getByText(/couldn't find/i)).toHaveTextContent("@ghost_user");
  });

  it("shows invalid invite message without calling searchUsers for invalid username format", async () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(makeMessagingValue());
    const searchUsers = vi.fn();

    renderInvite("/invite/ab", searchUsers);

    expect(await screen.findByRole("heading", { name: "Invalid invite link" })).toBeInTheDocument();
    expect(searchUsers).not.toHaveBeenCalled();

    cleanup();
    renderInvite("/invite/bad-name", searchUsers);
    expect(await screen.findByRole("heading", { name: "Invalid invite link" })).toBeInTheDocument();
    expect(searchUsers).not.toHaveBeenCalled();
  });

  it("detects own link case-insensitively without calling searchUsers", async () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(makeMessagingValue());
    const searchUsers = vi.fn();

    renderInvite("/invite/ALICE", searchUsers);

    expect(
      await screen.findByRole("heading", { name: "This is your own link" }),
    ).toBeInTheDocument();
    expect(searchUsers).not.toHaveBeenCalled();
  });

  it("asks confirmation before creating a chat for an exact case-insensitive match", async () => {
    const startConversation = vi.fn().mockResolvedValue({
      id: "conv-new-1",
      peer: BOB,
      createdAt: "2026-12-01T00:00:00.000000Z",
      lastMessageAt: null,
      unreadCount: 0,
    });
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({ startConversation }),
    );
    const searchUsers = vi.fn().mockResolvedValue([BOB_PREFIX, BOB]);
    const user = userEvent.setup();

    renderInvite("/invite/BoB", searchUsers);

    expect(
      await screen.findByRole("heading", { name: "Start a chat with @bob?" }),
    ).toBeInTheDocument();
    expect(startConversation).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Start chat" }));
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("/chat/conv-new-1");
    });
    expect(startConversation).toHaveBeenCalledTimes(1);
    expect(startConversation).toHaveBeenCalledWith(BOB.user_id);
  });

  it("opens an existing conversation directly without creating a duplicate", async () => {
    const existing: ConversationItem = {
      id: "conv-existing-bob",
      peer: BOB,
      createdAt: "2026-12-01T00:00:00.000000Z",
      lastMessageAt: "2026-12-02T00:00:00.000000Z",
      unreadCount: 0,
    };
    const startConversation = vi.fn();
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({ conversations: [existing], startConversation }),
    );
    const searchUsers = vi.fn().mockResolvedValue([BOB]);
    const user = userEvent.setup();

    renderInvite("/invite/bob", searchUsers);

    expect(
      await screen.findByRole("heading", { name: "Start a chat with @bob?" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open chat" }));

    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("/chat/conv-existing-bob");
    });
    expect(startConversation).not.toHaveBeenCalled();
  });

  it("shows Retry on network error and recovers when clicked", async () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(makeMessagingValue());
    const searchUsers = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce([BOB]);
    const user = userEvent.setup();

    renderInvite("/invite/bob", searchUsers);

    expect(await screen.findByRole("alert")).toHaveTextContent(/Couldn't load invite/i);
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(
      await screen.findByRole("heading", { name: "Start a chat with @bob?" }),
    ).toBeInTheDocument();
    expect(searchUsers).toHaveBeenCalledTimes(2);
  });
});
