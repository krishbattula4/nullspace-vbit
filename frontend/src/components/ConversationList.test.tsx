// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApiError } from "../lib/chatApi";
import {
  UNDISPLAYABLE_MESSAGE_TEXT,
  type ChatPeer,
  type ConversationItem,
} from "../messaging/transport";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { ConversationList, USER_SEARCH_DEBOUNCE_MS } from "./ConversationList";

const mockUseMessaging = vi.fn<() => MessagingContextValue>();

vi.mock("../messaging/useMessaging", () => ({
  useMessaging: () => mockUseMessaging(),
}));

const BOB: ChatPeer = {
  user_id: "22222222-2222-4222-8222-222222222222",
  username: "bob_dev",
  display_name: "Bob Builder",
  created_at: "2026-12-01T00:00:00.000000Z",
};

const CAROL: ChatPeer = {
  user_id: "33333333-3333-4333-8333-333333333333",
  username: "carol_sec",
  display_name: "Carol Danvers",
  created_at: "2026-12-01T00:00:00.000000Z",
};

const DAVE: ChatPeer = {
  user_id: "44444444-4444-4444-8444-444444444444",
  username: "dave_new",
  display_name: "Dave New",
  created_at: "2026-12-02T00:00:00.000000Z",
};

const CONV_BOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV_CAROL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONV_DAVE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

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
    setActiveConversation: vi.fn(),
    refreshConversations: vi.fn().mockResolvedValue(undefined),
    startConversation: vi.fn(),
    loadOlderMessages: vi.fn().mockResolvedValue(undefined),
    retryLoadMessages: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn(),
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

function renderList(props: Parameters<typeof ConversationList>[0] = {}) {
  return render(
    <MemoryRouter initialEntries={["/chat"]}>
      <LocationProbe />
      <ConversationList {...props} />
    </MemoryRouter>,
  );
}

describe("ConversationList", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("renders conversations sorted newest first with avatar, display name, @username, time, unread badge, and active highlight", async () => {
    const user = userEvent.setup();
    const older: ConversationItem = {
      id: CONV_BOB,
      peer: BOB,
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-10T08:00:00.000000Z",
      unreadCount: 0,
    };
    const newer: ConversationItem = {
      id: CONV_CAROL,
      peer: CAROL,
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-11T09:00:00.000000Z",
      unreadCount: 4,
    };
    const onSelect = vi.fn();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [older, newer],
        activeConversationId: CONV_CAROL,
      }),
    );

    renderList({ onSelectConversation: onSelect });

    expect(screen.getByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();

    const list = screen.getByRole("region", { name: "Conversation list" });
    const buttons = within(list).getAllByRole("button");
    expect(buttons).toHaveLength(2);

    // Carol (newer) must come first and be highlighted as active
    expect(buttons[0]).toHaveTextContent("Carol Danvers");
    expect(buttons[0]).toHaveTextContent("@carol_sec");
    expect(buttons[0]).toHaveClass("conv-item-active");
    expect(buttons[0]).toHaveAttribute("aria-current", "page");
    expect(within(buttons[0]).getByLabelText("4 unread messages")).toHaveTextContent("4");
    expect(within(buttons[0]).getByText("Unverified")).toBeInTheDocument();

    expect(buttons[1]).toHaveTextContent("Bob Builder");
    expect(buttons[1]).toHaveTextContent("@bob_dev");
    expect(within(buttons[1]).getByText("Unverified")).toBeInTheDocument();
    expect(buttons[1]).not.toHaveClass("conv-item-active");

    await user.click(buttons[1]);
    expect(onSelect).toHaveBeenCalledWith(CONV_BOB);
    expect(screen.getByTestId("pathname")).toHaveTextContent(`/chat/${CONV_BOB}`);
  });

  it("renders loading skeletons, empty state, and error recovery", async () => {
    const user = userEvent.setup();
    const refresh = vi.fn().mockResolvedValue(undefined);

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({ conversationsLoading: true, refreshConversations: refresh }),
    );
    const { rerender } = renderList();
    expect(screen.getByLabelText("Loading conversations")).toHaveAttribute("aria-busy", "true");

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversationsError: "Failed to load conversations",
        refreshConversations: refresh,
      }),
    );
    rerender(
      <MemoryRouter initialEntries={["/chat"]}>
        <LocationProbe />
        <ConversationList />
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load conversations");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(1);

    mockUseMessaging.mockReturnValue(makeMessagingValue({ conversations: [] }));
    rerender(
      <MemoryRouter initialEntries={["/chat"]}>
        <LocationProbe />
        <ConversationList />
      </MemoryRouter>,
    );
    expect(
      screen.getByText("Ask your friend for their username, or share yours."),
    ).toBeInTheDocument();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          {
            id: "conv-1",
            peer: BOB,
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-01T00:00:00.000000Z",
            unreadCount: 0,
          },
        ],
      }),
    );
    rerender(
      <MemoryRouter initialEntries={["/chat"]}>
        <LocationProbe />
        <ConversationList />
      </MemoryRouter>,
    );
    expect(
      screen.queryByText("Ask your friend for their username, or share yours."),
    ).not.toBeInTheDocument();
  });

  it("filters existing conversations immediately and enforces 2..32 char debounced (250ms) user search", async () => {
    vi.useFakeTimers();
    const searchUsers = vi.fn().mockResolvedValue([BOB, DAVE]);

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          {
            id: CONV_BOB,
            peer: BOB,
            createdAt: "2026-12-01T10:00:00.000000Z",
            lastMessageAt: "2026-12-10T08:00:00.000000Z",
            unreadCount: 0,
          },
          {
            id: CONV_CAROL,
            peer: CAROL,
            createdAt: "2026-12-01T10:00:00.000000Z",
            lastMessageAt: "2026-12-10T07:00:00.000000Z",
            unreadCount: 0,
          },
        ],
      }),
    );

    renderList({ searchUsers });
    const input = screen.getByLabelText("Search conversations or users");

    // 1 character: filters existing conversations immediately, shows hint, does NOT call searchUsers
    fireEvent.change(input, { target: { value: "b" } });
    expect(screen.getByText("Bob Builder")).toBeInTheDocument();
    expect(screen.queryByText("Carol Danvers")).not.toBeInTheDocument();
    expect(
      screen.getByText("Type at least 2 characters to search for new users."),
    ).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS + 50);
    });
    expect(searchUsers).not.toHaveBeenCalled();

    // > 32 characters: shows length hint, does NOT call searchUsers
    fireEvent.change(input, { target: { value: "a".repeat(33) } });
    expect(screen.getByText("Search query must be 32 characters or fewer.")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS + 50);
    });
    expect(searchUsers).not.toHaveBeenCalled();

    // 2+ chars: debounced by 250ms
    fireEvent.change(input, { target: { value: "  da  " } });
    await act(async () => {
      vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS - 1);
    });
    expect(searchUsers).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(searchUsers).toHaveBeenCalledTimes(1);
    expect(searchUsers).toHaveBeenCalledWith("da", { signal: expect.any(AbortSignal) });

    // Exclude BOB (already has a conversation), show DAVE under People
    const peopleRegion = screen.getByRole("region", { name: "People" });
    expect(within(peopleRegion).getByText("Dave New")).toBeInTheDocument();
    expect(within(peopleRegion).queryByText("Bob Builder")).not.toBeInTheDocument();
  });

  it("starts a conversation from user search results and navigates to /chat/:conversationId", async () => {
    vi.useFakeTimers();
    const startConversation = vi.fn().mockResolvedValue({
      id: CONV_DAVE,
      peer: DAVE,
      createdAt: "2026-12-12T00:00:00.000000Z",
      lastMessageAt: null,
      unreadCount: 0,
    });
    const searchUsers = vi.fn().mockResolvedValue([DAVE]);
    const onSelect = vi.fn();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({ startConversation }),
    );

    renderList({ searchUsers, onSelectConversation: onSelect });
    const input = screen.getByLabelText("Search conversations or users");
    fireEvent.change(input, { target: { value: "dave" } });

    await act(async () => {
      vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const daveBtn = screen.getByRole("button", { name: /Dave New/i });
    await act(async () => {
      fireEvent.click(daveBtn);
    });

    expect(startConversation).toHaveBeenCalledWith(DAVE.user_id);
    expect(onSelect).toHaveBeenCalledWith(CONV_DAVE);
    expect(screen.getByTestId("pathname")).toHaveTextContent(`/chat/${CONV_DAVE}`);
  });

  it("handles HTTP 429 rate-limit, generic search errors with retry, and no-results state", async () => {
    vi.useFakeTimers();
    const searchUsers = vi
      .fn()
      .mockRejectedValueOnce(new ChatApiError("Too many requests. Please wait 15 seconds and try again.", 429, "rate_limited", 15))
      .mockRejectedValueOnce(new Error("Search service unavailable"))
      .mockResolvedValueOnce([]);

    mockUseMessaging.mockReturnValue(makeMessagingValue());

    renderList({ searchUsers });
    const input = screen.getByLabelText("Search conversations or users");

    // 1. 429 rate limit
    fireEvent.change(input, { target: { value: "zz" } });
    await act(async () => {
      vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/wait 15 seconds/i);

    // 2. Generic error -> Retry button succeeds with empty array -> shows no-results state
    fireEvent.change(input, { target: { value: "zzz" } });
    await act(async () => {
      vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Search service unavailable");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => {
      vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText(/No conversations or users match/i)).toBeInTheDocument();
  });

  it("supports clearing search input via accessible clear button", async () => {
    const user = userEvent.setup();
    mockUseMessaging.mockReturnValue(makeMessagingValue());
    renderList();

    const input = screen.getByLabelText("Search conversations or users");
    await user.type(input, "b");
    expect(input).toHaveValue("b");

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input).toHaveValue("");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
    });
  });

  it("renders StatusDot labels and classes for Unverified, Verified, and Key changed peers", () => {
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          {
            id: CONV_BOB,
            peer: BOB,
            createdAt: "2026-12-01T10:00:00.000000Z",
            lastMessageAt: "2026-12-12T10:00:00.000000Z",
            unreadCount: 0,
          },
          {
            id: CONV_CAROL,
            peer: CAROL,
            createdAt: "2026-12-01T10:00:00.000000Z",
            lastMessageAt: "2026-12-11T10:00:00.000000Z",
            unreadCount: 0,
          },
          {
            id: CONV_DAVE,
            peer: DAVE,
            createdAt: "2026-12-01T10:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:00:00.000000Z",
            unreadCount: 0,
          },
        ],
        peerTrustStates: {
          [BOB.user_id]: "VERIFIED",
          [CAROL.user_id]: "KEY_CHANGED",
        },
      }),
    );

    renderList();

    const verified = screen.getByText("Verified").closest("[data-verification-state]");
    const keyChanged = screen.getByText("Key changed").closest("[data-verification-state]");
    const unverified = screen.getByText("Unverified").closest("[data-verification-state]");

    expect(verified).toHaveClass("verify-status-green");
    expect(keyChanged).toHaveClass("verify-status-red");
    expect(unverified).toHaveClass("verify-status-amber");
  });

  it("P3.16: renders message previews with You:/Not sent: prefixes, unread bold, status labels, plain-text safety, and @username fallback", () => {
    const convPeer: ConversationItem = {
      id: "conv-peer",
      peer: BOB,
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:06:00.000000Z",
      unreadCount: 2,
      lastMessagePreview: {
        kind: "message",
        text: "<img src=x onerror=alert(1)> hello world",
        isOwn: false,
        createdAt: "2026-12-12T10:06:00.000000Z",
      },
    };
    const convOwn: ConversationItem = {
      id: "conv-own",
      peer: CAROL,
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:05:00.000000Z",
      unreadCount: 0,
      lastMessagePreview: {
        kind: "message",
        text: "Sent by me...",
        isOwn: true,
        isFailed: false,
        createdAt: "2026-12-12T10:05:00.000000Z",
      },
    };
    const convFailed: ConversationItem = {
      id: "conv-failed",
      peer: DAVE,
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:04:00.000000Z",
      unreadCount: 0,
      lastMessagePreview: {
        kind: "message",
        text: "Oops failed",
        isOwn: true,
        isFailed: true,
        createdAt: "2026-12-12T10:04:00.000000Z",
      },
    };
    const convDeleted: ConversationItem = {
      id: "conv-deleted",
      peer: { ...BOB, user_id: "u-del", username: "del_user", display_name: "Del User" },
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:03:00.000000Z",
      unreadCount: 0,
      lastMessagePreview: {
        kind: "deleted",
        text: "",
        isOwn: false,
        createdAt: "2026-12-12T10:03:00.000000Z",
      },
    };
    const convRetracted: ConversationItem = {
      id: "conv-retracted",
      peer: { ...BOB, user_id: "u-ret", username: "ret_user", display_name: "Ret User" },
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:02:00.000000Z",
      unreadCount: 0,
      lastMessagePreview: {
        kind: "retracted",
        text: "",
        isOwn: false,
        createdAt: "2026-12-12T10:02:00.000000Z",
      },
    };
    const convDecryptFail: ConversationItem = {
      id: "conv-decrypt-fail",
      peer: { ...BOB, user_id: "u-dec", username: "dec_user", display_name: "Dec User" },
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:01:00.000000Z",
      unreadCount: 0,
      lastMessagePreview: {
        kind: "decrypt_failed",
        text: "",
        isOwn: false,
        createdAt: "2026-12-12T10:01:00.000000Z",
      },
    };
    const convPending: ConversationItem = {
      id: "conv-pending",
      peer: { ...BOB, user_id: "u-pen", username: "pen_user", display_name: "Pen User" },
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:00:30.000000Z",
      unreadCount: 1,
      lastMessagePreview: {
        kind: "pending",
        text: "",
        isOwn: false,
        createdAt: "2026-12-12T10:00:30.000000Z",
      },
    };
    const convEmpty: ConversationItem = {
      id: "conv-empty",
      peer: { ...BOB, user_id: "u-emp", username: "empty_user", display_name: "Empty User" },
      createdAt: "2026-12-01T10:00:00.000000Z",
      lastMessageAt: null,
      unreadCount: 0,
      lastMessagePreview: null,
    };

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          convPeer,
          convOwn,
          convFailed,
          convDeleted,
          convRetracted,
          convDecryptFail,
          convPending,
          convEmpty,
        ],
      }),
    );

    renderList();

    // Plain-text safety: HTML tag rendered as literal text, no <img> element created
    const peerPreview = screen.getByText("<img src=x onerror=alert(1)> hello world");
    expect(peerPreview).toHaveClass("conv-item-preview", "conv-item-preview-unread");
    expect(peerPreview.querySelector("img")).toBeNull();
    expect(screen.queryByText("@bob_dev")).not.toBeInTheDocument();

    const ownPreview = screen.getByText("You: Sent by me...");
    expect(ownPreview).toHaveClass("conv-item-preview");
    expect(ownPreview).not.toHaveClass("conv-item-preview-unread");
    expect(screen.queryByText("@carol_sec")).not.toBeInTheDocument();

    expect(screen.getByText("Not sent: Oops failed")).toHaveClass("conv-item-preview");
    expect(screen.getByText("Message deleted")).toHaveClass(
      "conv-item-preview",
      "conv-item-preview-status",
    );
    expect(screen.getByText("Message retracted")).toHaveClass(
      "conv-item-preview",
      "conv-item-preview-status",
    );
    expect(screen.getByText(UNDISPLAYABLE_MESSAGE_TEXT)).toHaveClass(
      "conv-item-preview",
      "conv-item-preview-status",
    );
    expect(screen.getByText("New message")).toHaveClass(
      "conv-item-preview",
      "conv-item-preview-unread",
    );
    expect(screen.getByText("@empty_user")).toHaveClass("conv-item-username");
  });

  it("P3.16: shows \"New message\" as unread even when the unread count is 0", () => {
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          {
            id: "conv-pending-offline",
            peer: BOB,
            createdAt: "2026-12-01T10:00:00.000000Z",
            lastMessageAt: "2026-12-12T10:00:30.000000Z",
            unreadCount: 0,
            lastMessagePreview: {
              kind: "pending",
              text: "",
              isOwn: false,
              createdAt: "2026-12-12T10:00:30.000000Z",
            },
          },
        ],
      }),
    );
    const { container } = renderList();

    expect(screen.getByText("New message")).toHaveClass("conv-item-preview-unread");
    expect(container.querySelector(".conv-unread-badge")).toBeNull();
  });

  it("P3.16: renders 50 conversations with previews cleanly", () => {
    const fifty: ConversationItem[] = Array.from({ length: 50 }, (_, i) => ({
      id: `conv-${i}`,
      peer: {
        user_id: `user-${i}`,
        username: `user_${i}`,
        display_name: `User ${i}`,
        created_at: "2026-12-01T00:00:00.000000Z",
      },
      createdAt: "2026-12-01T00:00:00.000000Z",
      lastMessageAt: "2026-12-12T10:00:00.000000Z",
      unreadCount: i % 3 === 0 ? 1 : 0,
      lastMessagePreview: {
        kind: "message",
        text: `Latest message in chat ${i}`,
        isOwn: i % 2 === 0,
        createdAt: "2026-12-12T10:00:00.000000Z",
      },
    }));
    mockUseMessaging.mockReturnValue(makeMessagingValue({ conversations: fifty }));
    renderList();

    const list = screen.getByRole("region", { name: "Conversation list" });
    expect(within(list).getAllByRole("button")).toHaveLength(50);
    expect(screen.getByText("You: Latest message in chat 0")).toHaveClass(
      "conv-item-preview-unread",
    );
    expect(screen.getByText("Latest message in chat 1")).toHaveClass("conv-item-preview");
  });

  it("P6.3: renders Photo previews for peer, own sending/sent, and own failed photo messages", () => {
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          {
            id: "c-peer-photo",
            peer: {
              user_id: "u-1",
              username: "ann",
              display_name: "Ann",
              created_at: "2026-12-01T00:00:00.000000Z",
            },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-12T10:00:00.000000Z",
            unreadCount: 1,
            lastMessagePreview: {
              kind: "photo",
              text: "",
              isOwn: false,
              createdAt: "2026-12-12T10:00:00.000000Z",
            },
          },
          {
            id: "c-own-photo",
            peer: {
              user_id: "u-2",
              username: "bob",
              display_name: "Bob",
              created_at: "2026-12-01T00:00:00.000000Z",
            },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-12T10:01:00.000000Z",
            unreadCount: 0,
            lastMessagePreview: {
              kind: "photo",
              text: "",
              isOwn: true,
              isFailed: false,
              createdAt: "2026-12-12T10:01:00.000000Z",
            },
          },
          {
            id: "c-failed-photo",
            peer: {
              user_id: "u-3",
              username: "carol",
              display_name: "Carol",
              created_at: "2026-12-01T00:00:00.000000Z",
            },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-12T10:02:00.000000Z",
            unreadCount: 0,
            lastMessagePreview: {
              kind: "photo",
              text: "",
              isOwn: true,
              isFailed: true,
              createdAt: "2026-12-12T10:02:00.000000Z",
            },
          },
        ],
      }),
    );
    renderList();

    expect(screen.getByText("Photo")).toHaveClass("conv-item-preview-unread");
    expect(screen.getByText("You: Photo")).toBeInTheDocument();
    expect(screen.getByText("Not sent: Photo")).toBeInTheDocument();
  });

  it("P6.8: renders Voice message previews for peer, own sending/sent, and own failed voice messages", () => {
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          {
            id: "c-peer-voice",
            peer: { user_id: "u-v1", username: "v1", display_name: "Vera", created_at: "2026-12-01T00:00:00.000000Z" },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:00:00.000000Z",
            unreadCount: 1,
            lastMessagePreview: { kind: "voice", text: "", isOwn: false, createdAt: "2026-12-10T10:00:00.000000Z" },
          },
          {
            id: "c-own-voice",
            peer: { user_id: "u-v2", username: "v2", display_name: "Victor", created_at: "2026-12-01T00:00:00.000000Z" },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:01:00.000000Z",
            unreadCount: 0,
            lastMessagePreview: { kind: "voice", text: "", isOwn: true, isFailed: false, createdAt: "2026-12-10T10:01:00.000000Z" },
          },
          {
            id: "c-fail-voice",
            peer: { user_id: "u-v3", username: "v3", display_name: "Vance", created_at: "2026-12-01T00:00:00.000000Z" },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:02:00.000000Z",
            unreadCount: 0,
            lastMessagePreview: { kind: "voice", text: "", isOwn: true, isFailed: true, createdAt: "2026-12-10T10:02:00.000000Z" },
          },
        ],
      }),
    );
    renderList();

    expect(screen.getByText("Voice message")).toHaveClass("conv-item-preview-unread");
    expect(screen.getByText("You: Voice message")).toBeInTheDocument();
    expect(screen.getByText("Not sent: Voice message")).toBeInTheDocument();
  });

  it("P6.7: renders Sticker previews for peer, own sending/sent, and own failed stickers", () => {
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        conversations: [
          {
            id: "c-peer-sticker",
            peer: { user_id: "u-s1", username: "s1", display_name: "Sam", created_at: "2026-12-01T00:00:00.000000Z" },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:00:00.000000Z",
            unreadCount: 1,
            lastMessagePreview: { kind: "sticker", text: "", isOwn: false, createdAt: "2026-12-10T10:00:00.000000Z" },
          },
          {
            id: "c-own-sticker",
            peer: { user_id: "u-s2", username: "s2", display_name: "Sara", created_at: "2026-12-01T00:00:00.000000Z" },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:01:00.000000Z",
            unreadCount: 0,
            lastMessagePreview: { kind: "sticker", text: "", isOwn: true, isFailed: false, createdAt: "2026-12-10T10:01:00.000000Z" },
          },
          {
            id: "c-fail-sticker",
            peer: { user_id: "u-s3", username: "s3", display_name: "Sid", created_at: "2026-12-01T00:00:00.000000Z" },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:02:00.000000Z",
            unreadCount: 0,
            lastMessagePreview: { kind: "sticker", text: "", isOwn: true, isFailed: true, createdAt: "2026-12-10T10:02:00.000000Z" },
          },
        ],
      }),
    );
    renderList();

    expect(screen.getByText("Sticker")).toHaveClass("conv-item-preview-unread");
    expect(screen.getByText("You: Sticker")).toBeInTheDocument();
    expect(screen.getByText("Not sent: Sticker")).toBeInTheDocument();
  });
});
