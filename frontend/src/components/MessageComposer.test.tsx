// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { webcrypto } from "node:crypto";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TEXT_CHARS } from "../crypto/messagePayload";
import * as AuthContextModule from "../lib/AuthContext";
import type { WsClient, WsConnectionStatus, WsEventHandler, WsEventName } from "../lib/wsClient";
import { MessagingProvider } from "../messaging/MessagingProvider";
import type { MessagingApi } from "../messaging/transport";
import * as useMessagingModule from "../messaging/useMessaging";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { MessageStore } from "../store/messageStore";
import { VerificationStore } from "../crypto/verification";
import { wipePrekeyState } from "../crypto/prekeyMaintenance";
import { CHAR_WARNING_THRESHOLD, COMPOSER_MAX_HEIGHT_PX, MessageComposer } from "./MessageComposer";

const CONV_1 = "33333333-3333-4333-8333-333333333333";
const CONV_2 = "44444444-4444-4444-8444-444444444444";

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
    activeConversationId: CONV_1,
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

describe("MessageComposer", () => {
  const createdUsers = new Set<string>();

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("crypto", webcrypto);
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const userId of createdUsers) {
      try {
        await new IndexedDBSignalStore(userId).wipe();
      } catch {
        // ignore cleanup errors
      }
      try {
        await new MessageStore(userId).wipe();
      } catch {
        // ignore cleanup errors
      }
      try {
        await new VerificationStore(userId).wipe();
      } catch {
        // ignore cleanup errors
      }
      try {
        await wipePrekeyState(userId);
      } catch {
        // ignore cleanup errors
      }
    }
    createdUsers.clear();
    localStorage.clear();
  });

  it("persists drafts separately per conversation across switches and survives page reload via MessagingProvider", async () => {
    const user = userEvent.setup();
    const userId = crypto.randomUUID();
    createdUsers.add(userId);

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

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 500 })));

    class FakeWsClient implements WsClient {
      status: WsConnectionStatus = "disconnected";
      listeners = new Map<WsEventName, Set<WsEventHandler<WsEventName>>>();
      connect() {}
      disconnect() {}
      dispose() {
        this.listeners.clear();
      }
      send() {}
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
    }

    const api: MessagingApi = {
      listConversations: vi.fn().mockResolvedValue([]),
      createConversation: vi.fn(),
      fetchMessages: vi.fn().mockResolvedValue([]),
    };

    const { rerender, unmount } = render(
      <MessagingProvider wsClientFactory={() => new FakeWsClient()} transportApi={api}>
        <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />
      </MessagingProvider>,
    );

    const textarea1 = screen.getByLabelText("Message Bob");
    await user.type(textarea1, "Draft for Bob");
    expect(textarea1).toHaveValue("Draft for Bob");

    // Switch to CONV_2
    rerender(
      <MessagingProvider wsClientFactory={() => new FakeWsClient()} transportApi={api}>
        <MessageComposer conversationId={CONV_2} peerDisplayName="Carol" />
      </MessagingProvider>,
    );
    const textarea2 = screen.getByLabelText("Message Carol");
    expect(textarea2).toHaveValue("");
    await user.type(textarea2, "Draft for Carol");
    expect(textarea2).toHaveValue("Draft for Carol");

    // Switch back to CONV_1 -> Bob's draft is preserved
    rerender(
      <MessagingProvider wsClientFactory={() => new FakeWsClient()} transportApi={api}>
        <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />
      </MessagingProvider>,
    );
    expect(screen.getByLabelText("Message Bob")).toHaveValue("Draft for Bob");

    // Simulate page reload (unmount & remount new MessagingProvider reading localStorage)
    unmount();

    render(
      <MessagingProvider wsClientFactory={() => new FakeWsClient()} transportApi={api}>
        <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />
      </MessagingProvider>,
    );
    expect(screen.getByLabelText("Message Bob")).toHaveValue("Draft for Bob");
  });

  it("sends on Enter, inserts newline on Shift+Enter, ignores IME composition, and retains focus", async () => {
    const user = userEvent.setup();
    const sentTexts: string[] = [];

    function Harness() {
      const [drafts, setDrafts] = useState<Record<string, string>>({});
      vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
        makeMessagingValue({
          drafts,
          setDraft: (cid, text) => setDrafts((prev) => ({ ...prev, [cid]: text })),
          sendMessage: (cid, text) => {
            sentTexts.push(text);
            setDrafts((prev) => ({ ...prev, [cid]: "" }));
            return { ok: true, clientMsgId: "cm-1" };
          },
        }),
      );
      return <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />;
    }

    render(<Harness />);
    const textarea = screen.getByLabelText("Message Bob");

    // Shift+Enter inserts newline without sending
    await user.type(textarea, "Line 1{Shift>}{Enter}{/Shift}Line 2");
    expect(sentTexts).toHaveLength(0);
    expect(textarea).toHaveValue("Line 1\nLine 2");

    // IME composition Enter does not submit
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    expect(sentTexts).toHaveLength(0);
    fireEvent.compositionEnd(textarea);

    // nativeEvent.isComposing Enter does not submit
    const composingEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    fireEvent(textarea, composingEvent);
    expect(sentTexts).toHaveLength(0);

    // Normal Enter sends, clears draft, and preserves focus on textarea
    await user.keyboard("{Enter}");
    expect(sentTexts).toEqual(["Line 1\nLine 2"]);
    expect(textarea).toHaveValue("");
    expect(textarea).toHaveFocus();
  });

  it("prevents empty/whitespace sends, disables Send when disconnected, and shows connection notice", async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn();
    let currentDraft = "   ";

    const spy = vi.spyOn(useMessagingModule, "useMessaging");
    spy.mockImplementation(() =>
      makeMessagingValue({
        connectionStatus: "authenticated",
        drafts: { [CONV_1]: currentDraft },
        setDraft: (_cid, text) => {
          currentDraft = text;
        },
        sendMessage,
      }),
    );

    const { rerender } = render(
      <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />,
    );

    const sendBtn = screen.getByRole("button", { name: "Send" });
    const textarea = screen.getByLabelText("Message Bob");

    // Whitespace-only -> disabled and Enter does nothing
    expect(sendBtn).toBeDisabled();
    await user.type(textarea, "{Enter}");
    expect(sendMessage).not.toHaveBeenCalled();

    // Non-empty text while disconnected/reconnecting -> Send disabled & status banner visible
    currentDraft = "Queued thoughts";
    spy.mockImplementation(() =>
      makeMessagingValue({
        connectionStatus: "reconnecting",
        drafts: { [CONV_1]: currentDraft },
        sendMessage,
      }),
    );
    rerender(<MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />);

    expect(screen.getByRole("status")).toHaveTextContent(/reconnecting/i);
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText("Message Bob"), { key: "Enter" });
    expect(sendMessage).not.toHaveBeenCalled();

    const statusCopyCases: Array<{
      status: MessagingContextValue["connectionStatus"];
      text: string;
    }> = [
      { status: "connecting", text: "Connecting\u2026" },
      { status: "authenticating", text: "Getting ready\u2026" },
      { status: "disconnected", text: "You're offline. We'll send once you're back." },
    ];
    for (const c of statusCopyCases) {
      spy.mockImplementation(() =>
        makeMessagingValue({
          connectionStatus: c.status,
          drafts: { [CONV_1]: currentDraft },
          sendMessage,
        }),
      );
      rerender(<MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />);
      expect(screen.getByRole("status")).toHaveTextContent(c.text);
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    }
  });

  it("shows character-count warning near limit and blocks messages over 10,000 characters", () => {
    const sendMessage = vi.fn();
    const spy = vi.spyOn(useMessagingModule, "useMessaging");

    // Below warning threshold: no counter shown
    spy.mockReturnValue(
      makeMessagingValue({
        drafts: { [CONV_1]: "a".repeat(CHAR_WARNING_THRESHOLD - 1) },
        sendMessage,
      }),
    );
    const { rerender } = render(
      <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />,
    );
    expect(screen.queryByText(/characters/i)).not.toBeInTheDocument();

    // At warning threshold: shows counter and keeps Send enabled
    spy.mockReturnValue(
      makeMessagingValue({
        drafts: { [CONV_1]: "a".repeat(CHAR_WARNING_THRESHOLD) },
        sendMessage,
      }),
    );
    rerender(<MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />);
    expect(screen.getByText(/9,000 \/ 10,000 characters/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();

    // Over 10,000 chars: shows over-limit warning, sets aria-invalid, disables Send
    spy.mockReturnValue(
      makeMessagingValue({
        drafts: { [CONV_1]: "a".repeat(MAX_TEXT_CHARS + 1) },
        sendMessage,
      }),
    );
    rerender(<MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />);
    expect(screen.getByText(/Too long: 10,001 \/ 10,000 characters/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Message Bob")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("displays send error accessibly and preserves draft on failed send", async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn().mockReturnValue({
      ok: false,
      error: "Message size exceeds maximum 65536 bytes.",
    });

    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({
        drafts: { [CONV_1]: "Important unsent message" },
        sendMessage,
      }),
    );

    render(<MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />);
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(sendMessage).toHaveBeenCalledWith(CONV_1, "Important unsent message");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Message size exceeds maximum 65536 bytes.",
    );
    expect(screen.getByLabelText("Message Bob")).toHaveValue("Important unsent message");
  });

  it("auto-grows textarea height with text and caps at max height with internal scroll", () => {
    let mockScrollHeight = 64;
    const origScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "scrollHeight",
    );
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => mockScrollHeight,
    });

    try {
      const spy = vi.spyOn(useMessagingModule, "useMessaging");
      spy.mockReturnValue(makeMessagingValue({ drafts: { [CONV_1]: "Short\nText" } }));

      const { rerender } = render(
        <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />,
      );
      const textarea = screen.getByLabelText("Message Bob") as HTMLTextAreaElement;
      expect(textarea.style.height).toBe("64px");
      expect(textarea.style.overflowY).toBe("hidden");

      // Exceeds max height -> capped at COMPOSER_MAX_HEIGHT_PX with internal scroll
      mockScrollHeight = 260;
      spy.mockReturnValue(
        makeMessagingValue({ drafts: { [CONV_1]: "Line\n".repeat(15) } }),
      );
      rerender(<MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />);

      expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);
      expect(textarea.style.overflowY).toBe("auto");
    } finally {
      if (origScrollHeight) {
        Object.defineProperty(
          HTMLTextAreaElement.prototype,
          "scrollHeight",
          origScrollHeight,
        );
      } else {
        delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
    }
  });

  it("supports keyboard focus and enables Send when authenticated with valid text", async () => {
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({ drafts: { [CONV_1]: "Hi" } }),
    );
    render(<MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />);
    await act(async () => {
      screen.getByLabelText("Message Bob").focus();
    });
    expect(screen.getByLabelText("Message Bob")).toHaveFocus();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    });
  });

  it("P5.3: switches to 'Editing message', preserves unsent draft, saves on Enter, cancels on Esc, and causes 0 timeline re-renders while typing", async () => {
    const user = userEvent.setup();
    const saveEdit = vi.fn().mockResolvedValue({ ok: true });
    const cancelEdit = vi.fn();
    let timelineRenders = 0;

    function TimelineSpy() {
      timelineRenders += 1;
      return <div data-testid="timeline-spy">timeline</div>;
    }

    function Harness() {
      const [editingTarget, setEditingTarget] = useState<MessagingContextValue["editingTarget"]>({
        conversationId: CONV_1,
        messageId: "m-1",
        originalText: "Original text",
        initialText: "Original text",
        token: 1,
      });
      const [drafts, setDrafts] = useState<Record<string, string>>({
        [CONV_1]: "My unsent draft",
      });

      const ctx = makeMessagingValue({
        drafts,
        editingTarget,
        setDraft: (cid, text) => setDrafts((prev) => ({ ...prev, [cid]: text })),
        cancelEdit: () => {
          cancelEdit();
          setEditingTarget(null);
        },
        saveEdit: async (text) => {
          const res = await saveEdit(text);
          if (res.ok) setEditingTarget(null);
          return res;
        },
      });

      return (
        <useMessagingModule.MessagingContext.Provider value={ctx}>
          <TimelineSpy />
          <MessageComposer conversationId={CONV_1} peerDisplayName="Bob" />
        </useMessagingModule.MessagingContext.Provider>
      );
    }

    render(<Harness />);
    expect(screen.getByText("Editing message", { selector: "span" })).toBeInTheDocument();
    const textarea = screen.getByLabelText("Editing message");
    expect(textarea).toHaveValue("Original text");
    expect(textarea).toHaveFocus();

    const rendersBeforeTyping = timelineRenders;
    await user.type(textarea, " with 20 extra chars");
    expect(textarea).toHaveValue("Original text with 20 extra chars");
    // Typing in edit mode lives in local state and causes ZERO parent/timeline re-renders.
    expect(timelineRenders).toBe(rendersBeforeTyping);

    // Esc cancels editing and restores the unsent draft untouched.
    await user.keyboard("{Escape}");
    expect(cancelEdit).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Editing message")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Message Bob")).toHaveValue("My unsent draft");

    // Enter saves edit in edit mode.
    cleanup();
    saveEdit.mockClear();
    render(<Harness />);
    const editBox = screen.getByLabelText("Editing message");
    await user.type(editBox, " v2{Enter}");
    await waitFor(() => {
      expect(saveEdit).toHaveBeenCalledWith("Original text v2");
    });
    expect(screen.getByLabelText("Message Bob")).toHaveValue("My unsent draft");
  });
});
