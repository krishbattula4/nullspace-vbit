// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useRoutes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeMessagePayload } from "../crypto/messagePayload";
import { AuthProvider } from "../lib/AuthContext";
import * as authModule from "../lib/auth";
import { routes } from "../router";
import { AuditPage } from "./AuditPage";
import type { AuditResponse } from "./auditTypes";

const mockUseMessaging = vi.fn();

vi.mock("../messaging/useMessaging", () => ({
  useMessaging: () => mockUseMessaging(),
}));

const SAMPLE_HEX =
  "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20" +
  "2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40";

const FULL_AUDIT_FIXTURE: AuditResponse = {
  user: {
    user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    username: "alice_demo",
    display_name: "Alice Demo",
    created_at: "2026-12-01T10:00:00Z",
  },
  identity: {
    identity_key: "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF",
    registration_id: 4321,
  },
  prekeys: {
    unused_one_time_count: 87,
    signed_prekey_id: 3,
    signed_prekey_created_at: "2026-12-01T10:00:05Z",
  },
  conversations: [
    {
      id: "11111111-2222-3333-4444-555555555555",
      peer_id: "22222222-3333-4444-5555-666666666666",
      peer_username: "bob_peer",
      created_at: "2026-12-01T10:01:00Z",
      message_count: 4,
      last_message_at: "2026-12-01T10:05:00Z",
    },
  ],
  messages: [
    {
      id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      conversation_id: "11111111-2222-3333-4444-555555555555",
      created_at: "2026-12-01T10:05:00Z",
      status: "DELIVERED",
      delivered_at: "2026-12-01T10:05:01Z",
      read_at: "2026-12-01T10:05:09Z",
      version_count: 2,
      ciphertext_bytes: 128,
      sender_is_me: true,
    },
  ],
  ciphertext_sample: {
    message_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    version_no: 2,
    ctype: 1,
    hex: SAMPLE_HEX,
    total_bytes: 128,
  },
  media: {
    media_count: 1,
    total_encrypted_bytes: 4096,
  },
  sessions: {
    active_sign_ins: 2,
  },
  fields_that_do_not_exist: [
    "plaintext",
    "private_keys",
    "file_keys",
    "plaintext_passwords",
  ],
  generated_at: "2026-12-01T10:06:00Z",
};

const EMPTY_AUDIT_FIXTURE: AuditResponse = {
  user: {
    user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    username: "fresh_user",
    display_name: "Fresh User",
    created_at: "2026-12-01T10:00:00Z",
  },
  identity: {
    identity_key: null,
    registration_id: null,
  },
  prekeys: {
    unused_one_time_count: 0,
    signed_prekey_id: null,
    signed_prekey_created_at: null,
  },
  conversations: [],
  messages: [],
  ciphertext_sample: null,
  media: {
    media_count: 0,
    total_encrypted_bytes: 0,
  },
  sessions: {
    active_sign_ins: 1,
  },
  fields_that_do_not_exist: [
    "plaintext",
    "private_keys",
    "file_keys",
    "plaintext_passwords",
  ],
  generated_at: "2026-12-01T10:06:00Z",
};

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function RoutesUnderTest() {
  const location = useLocation();
  const element = useRoutes(routes);
  return (
    <>
      <div data-testid="current-pathname" hidden>
        {location.pathname}
      </div>
      {element}
    </>
  );
}

describe("AuditPage", () => {
  beforeEach(() => {
    mockUseMessaging.mockImplementation(() => {
      throw new Error("useMessaging must be used within a MessagingProvider");
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    authModule.clearTokens();
  });

  it("renders title, all section headings, account, keys, conversation, message, grouped hex sample, and not-stored items", async () => {
    vi.spyOn(authModule, "authFetch").mockResolvedValue(jsonResponse(FULL_AUDIT_FIXTURE));

    render(<AuditPage />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "What the server knows about you" }),
    ).toBeInTheDocument();

    expect(screen.getByRole("heading", { name: "Your account" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your public keys" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your conversations" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your messages (latest 50)" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "What is actually stored" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "What does NOT exist on the server" }),
    ).toBeInTheDocument();

    expect(screen.getByText("alice_demo")).toBeInTheDocument();
    expect(screen.getByText("bob_peer")).toBeInTheDocument();
    const messagesTable = screen.getByRole("table", { name: "Your messages (latest 50)" });
    expect(within(messagesTable).getByText("You")).toBeInTheDocument();
    expect(within(messagesTable).getByText("128 bytes")).toBeInTheDocument();
    expect(within(messagesTable).getByText("2")).toBeInTheDocument();
    expect(within(messagesTable).getByText("Read")).toBeInTheDocument();

    // Grouped 4-byte (8 hex char) chunks
    expect(screen.getByText(/01020304 05060708 090a0b0c/)).toBeInTheDocument();
    expect(screen.getByText(/first 64 of 128 bytes/i)).toBeInTheDocument();

    expect(screen.getByText("Your message text")).toBeInTheDocument();
    expect(screen.getByText("Your private keys")).toBeInTheDocument();
    expect(screen.getByText("Your file encryption keys")).toBeInTheDocument();
    expect(screen.getByText("Your password in readable form")).toBeInTheDocument();
    expect(screen.getAllByText("Not stored")).toHaveLength(4);
  });

  it("renders server strings as plain text without injecting HTML", async () => {
    const xssFixture: AuditResponse = {
      ...FULL_AUDIT_FIXTURE,
      user: {
        ...FULL_AUDIT_FIXTURE.user,
        username: "<img src=x onerror=alert(1)>",
      },
    };
    vi.spyOn(authModule, "authFetch").mockResolvedValue(jsonResponse(xssFixture));

    render(<AuditPage />);

    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
  });

  it("renders friendly empty states for a newly registered account", async () => {
    vi.spyOn(authModule, "authFetch").mockResolvedValue(jsonResponse(EMPTY_AUDIT_FIXTURE));

    render(<AuditPage />);

    expect(
      await screen.findByText("No conversations yet. Start a chat and come back."),
    ).toBeInTheDocument();
    expect(screen.getByText("No messages yet.")).toBeInTheDocument();
    expect(screen.getByText("Not published yet")).toBeInTheDocument();
  });

  it("shows error state on fetch failure and recovers on Try again", async () => {
    const user = userEvent.setup();
    const fetchSpy = vi
      .spyOn(authModule, "authFetch")
      .mockRejectedValueOnce(new TypeError("Network error"))
      .mockResolvedValueOnce(jsonResponse(FULL_AUDIT_FIXTURE));

    render(<AuditPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load the privacy audit/i);
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("alice_demo")).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("shows countdown on 429 Retry-After and re-enables Try again at 0", async () => {
    vi.useFakeTimers();
    vi.spyOn(authModule, "authFetch").mockResolvedValue(
      jsonResponse({ detail: "rate_limited" }, 429, { "Retry-After": "3" }),
    );

    render(<AuditPage />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("alert")).toHaveTextContent("Too many requests, try again in 3 seconds");
    const retryBtn = screen.getByRole("button", { name: "Try again" });
    expect(retryBtn).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Too many requests, try again in 2 seconds");
    expect(retryBtn).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Too many requests, try again in 1 seconds");
    expect(retryBtn).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(retryBtn).toBeEnabled();
  });

  it("shows the error state when JSON is malformed or required fields are missing", async () => {
    vi.spyOn(authModule, "authFetch").mockResolvedValue(
      jsonResponse({ user: { username: "only_partial" } }),
    );

    render(<AuditPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load the privacy audit/i);
  });

  it("copies the full ungrouped hex string on Copy sample and shows Copied", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    vi.spyOn(authModule, "authFetch").mockResolvedValue(jsonResponse(FULL_AUDIT_FIXTURE));

    render(<AuditPage />);

    const copyBtn = await screen.findByRole("button", { name: "Copy sample" });
    await user.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(SAMPLE_HEX);
    });
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("shows local device plaintext comparison when useMessaging has a matching TEXT message", async () => {
    vi.spyOn(authModule, "authFetch").mockImplementation(async () =>
      jsonResponse(FULL_AUDIT_FIXTURE),
    );
    mockUseMessaging.mockReturnValue({
      status: "ready",
      keysStatus: "ok",
      session: {
        messageStore: {
          getMessage: vi.fn().mockResolvedValue({
            id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            conversationId: "11111111-2222-3333-4444-555555555555",
            senderId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            createdAt: "2026-12-01T10:05:00Z",
            status: "READ",
            currentVersion: 2,
          }),
          getVersions: vi.fn().mockResolvedValue([
            {
              messageId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
              versionNo: 2,
              plaintext: encodeMessagePayload({ type: "TEXT", text: "Meet at the library at 5pm" }),
              action: "EDIT",
              createdAt: "2026-12-01T10:05:00Z",
            },
          ]),
        },
      },
    });

    render(<AuditPage />);

    expect(await screen.findByText("On your device it reads:")).toBeInTheDocument();
    expect(screen.getByText("Meet at the library at 5pm")).toBeInTheDocument();
    expect(screen.getByText("On the server it is:")).toBeInTheDocument();

    // Without a session, nothing extra is rendered
    cleanup();
    mockUseMessaging.mockReturnValue({ status: "idle", keysStatus: "idle", session: null });
    render(<AuditPage />);
    expect(await screen.findByText(/01020304 05060708/)).toBeInTheDocument();
    expect(screen.queryByText("On your device it reads:")).not.toBeInTheDocument();
  });

  it("redirects /audit to /login when logged out and shows Privacy audit nav link when logged in", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return jsonResponse({ status: "ok", db: "ok" });
      }
      if (url.endsWith("/auth/refresh")) {
        return jsonResponse({
          access_token: "acc-1",
          refresh_token: "ref-2",
          token_type: "bearer",
          expires_in: 900,
        });
      }
      if (url.endsWith("/auth/me")) {
        return jsonResponse({
          user_id: FULL_AUDIT_FIXTURE.user.user_id,
          username: "alice_demo",
          display_name: "Alice Demo",
          created_at: "2026-12-01T10:00:00Z",
        });
      }
      if (url.endsWith("/me/audit")) {
        return jsonResponse(FULL_AUDIT_FIXTURE);
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. Logged out -> /audit redirects to /login
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/audit"]}>
          <RoutesUnderTest />
        </MemoryRouter>
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("current-pathname")).toHaveTextContent("/login");
    });
    expect(screen.queryByRole("link", { name: "Privacy audit" })).not.toBeInTheDocument();

    // 2. Logged in -> /audit renders AuditPage and shows "Privacy audit" link
    cleanup();
    sessionStorage.setItem(authModule.REFRESH_TOKEN_STORAGE_KEY, "initial-refresh");
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={["/audit"]}>
          <RoutesUnderTest />
        </MemoryRouter>
      </AuthProvider>,
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "What the server knows about you" }),
    ).toBeInTheDocument();
    const auditLink = screen.getByRole("link", { name: "Privacy audit" });
    expect(auditLink).toHaveAttribute("href", "/audit");
  });

  it("keeps audit.css free of prefers-color-scheme: dark while using theme tokens and rendering in dark theme", async () => {
    const cssText = readFileSync(resolve(__dirname, "audit.css"), "utf8");
    expect(cssText).not.toMatch(/prefers-color-scheme\s*:\s*dark/i);
    expect(cssText).toContain("--audit-card-bg: var(--surface);");
    expect(cssText).toContain("--audit-compare-local-bg: var(--green-surface);");
    expect(cssText).toContain("--audit-badge-bg: var(--error-bg);");

    vi.spyOn(authModule, "authFetch").mockImplementation(async () =>
      jsonResponse(FULL_AUDIT_FIXTURE),
    );
    document.documentElement.setAttribute("data-theme", "dark");
    render(<AuditPage />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "What the server knows about you" }),
    ).toBeInTheDocument();
    expect(screen.getByText("alice_demo")).toBeInTheDocument();
    document.documentElement.removeAttribute("data-theme");
  });

  it("treats timezone-naive server timestamps as UTC across every audit field while preserving Z timestamps", async () => {
    const naiveFixture: AuditResponse = {
      ...FULL_AUDIT_FIXTURE,
      user: {
        ...FULL_AUDIT_FIXTURE.user,
        created_at: "2026-12-19T06:30:55",
      },
      prekeys: {
        ...FULL_AUDIT_FIXTURE.prekeys,
        signed_prekey_created_at: "2026-12-19T06:31:10.864054",
      },
      conversations: [
        {
          ...FULL_AUDIT_FIXTURE.conversations[0],
          created_at: "2026-12-19T06:32:00",
          last_message_at: "2026-12-19T06:33:05.123456",
        },
      ],
      messages: [
        {
          ...FULL_AUDIT_FIXTURE.messages[0],
          created_at: "2026-12-19T06:34:15.500000",
        },
      ],
      generated_at: "2026-12-19T06:35:00Z",
    };

    vi.spyOn(authModule, "authFetch").mockImplementation(async () => jsonResponse(naiveFixture));
    render(<AuditPage />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "What the server knows about you" }),
    ).toBeInTheDocument();

    const expectedJoined = new Date(Date.UTC(2026, 11, 19, 6, 30, 55)).toLocaleString();
    const expectedSignedPrekey = new Date(Date.UTC(2026, 11, 19, 6, 31, 10, 864)).toLocaleString();
    const expectedConvCreated = new Date(Date.UTC(2026, 11, 19, 6, 32, 0)).toLocaleString();
    const expectedLastActivity = new Date(Date.UTC(2026, 11, 19, 6, 33, 5, 123)).toLocaleString();
    const expectedMsgTime = new Date(Date.UTC(2026, 11, 19, 6, 34, 15, 500)).toLocaleString();
    const expectedGenerated = new Date(Date.UTC(2026, 11, 19, 6, 35, 0)).toLocaleString();

    expect(screen.getByText(expectedJoined)).toBeInTheDocument();
    expect(screen.getByText(`#3 (${expectedSignedPrekey})`)).toBeInTheDocument();
    expect(screen.getByText(expectedConvCreated)).toBeInTheDocument();
    expect(screen.getByText(expectedLastActivity)).toBeInTheDocument();
    expect(screen.getByText(expectedMsgTime)).toBeInTheDocument();
    expect(screen.getByText(`Snapshot generated: ${expectedGenerated}`)).toBeInTheDocument();
  });
});
