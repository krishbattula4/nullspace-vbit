// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import * as useMessagingModule from "../messaging/useMessaging";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { ChatPage } from "../pages/ChatPage";
import { SNOOZE_1_DAY_MS, SNOOZE_7_DAYS_MS } from "./nudgeStore";
import { VerifyNudge } from "./VerifyNudge";

const NUDGE_TEXT = "You have not verified this chat's safety number";

function makeMessagingValue(overrides: Partial<MessagingContextValue> = {}): MessagingContextValue {
  const peer = {
    user_id: "bob-id",
    username: "bob",
    display_name: "Bob",
    created_at: "2026-12-19T06:00:00Z",
  };
  return {
    status: "ready",
    session: {
      userId: "alice-id",
      messageStore: {
        countMessages: vi.fn().mockResolvedValue(20),
        listMessages: vi.fn().mockResolvedValue([]),
      },
      signalStore: {},
      verificationStore: {},
    } as unknown as MessagingContextValue["session"],
    keysStatus: "ok",
    connectionStatus: "authenticated",
    conversations: [
      {
        id: "conv-1",
        peer,
        createdAt: "2026-12-19T06:00:00Z",
        lastMessageAt: "2026-12-19T06:10:00Z",
        unreadCount: 0,
      },
    ],
    conversationsLoading: false,
    conversationsError: null,
    activeConversationId: "conv-1",
    timelines: {
      "conv-1": {
        messages: [],
        isLoadingInitial: false,
        isLoadingOlder: false,
        hasMoreOlder: false,
        error: null,
      },
    },
    drafts: {},
    peerTrustStates: { "bob-id": "UNVERIFIED" },
    peerKeyChangeTokens: {},
    setActiveConversation: vi.fn(),
    refreshConversations: vi.fn().mockResolvedValue(undefined),
    startConversation: vi.fn(),
    loadOlderMessages: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn(),
    retryMessage: vi.fn(),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    retractMessage: vi.fn(),
    sendMedia: vi.fn(),
    downloadMedia: vi.fn(),
    setDraft: vi.fn(),
    markPeerVerified: vi.fn().mockResolvedValue(undefined),
    continueWithNewKey: vi.fn(),
    ...overrides,
  } as MessagingContextValue;
}

function renderNudge(props: Partial<Parameters<typeof VerifyNudge>[0]> = {}) {
  return render(
    <MemoryRouter initialEntries={["/chat/conv-1"]}>
      <Routes>
        <Route
          path="/chat/:conversationId"
          element={
            <VerifyNudge
              userId="alice-id"
              conversationId="conv-1"
              trustState="UNVERIFIED"
              messageCount={20}
              {...props}
            />
          }
        />
        <Route path="/chat/:conversationId/verify" element={<h1>Verify page</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("VerifyNudge", () => {
  it("is hidden at 19 messages and shown at 20 messages", () => {
    const { unmount } = renderNudge({ messageCount: 19 });
    expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
    unmount();

    renderNudge({ messageCount: 20 });
    expect(screen.getByRole("status")).toHaveTextContent(NUDGE_TEXT);
    expect(screen.getByRole("button", { name: "Verify now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Snooze 1 day" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Snooze 7 days" })).toBeInTheDocument();
  });

  it("is hidden when VERIFIED, KEY_CHANGED, unknown (undefined), logged out, or disabled", () => {
    const cases: Array<Partial<Parameters<typeof VerifyNudge>[0]>> = [
      { trustState: "VERIFIED" },
      { trustState: "KEY_CHANGED" },
      { trustState: undefined },
      { userId: null },
      { disabled: true },
      { messageCount: null },
    ];

    for (const overrides of cases) {
      const { unmount } = renderNudge(overrides);
      expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("snoozes for 1 day, persists across remount, and returns after expiry (fake clock)", () => {
    let nowMs = 1_700_000_000_000;
    const clock = () => nowMs;

    const { unmount } = renderNudge({ now: clock });
    expect(screen.getByText(NUDGE_TEXT)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Snooze 1 day" }));
    expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
    expect(localStorage.getItem("nullspace.nudge.alice-id.conv-1")).toBe(
      String(nowMs + SNOOZE_1_DAY_MS),
    );
    unmount();

    // Still hidden before 24h after remount.
    nowMs += SNOOZE_1_DAY_MS - 1000;
    const second = renderNudge({ now: clock });
    expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
    second.unmount();

    // Returns once 24h passes.
    nowMs += 1000;
    renderNudge({ now: clock });
    expect(screen.getByText(NUDGE_TEXT)).toBeInTheDocument();
  });

  it("snoozes for 7 days, persists across remount, and returns after expiry (fake clock)", () => {
    let nowMs = 1_700_000_000_000;
    const clock = () => nowMs;

    const { unmount } = renderNudge({ now: clock });
    fireEvent.click(screen.getByRole("button", { name: "Snooze 7 days" }));
    expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
    unmount();

    nowMs += SNOOZE_7_DAYS_MS - 1;
    const second = renderNudge({ now: clock });
    expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
    second.unmount();

    nowMs += 1;
    renderNudge({ now: clock });
    expect(screen.getByText(NUDGE_TEXT)).toBeInTheDocument();
  });

  it("keeps snooze independent across conversations and users", () => {
    const clock = () => 1_700_000_000_000;
    const first = renderNudge({ userId: "alice-id", conversationId: "conv-1", now: clock });
    fireEvent.click(screen.getByRole("button", { name: "Snooze 1 day" }));
    expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
    first.unmount();

    // Same user, different conversation -> still shown.
    const otherConv = renderNudge({ userId: "alice-id", conversationId: "conv-2", now: clock });
    expect(screen.getByText(NUDGE_TEXT)).toBeInTheDocument();
    otherConv.unmount();

    // Different user, same conversation -> still shown.
    renderNudge({ userId: "carol-id", conversationId: "conv-1", now: clock });
    expect(screen.getByText(NUDGE_TEXT)).toBeInTheDocument();
  });

  it("does not crash and still shows the bar when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });

    renderNudge();
    expect(screen.getByText(NUDGE_TEXT)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Snooze 1 day" }));
    expect(screen.getByText(NUDGE_TEXT)).toBeInTheDocument();
  });

  it("navigates to /chat/:conversationId/verify when Verify now is clicked", () => {
    renderNudge({ conversationId: "conv-1" });
    fireEvent.click(screen.getByRole("button", { name: "Verify now" }));
    expect(screen.getByRole("heading", { name: "Verify page" })).toBeInTheDocument();
  });

  it("renders in ChatPage above MessageComposer using countMessages without disabling or hiding the composer", async () => {
    const countSpy = vi.fn().mockResolvedValue(19);
    const messagingValue = makeMessagingValue({
      session: {
        userId: "alice-id",
        messageStore: {
          countMessages: countSpy,
          listMessages: vi.fn().mockResolvedValue([]),
        },
        signalStore: {},
        verificationStore: {},
      } as unknown as MessagingContextValue["session"],
    });
    const spy = vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(messagingValue);

    const { unmount } = render(
      <MemoryRouter initialEntries={["/chat/conv-1"]}>
        <Routes>
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(countSpy).toHaveBeenCalledWith("conv-1");
    });
    expect(screen.queryByText(NUDGE_TEXT)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Bob" })).toBeEnabled();
    unmount();

    // Now at 20 messages -> bar renders AND composer stays visible and enabled.
    countSpy.mockResolvedValue(20);
    spy.mockReturnValue(messagingValue);
    render(
      <MemoryRouter initialEntries={["/chat/conv-1"]}>
        <Routes>
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(NUDGE_TEXT)).toBeInTheDocument();
    const composerInput = screen.getByRole("textbox", { name: "Message Bob" });
    expect(composerInput).toBeVisible();
    expect(composerInput).toBeEnabled();
    const nudgeEl = screen.getByText(NUDGE_TEXT).closest(".verify-nudge")!;
    expect(
      Boolean(nudgeEl.compareDocumentPosition(composerInput) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });
});
