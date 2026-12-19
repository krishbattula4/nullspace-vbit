// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createContext, useContext, useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import * as keyPublisherModule from "../crypto/keyPublisher";
import { clearTokens } from "../lib/auth";
import * as AuthContextModule from "../lib/AuthContext";
import { AuthProvider, useAuth, type AuthContextValue } from "../lib/AuthContext";
import {
  HAS_VISITED_STORAGE_KEY,
  INTRO_DURATION_MS,
  INTRO_FADE_OUT_START_MS,
  INTRO_REDUCED_DURATION_MS,
  INTRO_SEEN_SESSION_KEY,
} from "../lib/introState";
import {
  SLOW_LOADING_HINT_MS,
  SLOW_LOADING_MESSAGE,
  VERY_SLOW_LOADING_HINT_MS,
  VERY_SLOW_LOADING_MESSAGE,
} from "../lib/useSlowLoadingMessage";
import { ThemeProvider } from "../lib/ThemeContext";
import type { WsClient, WsConnectionStatus, WsEventHandler, WsEventName } from "../lib/wsClient";
import { MessagingProvider } from "../messaging/MessagingProvider";
import type { MessagingApi } from "../messaging/transport";
import { routes } from "../router";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubMatchMedia(reducedMotion: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  );
}

function createStubWsClient(): WsClient {
  const listeners = new Map<WsEventName, Set<WsEventHandler<WsEventName>>>();
  return {
    connect: () => {},
    disconnect: () => {},
    dispose: () => {},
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
    throw new Error("Unexpected createConversation in IntroPage test");
  },
  fetchMessages: async () => [],
};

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

const TestAuthContext = createContext<AuthContextValue>(makeAuthValue());

function renderMockedIntroRoutes(initialEntries: string[], initialAuth: AuthContextValue) {
  let updateAuth!: (next: AuthContextValue) => void;
  vi.spyOn(AuthContextModule, "useAuth").mockImplementation(() => useContext(TestAuthContext));
  const testRouter = createMemoryRouter(routes, { initialEntries });

  function Wrapper() {
    const [authState, setAuthState] = useState<AuthContextValue>(initialAuth);
    updateAuth = setAuthState;
    return (
      <TestAuthContext.Provider value={authState}>
        <ThemeProvider>
          <MessagingProvider wsClientFactory={createStubWsClient} transportApi={stubTransportApi}>
            <RouterProvider router={testRouter} />
          </MessagingProvider>
        </ThemeProvider>
      </TestAuthContext.Provider>
    );
  }

  const utils = render(<Wrapper />);
  return { testRouter, updateAuth, ...utils };
}

function renderWithRealAuthRoutes(initialEntries: string[]) {
  const testRouter = createMemoryRouter(routes, { initialEntries });
  const utils = render(
    <ThemeProvider>
      <AuthProvider>
        <MessagingProvider wsClientFactory={createStubWsClient} transportApi={stubTransportApi}>
          <RouterProvider router={testRouter} />
        </MessagingProvider>
      </AuthProvider>
    </ThemeProvider>,
  );
  return { testRouter, ...utils };
}

describe("IntroPage and visitor state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
    stubMatchMedia(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        return jsonResponse({ detail: "not_found" }, 404);
      }),
    );
    vi.spyOn(keyPublisherModule, "ensureKeysPublished").mockResolvedValue({
      status: "ok",
      published: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shows only logo and nullspace wordmark on /, then navigates with replace after 1.3s to /register for a new visitor", async () => {
    const { testRouter } = renderMockedIntroRoutes(["/"], makeAuthValue());

    const main = screen.getByRole("main", { name: "Nullspace" });
    expect(main).toHaveClass("intro-screen", "intro-animated");
    expect(screen.getByRole("img", { name: "Nullspace" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "nullspace" })).toBeInTheDocument();
    expect(screen.queryByRole("banner")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /skip/i })).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTRO_DURATION_MS - 1);
    });
    expect(testRouter.state.location.pathname).toBe("/");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(testRouter.state.location.pathname).toBe("/register");
    expect(testRouter.state.historyAction).toBe("REPLACE");
    expect(sessionStorage.getItem(INTRO_SEEN_SESSION_KEY)).toBe("1");
  });

  it("navigates to /login for a returning unauthenticated visitor and /chat for a logged-in user", async () => {
    localStorage.setItem(HAS_VISITED_STORAGE_KEY, "1");
    const returning = renderMockedIntroRoutes(["/"], makeAuthValue());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTRO_DURATION_MS);
    });
    expect(returning.testRouter.state.location.pathname).toBe("/login");

    cleanup();
    sessionStorage.clear();
    localStorage.clear();

    const authed = renderMockedIntroRoutes(
      ["/"],
      makeAuthValue({
        isAuthenticated: true,
        user: {
          user_id: "user-1",
          username: "alice",
          display_name: "Alice",
          created_at: "2026-12-01T00:00:00Z",
        },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTRO_DURATION_MS);
    });
    expect(authed.testRouter.state.location.pathname).toBe("/chat");
  });

  it("waits for AuthContext isLoading to settle before redirecting without flicker", async () => {
    const { testRouter, updateAuth } = renderMockedIntroRoutes(
      ["/"],
      makeAuthValue({ isLoading: true }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTRO_DURATION_MS + 500);
    });
    expect(testRouter.state.location.pathname).toBe("/");

    await act(async () => {
      updateAuth(
        makeAuthValue({
          isLoading: false,
          isAuthenticated: true,
          user: {
            user_id: "user-1",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-12-01T00:00:00Z",
          },
        }),
      );
    });
    expect(screen.getByRole("main", { name: "Nullspace" })).toHaveClass("intro-fading");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTRO_DURATION_MS - INTRO_FADE_OUT_START_MS);
    });
    expect(testRouter.state.location.pathname).toBe("/chat");
  });

  it("shows quiet slow-server lines at 4s and 15s and fades out normally once auth finishes", async () => {
    const { testRouter, updateAuth } = renderMockedIntroRoutes(
      ["/"],
      makeAuthValue({ isLoading: true }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SLOW_LOADING_HINT_MS - 1);
    });
    expect(screen.queryByText(SLOW_LOADING_MESSAGE)).not.toBeInTheDocument();
    expect(testRouter.state.location.pathname).toBe("/");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText(SLOW_LOADING_MESSAGE)).toBeInTheDocument();
    expect(testRouter.state.location.pathname).toBe("/");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VERY_SLOW_LOADING_HINT_MS - SLOW_LOADING_HINT_MS - 1);
    });
    expect(screen.getByText(SLOW_LOADING_MESSAGE)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText(VERY_SLOW_LOADING_MESSAGE)).toBeInTheDocument();
    expect(testRouter.state.location.pathname).toBe("/");

    await act(async () => {
      updateAuth(
        makeAuthValue({
          isLoading: false,
          isAuthenticated: true,
          user: {
            user_id: "user-1",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-12-01T00:00:00Z",
          },
        }),
      );
    });
    expect(screen.getByRole("main", { name: "Nullspace" })).toHaveClass("intro-fading");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTRO_DURATION_MS - INTRO_FADE_OUT_START_MS);
    });
    expect(testRouter.state.location.pathname).toBe("/chat");
  });

  it("does not register /spike when import.meta.env.DEV is false", async () => {
    vi.stubEnv("DEV", false);
    vi.resetModules();
    const prodRouterModule = await import("../router");
    const allPaths = prodRouterModule.routes.flatMap((r) => [
      r.path,
      ...(r.children ?? []).map((c) => c.path),
    ]);
    expect(allPaths).not.toContain("/spike");
    expect(allPaths).not.toContain("/verify-demo");
  });

  it("skips immediately on click, touch, or key press without trapping focus", async () => {
    const clickCase = renderMockedIntroRoutes(["/"], makeAuthValue());
    await act(async () => {
      fireEvent.click(screen.getByRole("main", { name: "Nullspace" }));
    });
    expect(clickCase.testRouter.state.location.pathname).toBe("/register");
    expect(clickCase.testRouter.state.historyAction).toBe("REPLACE");

    cleanup();
    sessionStorage.clear();

    const touchCase = renderMockedIntroRoutes(["/"], makeAuthValue());
    await act(async () => {
      fireEvent.touchStart(screen.getByRole("main", { name: "Nullspace" }));
    });
    expect(touchCase.testRouter.state.location.pathname).toBe("/register");

    cleanup();
    sessionStorage.clear();

    const keyCase = renderMockedIntroRoutes(["/"], makeAuthValue());
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter" });
    });
    expect(keyCase.testRouter.state.location.pathname).toBe("/register");

    cleanup();
    sessionStorage.clear();

    const tabCase = renderMockedIntroRoutes(["/"], makeAuthValue());
    await act(async () => {
      fireEvent.keyDown(window, { key: "Tab" });
    });
    expect(tabCase.testRouter.state.location.pathname).toBe("/register");
  });

  it("uses no animation class and shorter 500ms delay when prefers-reduced-motion is reduce", async () => {
    stubMatchMedia(true);
    const { testRouter } = renderMockedIntroRoutes(["/"], makeAuthValue());

    const main = screen.getByRole("main", { name: "Nullspace" });
    expect(main).toHaveClass("intro-screen");
    expect(main).not.toHaveClass("intro-animated");
    expect(main).not.toHaveClass("intro-fading");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTRO_REDUCED_DURATION_MS - 1);
    });
    expect(testRouter.state.location.pathname).toBe("/");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(testRouter.state.location.pathname).toBe("/register");
  });

  it("redirects immediately on a second visit to / in the same session with no intro", () => {
    sessionStorage.setItem(INTRO_SEEN_SESSION_KEY, "1");
    localStorage.setItem(HAS_VISITED_STORAGE_KEY, "1");
    const { testRouter } = renderMockedIntroRoutes(["/"], makeAuthValue());

    expect(testRouter.state.location.pathname).toBe("/login");
    expect(screen.queryByRole("main", { name: "Nullspace" })).not.toBeInTheDocument();
  });

  it("does not render the intro on deep links such as /login, /register, /chat/abc, and /audit", async () => {
    const loginView = renderMockedIntroRoutes(["/login"], makeAuthValue());
    expect(loginView.testRouter.state.location.pathname).toBe("/login");
    expect(screen.queryByRole("main", { name: "Nullspace" })).not.toBeInTheDocument();

    cleanup();

    const registerView = renderMockedIntroRoutes(["/register"], makeAuthValue());
    expect(registerView.testRouter.state.location.pathname).toBe("/register");
    expect(screen.queryByRole("main", { name: "Nullspace" })).not.toBeInTheDocument();

    cleanup();

    const chatView = renderMockedIntroRoutes(
      ["/chat/abc"],
      makeAuthValue({
        isAuthenticated: true,
        user: {
          user_id: "user-1",
          username: "alice",
          display_name: "Alice",
          created_at: "2026-12-01T00:00:00Z",
        },
      }),
    );
    expect(chatView.testRouter.state.location.pathname).toBe("/chat/abc");
    expect(screen.queryByRole("main", { name: "Nullspace" })).not.toBeInTheDocument();

    cleanup();

    const auditView = renderWithRealAuthRoutes(["/audit"]);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("main", { name: "Nullspace" })).not.toBeInTheDocument();
    expect(auditView.testRouter.state.location.pathname).toBe("/login");
  });

  it("sets the boolean localStorage flag after login and registration without storing any username", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/register")) {
          return jsonResponse(
            {
              user_id: "u-reg",
              username: "secret_alice",
              display_name: "Alice",
              created_at: "2026-12-01T00:00:00Z",
            },
            201,
          );
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "acc-1",
            refresh_token: "ref-1",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "u-reg",
            username: "secret_alice",
            display_name: "Alice",
            created_at: "2026-12-01T00:00:00Z",
          });
        }
        if (url.endsWith("/auth/logout")) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ detail: "not_found" }, 404);
      }),
    );

    function Harness() {
      const { login, register, logout } = useAuth();
      const [status, setStatus] = useState("idle");
      return (
        <div>
          <span data-testid="status">{status}</span>
          <button
            type="button"
            onClick={async () => {
              await register({ username: "secret_alice", password: "Valid-Pass#2026" });
              setStatus("registered");
            }}
          >
            Do Register
          </button>
          <button
            type="button"
            onClick={async () => {
              await login("secret_alice", "Valid-Pass#2026", false);
              setStatus("logged_in");
            }}
          >
            Do Login
          </button>
          <button
            type="button"
            onClick={async () => {
              await logout();
              setStatus("logged_out");
            }}
          >
            Do Logout
          </button>
        </div>
      );
    }

    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );

    expect(localStorage.getItem(HAS_VISITED_STORAGE_KEY)).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Do Register" }));
      await Promise.resolve();
    });
    expect(screen.getByTestId("status")).toHaveTextContent("registered");
    expect(localStorage.getItem(HAS_VISITED_STORAGE_KEY)).toBe("1");
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      expect(localStorage.getItem(key)).not.toContain("secret_alice");
    }

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Do Logout" }));
      await Promise.resolve();
    });
    expect(screen.getByTestId("status")).toHaveTextContent("logged_out");
    expect(localStorage.getItem(HAS_VISITED_STORAGE_KEY)).toBe("1");

    localStorage.removeItem(HAS_VISITED_STORAGE_KEY);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Do Login" }));
      await Promise.resolve();
    });
    expect(screen.getByTestId("status")).toHaveTextContent("logged_in");
    expect(localStorage.getItem(HAS_VISITED_STORAGE_KEY)).toBe("1");
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      expect(localStorage.getItem(key)).not.toContain("secret_alice");
    }
  });
});
