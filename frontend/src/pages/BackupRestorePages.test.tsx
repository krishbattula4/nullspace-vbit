// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import * as keyBackupModule from "../crypto/keyBackup";
import { BackupError } from "../crypto/keyBackup";
import * as AuthContextModule from "../lib/AuthContext";
import type { AuthContextValue } from "../lib/AuthContext";
import {
  KEYS_BACKED_UP_STORAGE_KEY,
  LAST_BACKUP_AT_STORAGE_KEY,
} from "../lib/backupState";
import * as useMessagingModule from "../messaging/useMessaging";
import type { MessagingContextValue } from "../messaging/useMessaging";
import { ConversationList } from "../components/ConversationList";
import { BackupPage } from "./BackupPage";
import { ChatPage } from "./ChatPage";
import { RestorePage } from "./RestorePage";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";

function makeAuthValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
    user: {
      user_id: ALICE_ID,
      username: "secret_alice",
      display_name: "Alice",
      created_at: "2026-12-01T00:00:00Z",
    },
    isLoading: false,
    isAuthenticated: true,
    isOffline: false,
    authEndReason: "none",
    storageKind: "local",
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    retryConnection: vi.fn(),
    ...overrides,
  };
}

function makeMessagingValue(overrides: Partial<MessagingContextValue> = {}): MessagingContextValue {
  return {
    status: "ready",
    session: {
      userId: ALICE_ID,
      signalStore: {
        getIdentityKeyPair: vi.fn().mockResolvedValue(undefined),
      },
      messageStore: {},
      verificationStore: {},
    } as unknown as MessagingContextValue["session"],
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
    sendMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "m-1" }),
    retryMessage: vi.fn().mockReturnValue({ ok: true, clientMsgId: "m-1" }),
    markPeerVerified: vi.fn().mockResolvedValue(undefined),
    continueWithNewKey: vi.fn().mockResolvedValue({ ok: true, clientMsgId: "m-1" }),
    setDraft: vi.fn(),
    markConversationRead: vi.fn(),
    reloadSession: vi.fn(),
    ...overrides,
  };
}

describe("Backup & Restore UI", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:mock-backup"),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("BackupPage validates passphrase, prevents double submit, records boolean flag without username, and displays last backup date", async () => {
    let resolveBackup!: (val: Awaited<ReturnType<typeof keyBackupModule.createBackup>>) => void;
    const createSpy = vi.spyOn(keyBackupModule, "createBackup").mockImplementation(
      () =>
        new Promise((res) => {
          resolveBackup = res;
        }),
    );
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(makeMessagingValue());

    render(
      <MemoryRouter initialEntries={["/backup"]}>
        <BackupPage />
      </MemoryRouter>,
    );

    expect(
      screen.getByText("A backup is a snapshot. Make a new one after long conversations."),
    ).toBeInTheDocument();

    const passInput = screen.getByLabelText("Passphrase");
    const confirmInput = screen.getByLabelText("Confirm passphrase");
    const downloadBtn = screen.getByRole("button", { name: "Download backup" });

    fireEvent.change(passInput, { target: { value: "short" } });
    fireEvent.change(confirmInput, { target: { value: "short" } });
    fireEvent.click(downloadBtn);
    expect(screen.getByRole("alert")).toHaveTextContent(/at least 12 characters/i);
    expect(createSpy).not.toHaveBeenCalled();

    fireEvent.change(passInput, { target: { value: "correct-horse-battery-staple" } });
    fireEvent.change(confirmInput, { target: { value: "correct-horse-battery-staple" } });

    fireEvent.click(downloadBtn);
    // Immediate double-submit attempt while in flight must be ignored.
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("button", { name: /Creating backup/i })).toBeDisabled();

    resolveBackup({
      bytes: new Uint8Array([1, 2, 3]),
      blob: new Blob(["{}"]),
      filename: "nullspace-backup-2026-12-19.json",
      exportedAt: "2026-12-19T12:00:00.000Z",
      counts: { conversations: 1, messages: 2, sessions: 1, trustRecords: 1 },
    });

    const successEl = await screen.findByText("Your encrypted backup file has been downloaded.");
    expect(successEl).toHaveFocus();
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(KEYS_BACKED_UP_STORAGE_KEY)).toBe("1");
    expect(localStorage.getItem(LAST_BACKUP_AT_STORAGE_KEY)).toBe("2026-12-19T12:00:00.000Z");
    expect(screen.getByText(/Last backup: this device,/i)).toBeInTheDocument();

    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      expect(localStorage.getItem(k)).not.toContain("secret_alice");
    }
  });

  it("ChatPage missingLocalKeys banner sits outside .chat-main-pane so mobile list and conversation views both show Restore from backup", () => {
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({ keysStatus: "missing_local_keys" }),
    );

    const { unmount } = render(
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route path="/chat" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const restoreLinks = screen.getAllByRole("link", { name: "Restore from backup" });
    expect(restoreLinks).toHaveLength(1);
    expect(restoreLinks[0]).toHaveAttribute("href", "/restore");

    const banner = screen.getByRole("alert");
    expect(banner.parentElement).toHaveClass("chat-shell");
    expect(banner.closest(".chat-main-pane")).toBeNull();
    expect(banner).toHaveClass("chat-security-banner-missing-keys");
    unmount();

    // Also present when a conversation is active (/chat/:conversationId).
    render(
      <MemoryRouter initialEntries={["/chat/conv-1"]}>
        <Routes>
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const activeBanner = screen.getByRole("alert");
    expect(activeBanner.parentElement).toHaveClass("chat-shell");
    expect(activeBanner.closest(".chat-main-pane")).toBeNull();
    expect(screen.getByRole("link", { name: "Restore from backup" })).toHaveAttribute(
      "href",
      "/restore",
    );
  });

  it("RestorePage refuses existing local keys, surfaces wrong passphrase error, and succeeds with focus + reloadSession", async () => {
    const reloadSession = vi.fn();

    // 1. Existing local keys present -> refuses restore.
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({
        keysStatus: "ok",
        session: {
          userId: ALICE_ID,
          signalStore: {
            getIdentityKeyPair: vi.fn().mockResolvedValue({
              pubKey: new ArrayBuffer(33),
              privKey: new ArrayBuffer(32),
            }),
          },
        } as unknown as MessagingContextValue["session"],
      }),
    );

    const { unmount } = render(
      <MemoryRouter initialEntries={["/restore"]}>
        <RestorePage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("This browser already has your keys.")).toBeInTheDocument();
    unmount();

    // 2. Missing local keys -> wrong passphrase error, then success.
    vi.spyOn(useMessagingModule, "useMessaging").mockReturnValue(
      makeMessagingValue({
        keysStatus: "missing_local_keys",
        session: null,
        reloadSession,
      }),
    );

    const restoreSpy = vi
      .spyOn(keyBackupModule, "restoreBackup")
      .mockRejectedValueOnce(
        new BackupError("wrong_passphrase_or_corrupted", "Wrong passphrase or damaged file."),
      )
      .mockResolvedValueOnce({
        exportedAt: "2026-12-19T12:00:00.000Z",
        counts: { messages: 2, sessions: 1, trustRecords: 1 },
        publishResult: { status: "ok", published: false },
      });

    render(
      <MemoryRouter initialEntries={["/restore"]}>
        <RestorePage />
      </MemoryRouter>,
    );

    const fileInput = screen.getByLabelText("Backup file");
    const mockFile = new File(['{"format":"nullspace-backup"}'], "backup.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [mockFile] } });
    fireEvent.change(screen.getByLabelText("Passphrase"), {
      target: { value: "wrong-passphrase-1234" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    const errEl = await screen.findByRole("alert");
    expect(errEl).toHaveTextContent("Wrong passphrase or damaged file.");
    expect(errEl).toHaveFocus();
    expect(reloadSession).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Passphrase"), {
      target: { value: "correct-horse-battery-staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    const successHeading = await screen.findByRole("heading", {
      name: "Your keys and messages are back",
    });
    expect(successHeading).toHaveFocus();
    expect(screen.getByRole("link", { name: "Go to chat" })).toHaveAttribute("href", "/chat");
    expect(reloadSession).toHaveBeenCalledTimes(1);
    expect(restoreSpy).toHaveBeenCalledTimes(2);
  });

  it("ConversationList hides backup reminder with no conversations, shows it once a conversation exists, dismisses for session, and hides once backed up", () => {
    const sampleConversation = {
      id: "conv-1",
      peer: {
        user_id: "22222222-2222-4222-8222-222222222222",
        username: "bob",
        display_name: "Bob",
        created_at: "2026-12-19T06:30:55Z",
      },
      createdAt: "2026-12-19T06:30:55Z",
      lastMessageAt: null,
      unreadCount: 0,
    };

    const messagingSpy = vi
      .spyOn(useMessagingModule, "useMessaging")
      .mockReturnValue(makeMessagingValue({ keysStatus: "ok", conversations: [] }));

    // Brand-new account with 0 conversations -> reminder is hidden.
    const { unmount: unmountEmpty } = render(
      <MemoryRouter initialEntries={["/chat"]}>
        <ConversationList />
      </MemoryRouter>,
    );
    expect(
      screen.queryByText(/Back up your keys so you never lose your messages/i),
    ).not.toBeInTheDocument();
    unmountEmpty();

    // Once at least one conversation exists -> reminder appears.
    messagingSpy.mockReturnValue(
      makeMessagingValue({ keysStatus: "ok", conversations: [sampleConversation] }),
    );
    const { unmount } = render(
      <MemoryRouter initialEntries={["/chat"]}>
        <ConversationList />
      </MemoryRouter>,
    );

    expect(
      screen.getByText(/Back up your keys so you never lose your messages/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back up now" })).toHaveAttribute("href", "/backup");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss backup reminder" }));
    expect(
      screen.queryByText(/Back up your keys so you never lose your messages/i),
    ).not.toBeInTheDocument();

    unmount();

    // Still hidden in same session.
    const { unmount: unmount2 } = render(
      <MemoryRouter initialEntries={["/chat"]}>
        <ConversationList />
      </MemoryRouter>,
    );
    expect(
      screen.queryByText(/Back up your keys so you never lose your messages/i),
    ).not.toBeInTheDocument();
    unmount2();

    // New session with backup flag set -> hidden permanently.
    sessionStorage.clear();
    localStorage.setItem(KEYS_BACKED_UP_STORAGE_KEY, "1");
    render(
      <MemoryRouter initialEntries={["/chat"]}>
        <ConversationList />
      </MemoryRouter>,
    );
    expect(
      screen.queryByText(/Back up your keys so you never lose your messages/i),
    ).not.toBeInTheDocument();
  });
});
