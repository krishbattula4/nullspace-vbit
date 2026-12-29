// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QRCode from "qrcode";
import { AppShell } from "../AppShell";
import * as AuthContextModule from "../lib/AuthContext";
import type { AuthContextValue } from "../lib/AuthContext";
import { ThemeProvider } from "../lib/ThemeContext";
import * as useMessagingModule from "../messaging/useMessaging";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { ChatPage } from "../pages/ChatPage";
import { ShareIdDialog } from "./ShareIdDialog";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,INVITEQR"),
  },
}));

const ALICE = {
  user_id: "11111111-1111-4111-8111-111111111111",
  username: "alice_dev",
  display_name: "Alice Dev",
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

describe("ShareIdDialog and Share my ID entry points", () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    }
    if (originalExecCommand) {
      Object.defineProperty(document, "execCommand", originalExecCommand);
    } else {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it("renders @username, invite link, QR code, and labeled modal dialog", async () => {
    const onClose = vi.fn();
    const expectedUrl = `${window.location.origin}/invite/alice_dev`;

    render(<ShareIdDialog username="alice_dev" open onClose={onClose} />);

    const dialog = screen.getByRole("dialog", { name: "Share my ID" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByTestId("share-id-username")).toHaveTextContent("@alice_dev");
    expect(screen.getByTestId("share-id-url")).toHaveTextContent(expectedUrl);

    expect(QRCode.toDataURL).toHaveBeenCalledWith(expectedUrl, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 200,
    });

    const img = await waitFor(() =>
      screen.getByRole("img", { name: "Invite QR code for @alice_dev" }),
    );
    expect(img).toHaveAttribute("src", "data:image/png;base64,INVITEQR");
  });

  it("copies invite link with Copied feedback when clipboard API succeeds", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(<ShareIdDialog username="alice_dev" open onClose={vi.fn()} />);

    const expectedUrl = `${window.location.origin}/invite/alice_dev`;
    await user.click(screen.getByRole("button", { name: "Copy link" }));

    expect(writeText).toHaveBeenCalledWith(expectedUrl);
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("falls back to execCommand when clipboard API is unavailable, and shows manual input when both fail", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });

    const { rerender } = render(<ShareIdDialog username="alice_dev" open onClose={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Copy link" }));
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();

    rerender(<ShareIdDialog username="alice_dev" open={false} onClose={vi.fn()} />);
    execCommand.mockReturnValue(false);
    rerender(<ShareIdDialog username="alice_dev" open onClose={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Copy link" }));
    const manualInput = await screen.findByLabelText(/Copy this link manually/i);
    expect(manualInput).toHaveValue(`${window.location.origin}/invite/alice_dev`);
  });

  it("closes on Escape key, close button, and backdrop click", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<ShareIdDialog username="alice_dev" open onClose={onClose} />);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);

    const backdrop = screen.getByRole("dialog", { name: "Share my ID" }).parentElement!;
    fireEvent.mouseDown(backdrop);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("opens Share my ID from the AppShell header button and empty chat screen", async () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(makeMessagingValue());
    const user = userEvent.setup();

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={["/chat"]}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/chat" element={<ChatPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ThemeProvider>,
    );

    const headerBtn = within(screen.getByRole("banner")).getByRole("button", {
      name: "Share my ID",
    });
    expect(headerBtn).toHaveTextContent("alice_dev");

    await user.click(headerBtn);
    expect(screen.getByRole("dialog", { name: "Share my ID" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Share my ID" })).not.toBeInTheDocument();

    const emptySidebarBtn = within(screen.getByLabelText("Conversations")).getByRole("button", {
      name: "Share my ID",
    });
    await user.click(emptySidebarBtn);
    expect(screen.getByRole("dialog", { name: "Share my ID" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Share my ID" })).not.toBeInTheDocument();

    const welcomeBtn = within(
      screen.getByRole("heading", { name: "Select a conversation" }).parentElement!,
    ).getByRole("button", { name: "Share my ID" });
    await user.click(welcomeBtn);
    expect(screen.getByRole("dialog", { name: "Share my ID" })).toBeInTheDocument();
  });
});
