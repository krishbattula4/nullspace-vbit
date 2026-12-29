// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useRoutes } from "react-router-dom";
import * as AuthContextModule from "./lib/AuthContext";
import { AuthProvider, type AuthContextValue } from "./lib/AuthContext";
import { clearTokens, REFRESH_TOKEN_STORAGE_KEY } from "./lib/auth";
import {
  clearSessionRedirectState,
  markSessionExpired,
  readStoredReturnDestination,
  SESSION_EXPIRED_MESSAGE,
} from "./lib/authRedirect";
import { MessagingProvider } from "./messaging/MessagingProvider";
import type { MessagingApi } from "./messaging/transport";
import type {
  WsClient,
  WsConnectionStatus,
  WsEventHandler,
  WsEventName,
} from "./lib/wsClient";
import { GuestOnlyRoute } from "./GuestOnlyRoute";
import { SLOW_LOADING_MESSAGE } from "./lib/useSlowLoadingMessage";
import { routes } from "./router";

const TEST_USER = {
  user_id: "11111111-1111-4111-8111-111111111111",
  username: "alice",
  display_name: "Alice",
  created_at: "2026-12-19T06:30:55Z",
};

const MINIMAL_AUDIT = {
  user: TEST_USER,
  identity: { identity_key: null, registration_id: null },
  prekeys: { unused_one_time_count: 0, signed_prekey_id: null, signed_prekey_created_at: null },
  conversations: [],
  messages: [],
  ciphertext_sample: null,
  media: { media_count: 0, total_encrypted_bytes: 0 },
  sessions: { active_sign_ins: 1 },
  fields_that_do_not_exist: ["plaintext", "private_keys", "file_keys", "plaintext_passwords"],
  generated_at: "2026-12-19T06:35:00Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeAuthValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
    user: null,
    isLoading: false,
    isAuthenticated: false,
    isOffline: false,
    authEndReason: "none",
    storageKind: null,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    retryConnection: vi.fn(),
    ...overrides,
  };
}

function createStubWsClient(): WsClient {
  const listeners = new Map<WsEventName, Set<WsEventHandler<WsEventName>>>();
  return {
    connect: () => {},
    disconnect: () => {},
    dispose: () => {
      listeners.clear();
    },
    send: () => {},
    isAuthenticated: () => false,
    isDisposed: () => false,
    getStatus: (): WsConnectionStatus => "disconnected",
    getUserId: () => null,
    on: <K extends WsEventName>(event: K, handler: WsEventHandler<K>) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler as WsEventHandler<WsEventName>);
      return () => set?.delete(handler as WsEventHandler<WsEventName>);
    },
  };
}

const stubTransportApi: MessagingApi = {
  listConversations: async () => [],
  createConversation: async () => {
    throw new Error("Unexpected createConversation in GuestOnlyRoute test");
  },
  fetchMessages: async () => [],
};

function RoutesUnderTest() {
  const location = useLocation();
  const element = useRoutes(routes);
  return (
    <>
      <div data-testid="current-location" hidden>
        {location.pathname}
        {location.search}
      </div>
      {element}
    </>
  );
}

function renderRealRouter(initialEntries: string[]) {
  render(
    <AuthProvider>
      <MessagingProvider wsClientFactory={createStubWsClient} transportApi={stubTransportApi}>
        <MemoryRouter initialEntries={initialEntries}>
          <RoutesUnderTest />
        </MemoryRouter>
      </MessagingProvider>
    </AuthProvider>,
  );
  return {
    getLocation: () => screen.getByTestId("current-location").textContent ?? "",
  };
}

function stubAuthFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/health")) {
      return jsonResponse({ status: "ok", db: "ok" });
    }
    if (url.endsWith("/auth/login") || url.endsWith("/auth/refresh")) {
      return jsonResponse({
        access_token: "test-access",
        refresh_token: "test-refresh",
        token_type: "bearer",
        expires_in: 900,
      });
    }
    if (url.endsWith("/auth/register")) {
      return jsonResponse(TEST_USER, 201);
    }
    if (url.endsWith("/auth/me")) {
      return jsonResponse(TEST_USER);
    }
    if (url.includes("/users/search")) {
      return jsonResponse([
        {
          user_id: "22222222-2222-4222-8222-222222222222",
          username: "bob_123",
          display_name: "Bob Builder",
          created_at: "2026-12-19T06:30:55Z",
        },
      ]);
    }
    if (url.endsWith("/me/audit")) {
      return jsonResponse(MINIMAL_AUDIT);
    }
    if (url.endsWith("/conversations")) {
      return jsonResponse([]);
    }
    if (url.includes("/keys/bundle")) {
      return jsonResponse({ ok: true, identity_changed: false, prekey_count: 100 });
    }
    if (url.includes("/keys/")) {
      return jsonResponse({ unused_one_time_count: 100, signed_prekey_id: 1 });
    }
    return jsonResponse({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderRoutes(initialPath: "/login" | "/register") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route element={<GuestOnlyRoute />}>
          <Route path="/login" element={<h1>Login form</h1>} />
          <Route path="/register" element={<h1>Register form</h1>} />
        </Route>
        <Route path="/chat" element={<h1>Chat home</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  clearTokens();
  clearSessionRedirectState();
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearTokens();
  clearSessionRedirectState();
  sessionStorage.clear();
  localStorage.clear();
});

describe("GuestOnlyRoute", () => {
  it("redirects signed-in users from /login to /chat without showing the form", () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(
      makeAuthValue({
        isAuthenticated: true,
        user: TEST_USER,
      }),
    );

    renderRoutes("/login");

    expect(screen.getByRole("heading", { name: "Chat home" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Login form" })).not.toBeInTheDocument();
  });

  it("redirects signed-in users from /register to /chat without showing the form", () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(
      makeAuthValue({
        isAuthenticated: true,
        user: TEST_USER,
      }),
    );

    renderRoutes("/register");

    expect(screen.getByRole("heading", { name: "Chat home" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Register form" })).not.toBeInTheDocument();
  });

  it("renders /login and /register normally for signed-out users", () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());

    const { unmount } = renderRoutes("/login");
    expect(screen.getByRole("heading", { name: "Login form" })).toBeInTheDocument();
    unmount();

    renderRoutes("/register");
    expect(screen.getByRole("heading", { name: "Register form" })).toBeInTheDocument();
  });

  it("waits for auth loading to finish before redirecting or showing the form", () => {
    const authSpy = vi
      .spyOn(AuthContextModule, "useAuth")
      .mockReturnValue(makeAuthValue({ isLoading: true }));

    const { rerender } = renderRoutes("/login");
    expect(screen.getByRole("status")).toHaveTextContent(SLOW_LOADING_MESSAGE);
    expect(screen.queryByRole("heading", { name: "Login form" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Chat home" })).not.toBeInTheDocument();

    authSpy.mockReturnValue(
      makeAuthValue({
        isLoading: false,
        isAuthenticated: true,
        user: TEST_USER,
      }),
    );

    rerender(
      <MemoryRouter initialEntries={["/login"]}>
        <Routes>
          <Route element={<GuestOnlyRoute />}>
            <Route path="/login" element={<h1>Login form</h1>} />
            <Route path="/register" element={<h1>Register form</h1>} />
          </Route>
          <Route path="/chat" element={<h1>Chat home</h1>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { name: "Chat home" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Login form" })).not.toBeInTheDocument();
  });

  describe("Real router return-to-page flows", () => {
    it("1. signed out at /audit -> redirected to /login -> after login lands on /audit (not /chat)", async () => {
      stubAuthFetch();
      const user = userEvent.setup();
      const { getLocation } = renderRealRouter(["/audit"]);

      const usernameInput = await screen.findByLabelText("Username");
      expect(getLocation()).toBe("/login");

      await user.type(usernameInput, "alice");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getLocation()).toBe("/audit");
      });
      expect(
        await screen.findByRole("heading", { level: 1, name: "What the server knows about you" }),
      ).toBeInTheDocument();
    });

    it("2. signed out at nested path + query /chat/abc/verify?x=1 -> /login -> after login lands on /chat/abc/verify?x=1", async () => {
      stubAuthFetch();
      const user = userEvent.setup();
      const { getLocation } = renderRealRouter(["/chat/abc/verify?x=1"]);

      const usernameInput = await screen.findByLabelText("Username");
      expect(getLocation()).toBe("/login");

      await user.type(usernameInput, "alice");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getLocation()).toBe("/chat/abc/verify?x=1");
      });
    });

    it("3. session-expired return on /backup -> /login shows expiry message -> after re-login lands on /backup", async () => {
      stubAuthFetch();
      markSessionExpired("/backup");
      const user = userEvent.setup();
      const { getLocation } = renderRealRouter(["/login"]);

      const usernameInput = await screen.findByLabelText("Username");
      expect(getLocation()).toBe("/login");
      expect(screen.getByText(SESSION_EXPIRED_MESSAGE)).toBeInTheDocument();

      await user.type(usernameInput, "alice");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getLocation()).toBe("/backup");
      });
    });

    it("4. already signed in opening /login and /register lands on /chat", async () => {
      stubAuthFetch();
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "existing-refresh");

      const first = renderRealRouter(["/login"]);
      await waitFor(() => {
        expect(first.getLocation()).toBe("/chat");
      });
      expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();

      cleanup();
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "existing-refresh");
      const second = renderRealRouter(["/register"]);
      await waitFor(() => {
        expect(second.getLocation()).toBe("/chat");
      });
      expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
    });

    it("5. invite after login lands on /invite/bob_123 and clears stored return destination", async () => {
      stubAuthFetch();
      const user = userEvent.setup();
      const { getLocation } = renderRealRouter(["/invite/bob_123"]);

      const usernameInput = await screen.findByLabelText("Username");
      expect(getLocation()).toBe("/login");

      await user.type(usernameInput, "alice");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getLocation()).toBe("/invite/bob_123");
      });
      expect(
        await screen.findByRole("heading", { name: "Start a chat with @bob_123?" }),
      ).toBeInTheDocument();
      expect(readStoredReturnDestination()).toBeNull();
    });

    it("6. invite survives Login -> Create your account -> Register -> reload -> Register", async () => {
      stubAuthFetch();
      const user = userEvent.setup();
      const first = renderRealRouter(["/invite/bob_123"]);

      await screen.findByLabelText("Username");
      expect(first.getLocation()).toBe("/login");

      await user.click(screen.getByRole("link", { name: /Create your account/i }));
      await waitFor(() => {
        expect(first.getLocation()).toBe("/register");
      });
      expect(readStoredReturnDestination()).toBe("/invite/bob_123");

      // Simulate full page reload on /register (no router state, only sessionStorage).
      cleanup();
      const reloaded = renderRealRouter(["/register"]);
      const regUsername = await screen.findByLabelText("Username");
      await user.type(regUsername, "alice_new");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.type(screen.getByLabelText("Confirm password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Create account" }));

      await waitFor(() => {
        expect(reloaded.getLocation()).toBe("/invite/bob_123");
      });
      expect(
        await screen.findByRole("heading", { name: "Start a chat with @bob_123?" }),
      ).toBeInTheDocument();
      expect(readStoredReturnDestination()).toBeNull();
    });

    it("7. hostile return value (?next=//evil.com) is ignored after login and register", async () => {
      stubAuthFetch();
      const user = userEvent.setup();

      const first = renderRealRouter(["/login?next=//evil.com"]);
      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Log in" }));
      await waitFor(() => {
        expect(first.getLocation()).toBe("/chat");
      });

      cleanup();
      clearTokens();
      clearSessionRedirectState();
      const second = renderRealRouter(["/login?next=//evil.com"]);
      await screen.findByLabelText("Username");
      await user.click(screen.getByRole("link", { name: /Create your account/i }));
      await waitFor(() => {
        expect(second.getLocation()).toBe("/register");
      });
      await user.type(screen.getByLabelText("Username"), "alice_new");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.type(screen.getByLabelText("Confirm password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Create account" }));
      await waitFor(() => {
        expect(second.getLocation()).toBe("/chat");
      });
    });
  });
});
