// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatPeer, TimelineMessage } from "../messaging/transport";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { ChatTimeline } from "./ChatTimeline";

const mockUseMessaging = vi.fn<() => MessagingContextValue>();

vi.mock("../messaging/useMessaging", () => ({
  useMessaging: () => mockUseMessaging(),
}));

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CONV_ID = "33333333-3333-4333-8333-333333333333";

const BOB: ChatPeer = {
  user_id: BOB_ID,
  username: "bob",
  display_name: "Bob Builder",
  created_at: "2026-12-01T00:00:00.000000Z",
};

function makeMsg(
  overrides: Partial<TimelineMessage> & { localKey: string; createdAt: string },
): TimelineMessage {
  return {
    id: overrides.localKey,
    clientMsgId: null,
    conversationId: CONV_ID,
    senderId: BOB_ID,
    isOwn: false,
    text: "Hello",
    decodeFailed: false,
    status: "SENT",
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
    activeConversationId: CONV_ID,
    timelines: {
      [CONV_ID]: {
        messages: [],
        isLoadingInitial: false,
        isLoadingOlder: false,
        hasMoreOlder: false,
        error: null,
      },
    },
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

describe("ChatTimeline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders loading skeleton, empty state, and error recovery", async () => {
    const user = userEvent.setup();
    const retryLoadMessages = vi.fn().mockResolvedValue(undefined);

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [],
            isLoadingInitial: true,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
        retryLoadMessages,
      }),
    );

    const { rerender } = render(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);
    expect(screen.getByLabelText("Loading messages")).toHaveAttribute("aria-busy", "true");

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: "Failed to load messages",
          },
        },
        retryLoadMessages,
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load messages");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(retryLoadMessages).toHaveBeenCalledWith(CONV_ID);

    mockUseMessaging.mockReturnValue(makeMessagingValue());
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);
    expect(screen.getByText("No messages yet. Say hello to Bob Builder!")).toBeInTheDocument();
  });

  it("renders messages in chronological order with Today, Yesterday, and formatted date separators", () => {
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);
    const todayIso = new Date(2026, 11, 16, 10, 0, 0).toISOString();
    const yesterdayIso = new Date(2026, 11, 15, 14, 0, 0).toISOString();
    const olderIso = new Date(2026, 10, 20, 9, 0, 0).toISOString();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({ localKey: "m-today", text: "Today msg", createdAt: todayIso }),
              makeMsg({ localKey: "m-older", text: "Older msg", createdAt: olderIso }),
              makeMsg({ localKey: "m-yest", text: "Yesterday msg", createdAt: yesterdayIso }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    render(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);

    const separators = screen.getAllByRole("separator");
    expect(separators).toHaveLength(3);
    expect(separators[1]).toHaveTextContent("Yesterday");
    expect(separators[2]).toHaveTextContent("Today");

    const olderText = screen.getByText("Older msg");
    const yestText = screen.getByText("Yesterday msg");
    const todayText = screen.getByText("Today msg");
    expect(
      Boolean(olderText.compareDocumentPosition(yestText) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      Boolean(yestText.compareDocumentPosition(todayText) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it("groups consecutive messages from the same sender within 5 minutes and splits after 5 minutes", () => {
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);
    const t0 = new Date(2026, 11, 16, 10, 0, 0).toISOString();
    const t2Min = new Date(2026, 11, 16, 10, 2, 0).toISOString();
    const t9Min = new Date(2026, 11, 16, 10, 9, 0).toISOString();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({ localKey: "m1", text: "One", createdAt: t0 }),
              makeMsg({ localKey: "m2", text: "Two", createdAt: t2Min }),
              makeMsg({ localKey: "m3", text: "Three", createdAt: t9Min }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    const { container } = render(
      <ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />,
    );

    const rows = container.querySelectorAll(".timeline-row");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveAttribute("data-group-start", "true");
    expect(rows[0]).toHaveAttribute("data-group-end", "false");
    expect(rows[1]).toHaveAttribute("data-group-start", "false");
    expect(rows[1]).toHaveAttribute("data-group-end", "true");
    // > 5 min gap starts a new group
    expect(rows[2]).toHaveAttribute("data-group-start", "true");
    expect(rows[2]).toHaveAttribute("data-group-end", "true");
  });

  it("renders Sending, Sent, Queued, Failed states, rate_limited guidance, decode fallback, and Retry", async () => {
    const user = userEvent.setup();
    const retryMessage = vi.fn().mockReturnValue({ ok: true, clientMsgId: "cm-fail" });
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);

    const makeOwnTime = (min: number) => new Date(2026, 11, 16, 10, min, 0).toISOString();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        retryMessage,
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "m-sending",
                id: null,
                clientMsgId: "cm-send",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Sending one",
                status: "SENDING",
                createdAt: makeOwnTime(1),
              }),
              makeMsg({
                localKey: "m-sent",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Sent one",
                status: "SENT",
                createdAt: makeOwnTime(7),
              }),
              makeMsg({
                localKey: "m-queued",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Queued one",
                status: "QUEUED",
                createdAt: makeOwnTime(14),
              }),
              makeMsg({
                localKey: "m-delivered",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Delivered one",
                status: "DELIVERED",
                deliveredAt: new Date(2026, 11, 16, 10, 18, 0).toISOString(),
                createdAt: makeOwnTime(17),
              }),
              makeMsg({
                localKey: "m-read",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Read one",
                status: "READ",
                createdAt: makeOwnTime(19),
              }),
              makeMsg({
                localKey: "m-fail",
                id: null,
                clientMsgId: "cm-fail",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Failed one",
                status: "FAILED",
                errorCode: "rate_limited",
                createdAt: makeOwnTime(21),
              }),
              makeMsg({
                localKey: "m-bad",
                text: "corrupt",
                decodeFailed: true,
                createdAt: makeOwnTime(25),
              }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    const { rerender } = render(
      <ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />,
    );

    const sendingTick = screen.getByRole("img", { name: "Sending" });
    expect(sendingTick).toHaveAttribute("data-delivery-status", "SENDING");
    expect(sendingTick).toHaveAttribute("data-tick-count", "0");

    const sentTick = screen.getByRole("img", { name: "Sent" });
    expect(sentTick).toHaveAttribute("data-delivery-status", "SENT");
    expect(sentTick).toHaveAttribute("data-tick-count", "1");
    expect(sentTick).toHaveAttribute("title", "Sent");

    const queuedTick = screen.getByRole("img", { name: "Queued" });
    expect(queuedTick).toHaveAttribute("data-delivery-status", "QUEUED");
    expect(queuedTick).toHaveAttribute("data-tick-count", "1");
    expect(queuedTick).toHaveAttribute("title", "Queued");

    const deliveredTick = screen.getByRole("img", { name: /^Delivered at / });
    expect(deliveredTick).toHaveAttribute("data-delivery-status", "DELIVERED");
    expect(deliveredTick).toHaveAttribute("data-tick-count", "2");
    expect(deliveredTick.getAttribute("title")).toMatch(/^Delivered at /);

    const readTick = screen.getByRole("img", { name: "Read" });
    expect(readTick).toHaveAttribute("data-delivery-status", "READ");
    expect(readTick).toHaveAttribute("data-tick-count", "2");

    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText(/wait a few seconds/i)).toBeInTheDocument();
    expect(screen.getByText("Message can't be displayed")).toBeInTheDocument();

    const retryBtn = screen.getByRole("button", { name: "Retry sending message" });
    expect(retryBtn).toBeEnabled();
    await user.click(retryBtn);
    expect(retryMessage).toHaveBeenCalledWith(CONV_ID, "cm-fail");

    // Disabled while disconnected
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        connectionStatus: "reconnecting",
        retryMessage,
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "m-fail",
                id: null,
                clientMsgId: "cm-fail",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Failed one",
                status: "FAILED",
                errorMessage: "Socket closed",
                createdAt: makeOwnTime(21),
              }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);
    expect(screen.getByRole("button", { name: "Retry sending message" })).toBeDisabled();
  });

  it("renders generic failure text and Retry for legacy FAILED rows without a stored reason", () => {
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        connectionStatus: "authenticated",
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "m-legacy-fail",
                id: null,
                clientMsgId: "cm-legacy-fail",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Old failed message",
                status: "FAILED",
                errorCode: undefined,
                errorMessage: undefined,
                createdAt: "2026-12-16T09:22:00.000Z",
              }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    render(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Message could not be sent.");
    expect(screen.getByRole("button", { name: "Retry sending message" })).toBeEnabled();
  });

  it("paginates older messages and preserves scroll position across prepend", async () => {
    const user = userEvent.setup();
    const loadOlderMessages = vi.fn().mockResolvedValue(undefined);
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);

    const initialMsgs = [
      makeMsg({
        localKey: "m-2",
        text: "Message 2",
        createdAt: new Date(2026, 11, 16, 10, 2, 0).toISOString(),
      }),
      makeMsg({
        localKey: "m-3",
        text: "Message 3",
        createdAt: new Date(2026, 11, 16, 10, 3, 0).toISOString(),
      }),
    ];

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        loadOlderMessages,
        timelines: {
          [CONV_ID]: {
            messages: initialMsgs,
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: true,
            error: null,
          },
        },
      }),
    );

    const { rerender } = render(
      <ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />,
    );

    const logEl = screen.getByRole("log");
    let mockScrollHeight = 500;
    Object.defineProperty(logEl, "scrollHeight", {
      configurable: true,
      get: () => mockScrollHeight,
    });
    Object.defineProperty(logEl, "clientHeight", {
      configurable: true,
      value: 300,
    });
    logEl.scrollTop = 120;

    await user.click(screen.getByRole("button", { name: "Load older messages" }));
    expect(loadOlderMessages).toHaveBeenCalledWith(CONV_ID);

    // Simulate older page loaded and prepended, increasing scrollHeight by +240px
    mockScrollHeight = 740;
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        loadOlderMessages,
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "m-1",
                text: "Older Message 1",
                createdAt: new Date(2026, 11, 16, 10, 1, 0).toISOString(),
              }),
              ...initialMsgs,
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);

    // Scroll position preserved: 120 + (740 - 500) = 360
    expect(logEl.scrollTop).toBe(360);
  });

  it("auto-scrolls near bottom, shows New messages button when scrolled up, and scrolls on click respecting reduced motion", async () => {
    const user = userEvent.setup();
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);

    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );

    const m1 = makeMsg({
      localKey: "m1",
      text: "First",
      createdAt: new Date(2026, 11, 16, 10, 0, 0).toISOString(),
    });
    const m2 = makeMsg({
      localKey: "m2",
      text: "Second",
      createdAt: new Date(2026, 11, 16, 10, 1, 0).toISOString(),
    });
    const m3 = makeMsg({
      localKey: "m3",
      text: "Third while scrolled up",
      createdAt: new Date(2026, 11, 16, 10, 2, 0).toISOString(),
    });

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [m1],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    const { rerender } = render(
      <ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />,
    );

    const logEl = screen.getByRole("log");
    const scrollToSpy = vi.fn((opts?: ScrollToOptions) => {
      if (opts && typeof opts.top === "number") {
        logEl.scrollTop = opts.top;
      }
    });
    logEl.scrollTo = scrollToSpy as unknown as typeof logEl.scrollTo;

    let currentScrollHeight = 1000;
    Object.defineProperty(logEl, "scrollHeight", {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(logEl, "clientHeight", {
      configurable: true,
      value: 400,
    });

    // User is near bottom (distance = 1000 - 550 - 400 = 50 <= 80) -> auto-scrolls on m2
    logEl.scrollTop = 550;
    fireEvent.scroll(logEl);
    scrollToSpy.mockClear();

    currentScrollHeight = 1100;
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [m1, m2],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);

    expect(scrollToSpy).toHaveBeenCalledWith({ top: 1100, behavior: "auto" });
    expect(screen.queryByRole("button", { name: /New messages/i })).not.toBeInTheDocument();

    // User scrolls up far (> 80px from bottom) -> m3 does NOT auto-scroll, shows "New messages"
    logEl.scrollTop = 100;
    fireEvent.scroll(logEl);
    scrollToSpy.mockClear();

    currentScrollHeight = 1200;
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [m1, m2, m3],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);

    expect(scrollToSpy).not.toHaveBeenCalled();
    const jumpBtn = screen.getByRole("button", { name: /New messages/i });
    expect(jumpBtn).toBeInTheDocument();

    // Clicking "New messages" scrolls to bottom and hides the button
    await user.click(jumpBtn);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 1200, behavior: "auto" });
    expect(screen.queryByRole("button", { name: /New messages/i })).not.toBeInTheDocument();

    vi.unstubAllGlobals();
  });

  it("animates only newly sent or received messages and never animates initial history or prepended older messages", async () => {
    const user = userEvent.setup();
    const loadOlderMessages = vi.fn().mockResolvedValue(undefined);
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);

    const t = (min: number) => new Date(2026, 11, 16, 10, min, 0).toISOString();
    const hist1 = makeMsg({ localKey: "hist-1", text: "History 1", createdAt: t(10) });
    const hist2 = makeMsg({ localKey: "hist-2", text: "History 2", createdAt: t(11) });

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        loadOlderMessages,
        timelines: {
          [CONV_ID]: {
            messages: [hist1, hist2],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: true,
            error: null,
          },
        },
      }),
    );

    const { container, rerender } = render(
      <ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />,
    );

    const rowFor = (key: string) =>
      container.querySelector(`[data-message-key="${key}"] .timeline-row`);

    // Initial history does not animate
    expect(rowFor("hist-1")).not.toHaveClass("timeline-row-enter");
    expect(rowFor("hist-2")).not.toHaveClass("timeline-row-enter");

    // Prepending older messages on Load older messages does not animate
    await user.click(screen.getByRole("button", { name: "Load older messages" }));
    const older0 = makeMsg({ localKey: "hist-0", text: "Older 0", createdAt: t(5) });
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        loadOlderMessages,
        timelines: {
          [CONV_ID]: {
            messages: [older0, hist1, hist2],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);

    expect(rowFor("hist-0")).not.toHaveClass("timeline-row-enter");
    expect(rowFor("hist-1")).not.toHaveClass("timeline-row-enter");
    expect(rowFor("hist-2")).not.toHaveClass("timeline-row-enter");

    // Newly sent live message gets the animation class and keeps the same DOM node across SENDING -> SENT
    const liveOwn = makeMsg({
      localKey: "live-own",
      id: null,
      clientMsgId: "live-own",
      senderId: ALICE_ID,
      isOwn: true,
      text: "Fresh send",
      status: "SENDING",
      createdAt: t(12),
    });
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [older0, hist1, hist2, liveOwn],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);

    const liveRow = rowFor("live-own");
    expect(liveRow).toHaveClass("timeline-row-enter");
    expect(rowFor("hist-1")).not.toHaveClass("timeline-row-enter");

    // Status update SENDING -> SENT reuses the exact same row element without restarting animation
    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [
              older0,
              hist1,
              hist2,
              { ...liveOwn, id: "server-live-own", status: "SENT" },
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />);

    expect(rowFor("live-own")).toBe(liveRow);
    expect(rowFor("live-own")).toHaveClass("timeline-row-enter");
  });

  it("renders 'Continue with new key' for identity_changed failed messages and invokes continueWithNewKey on click", async () => {
    const user = userEvent.setup();
    const continueWithNewKey = vi
      .fn()
      .mockResolvedValue({ ok: true, clientMsgId: "cm-id-change" });
    const retryMessage = vi.fn();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        continueWithNewKey,
        retryMessage,
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "cm-id-change",
                id: null,
                clientMsgId: "cm-id-change",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Blocked send",
                createdAt: "2026-12-16T10:00:00.000000Z",
                status: "FAILED",
                errorCode: "identity_changed",
                errorMessage: "Contact's encryption key changed. Message was not sent.",
              }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    render(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);
    const continueBtn = screen.getByRole("button", { name: "Continue with new key" });
    expect(continueBtn).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Retry sending message" })).not.toBeInTheDocument();
    expect(continueWithNewKey).not.toHaveBeenCalled();

    await user.click(continueBtn);
    expect(continueWithNewKey).toHaveBeenCalledTimes(1);
    expect(continueWithNewKey).toHaveBeenCalledWith(CONV_ID, "cm-id-change");
    expect(retryMessage).not.toHaveBeenCalled();
  });

  it("shows delivery status tick on every outgoing message bubble including grouped messages", () => {
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);
    const t0 = new Date(2026, 11, 16, 10, 0, 0).toISOString();
    const t1 = new Date(2026, 11, 16, 10, 1, 0).toISOString();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "own-1",
                senderId: ALICE_ID,
                isOwn: true,
                text: "First grouped",
                status: "SENT",
                createdAt: t0,
              }),
              makeMsg({
                localKey: "own-2",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Second grouped",
                status: "DELIVERED",
                createdAt: t1,
              }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    const { container } = render(
      <ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />,
    );

    const row1 = container.querySelector('[data-message-key="own-1"]');
    const row2 = container.querySelector('[data-message-key="own-2"]');
    expect(row1?.querySelector('[data-delivery-status="SENT"]')).toHaveAttribute(
      "data-tick-count",
      "1",
    );
    expect(row2?.querySelector('[data-delivery-status="DELIVERED"]')).toHaveAttribute(
      "data-tick-count",
      "2",
    );
  });

  it("P5.3: renders quiet pencil icon on eligible own messages, Saving... while pending, edited (vN) for both users, hides all on deleted/retracted, and shows inline edit refusal", async () => {
    const user = userEvent.setup();
    const startEdit = vi.fn().mockReturnValue({ ok: true });
    const retryRejectedEdit = vi.fn().mockReturnValue({ ok: true });
    const clearEditError = vi.fn();

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        startEdit,
        retryRejectedEdit,
        clearEditError,
        editErrors: {
          "m-own-ok": {
            conversationId: CONV_ID,
            messageId: "m-own-ok",
            code: "rate_limited",
            message: "You're editing messages too quickly. Please wait a moment and try again.",
            rejectedText: "typed retry text",
          },
        },
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "m-own-ok",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Original own",
                status: "SENT",
                canEdit: true,
                latestVersionNo: 2,
                versionCount: 2,
                createdAt: "2026-12-16T10:00:00.000Z",
              }),
              makeMsg({
                localKey: "m-own-saving",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Saving own",
                status: "SENT",
                canEdit: true,
                isEditPending: true,
                latestVersionNo: 2,
                versionCount: 2,
                createdAt: "2026-12-16T10:01:00.000Z",
              }),
              makeMsg({
                localKey: "m-peer-edited",
                senderId: BOB_ID,
                isOwn: false,
                text: "Peer edited",
                status: "DELIVERED",
                canEdit: false,
                latestVersionNo: 3,
                versionCount: 3,
                createdAt: "2026-12-16T10:02:00.000Z",
              }),
              makeMsg({
                localKey: "m-deleted",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Message can't be displayed",
                decodeFailed: true,
                isDeleted: true,
                canEdit: false,
                latestVersionNo: 4,
                versionCount: 4,
                createdAt: "2026-12-16T10:03:00.000Z",
              }),
              makeMsg({
                localKey: "m-retracted",
                senderId: ALICE_ID,
                isOwn: true,
                text: "Message can't be displayed",
                decodeFailed: true,
                isRetracted: true,
                canEdit: false,
                latestVersionNo: 3,
                versionCount: 3,
                createdAt: "2026-12-16T10:04:00.000Z",
              }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    render(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);

    // Pencil icon buttons: 2 own eligible (one enabled, one disabled while Saving...)
    const editButtons = screen.getAllByRole("button", { name: "Edit message" });
    expect(editButtons).toHaveLength(2);
    expect(editButtons[0]).toBeEnabled();
    expect(editButtons[1]).toBeDisabled();
    expect(screen.getByText("Saving...")).toBeInTheDocument();

    // No literal "Edit" word rendered on bubbles
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();

    // edited (vN) shown for own, saving, and peer; NOT for deleted or retracted
    expect(screen.getByRole("button", { name: "edited (v3)" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "edited (v4)" })).not.toBeInTheDocument();

    await user.click(editButtons[0]);
    expect(startEdit).toHaveBeenCalledWith(CONV_ID, "m-own-ok");

    // Inline refusal alert + Try again + Dismiss
    expect(screen.getByRole("alert")).toHaveTextContent(/editing messages too quickly/i);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(retryRejectedEdit).toHaveBeenCalledWith(CONV_ID, "m-own-ok");
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(clearEditError).toHaveBeenCalledWith("m-own-ok");
  });

  it("P5.3: editing a message does not jump scrollTop", () => {
    const t = (min: number) => new Date(2026, 11, 16, 10, min, 0).toISOString();
    const m1 = makeMsg({
      localKey: "m-1",
      senderId: ALICE_ID,
      isOwn: true,
      text: "Before edit",
      status: "SENT",
      canEdit: true,
      createdAt: t(1),
    });
    const m2 = makeMsg({
      localKey: "m-2",
      senderId: BOB_ID,
      isOwn: false,
      text: "Later message",
      status: "DELIVERED",
      createdAt: t(2),
    });

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [m1, m2],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    const { rerender } = render(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);
    const logEl = screen.getByRole("log");
    Object.defineProperty(logEl, "scrollHeight", { configurable: true, value: 1200 });
    Object.defineProperty(logEl, "clientHeight", { configurable: true, value: 400 });
    logEl.scrollTop = 180;

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        timelines: {
          [CONV_ID]: {
            messages: [
              { ...m1, text: "After edit (updated)", latestVersionNo: 2, versionCount: 2 },
              m2,
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );
    rerender(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);
    expect(logEl.scrollTop).toBe(180);
  });

  it("P5.4: deleted bubble shows 'Message deleted' with deletion time for both users, no old text, no pencil, no ticks, and no edited label", () => {
    const fixedNow = () => new Date(2026, 11, 16, 15, 0, 0);
    const created = new Date(2026, 11, 16, 10, 0, 0).toISOString();
    const deleted = new Date(2026, 11, 16, 10, 5, 0).toISOString();
    const expectedTime = new Date(deleted).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });

    mockUseMessaging.mockReturnValue(
      makeMessagingValue({
        startEdit: vi.fn(),
        timelines: {
          [CONV_ID]: {
            messages: [
              makeMsg({
                localKey: "del-own",
                senderId: ALICE_ID,
                isOwn: true,
                text: "SECRET OLD TEXT",
                decodeFailed: true,
                isDeleted: true,
                deletedAt: deleted,
                canEdit: false,
                latestVersionNo: 3,
                versionCount: 3,
                status: "SENT",
                createdAt: created,
              }),
              makeMsg({
                localKey: "del-peer",
                senderId: BOB_ID,
                isOwn: false,
                text: "PEER SECRET",
                decodeFailed: true,
                isDeleted: true,
                deletedAt: deleted,
                canEdit: false,
                latestVersionNo: 2,
                versionCount: 2,
                status: "DELIVERED",
                createdAt: created,
              }),
            ],
            isLoadingInitial: false,
            isLoadingOlder: false,
            hasMoreOlder: false,
            error: null,
          },
        },
      }),
    );

    const { container } = render(
      <ChatTimeline conversationId={CONV_ID} peer={BOB} now={fixedNow} />,
    );

    const bubbles = screen.getAllByText("Message deleted");
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]).toHaveClass("timeline-bubble-deleted");
    expect(bubbles[1]).toHaveClass("timeline-bubble-deleted");
    expect(screen.queryByText("Message can't be displayed")).not.toBeInTheDocument();
    expect(screen.queryByText("SECRET OLD TEXT")).not.toBeInTheDocument();
    expect(screen.queryByText("PEER SECRET")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit message" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /edited \(v/i })).not.toBeInTheDocument();
    expect(container.querySelector("[data-delivery-status]")).toBeNull();
    expect(screen.getAllByText(expectedTime)).toHaveLength(2);
  });

  it("P3.18: ResizeObserver jumps to bottom when near bottom, ignores when scrolled up, and disconnects on unmount", () => {
    const origRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    const holder: { cb: ResizeObserverCallback | null } = { cb: null };
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();

    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        holder.cb = cb;
      }
      observe(el: Element) {
        observeSpy(el);
      }
      unobserve() {}
      disconnect() {
        disconnectSpy();
      }
    } as unknown as typeof ResizeObserver;

    try {
      const m1 = makeMsg({
        localKey: "r-1",
        senderId: BOB_ID,
        isOwn: false,
        text: "First",
        createdAt: "2026-12-16T10:00:00.000Z",
      });
      const m2 = makeMsg({
        localKey: "r-2",
        senderId: ALICE_ID,
        isOwn: true,
        text: "Latest",
        createdAt: "2026-12-16T10:01:00.000Z",
      });
      mockUseMessaging.mockReturnValue(
        makeMessagingValue({
          timelines: {
            [CONV_ID]: {
              messages: [m1, m2],
              isLoadingInitial: false,
              isLoadingOlder: false,
              hasMoreOlder: false,
              error: null,
            },
          },
        }),
      );

      const { unmount } = render(<ChatTimeline conversationId={CONV_ID} peer={BOB} />);
      const logEl = screen.getByRole("log");
      expect(observeSpy).toHaveBeenCalledWith(logEl);

      let clientHeight = 600;
      Object.defineProperty(logEl, "scrollHeight", { configurable: true, get: () => 1200 });
      Object.defineProperty(logEl, "clientHeight", { configurable: true, get: () => clientHeight });

      // Near bottom: height shrinks -> jumps immediately to scrollHeight
      logEl.scrollTop = 600;
      fireEvent.scroll(logEl);
      clientHeight = 320;
      holder.cb?.([], {} as ResizeObserver);
      expect(logEl.scrollTop).toBe(1200);

      // Scrolled up: height shrinks -> does NOT move scrollTop
      logEl.scrollTop = 100;
      fireEvent.scroll(logEl);
      clientHeight = 250;
      holder.cb?.([], {} as ResizeObserver);
      expect(logEl.scrollTop).toBe(100);

      unmount();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = origRO;
    }
  });
});
