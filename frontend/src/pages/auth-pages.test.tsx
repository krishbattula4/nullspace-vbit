// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useRoutes } from "react-router-dom";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import * as keyPublisherModule from "../crypto/keyPublisher";
import { AuthProvider } from "../lib/AuthContext";
import { REFRESH_TOKEN_STORAGE_KEY, USER_ID_STORAGE_KEY, authFetch, clearTokens, getAccessToken } from "../lib/auth";
import {
  RETURN_TO_STORAGE_KEY,
  SESSION_EXPIRED_MESSAGE,
  SESSION_EXPIRED_STORAGE_KEY,
  markSessionExpired,
} from "../lib/authRedirect";
import {
  DRAFT_STORAGE_PREFIX,
  UNREAD_STORAGE_PREFIX,
  getDraftStorageKey,
} from "../lib/draftStore";
import { SPECIAL_CHARACTERS } from "../lib/passwordPolicy";
import { THEME_STORAGE_KEY } from "../lib/theme";
import type { WsClient, WsConnectionStatus, WsEventHandler, WsEventName } from "../lib/wsClient";
import { MessagingProvider } from "../messaging/MessagingProvider";
import type { MessagingApi } from "../messaging/transport";
import { routes } from "../router";
import { MessageStore } from "../store/messageStore";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
    throw new Error("Unexpected createConversation in auth test");
  },
  fetchMessages: async () => [],
};

function renderApp(initialEntries: string[], strictMode = false) {
  const tree = (
    <AuthProvider>
      <MessagingProvider wsClientFactory={createStubWsClient} transportApi={stubTransportApi}>
        <MemoryRouter initialEntries={initialEntries}>
          <RoutesUnderTest />
        </MemoryRouter>
      </MessagingProvider>
    </AuthProvider>
  );
  render(strictMode ? <React.StrictMode>{tree}</React.StrictMode> : tree);
  return {
    getPathname: () => screen.getByTestId("current-pathname").textContent ?? "",
  };
}

function stubHealthOnlyFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/health")) {
      return jsonResponse({ status: "ok", db: "ok" });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Authentication pages and protected routing", () => {
  beforeEach(() => {
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    vi.spyOn(keyPublisherModule, "ensureKeysPublished").mockResolvedValue({
      status: "ok",
      published: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    vi.useRealTimers();
  });

  describe("RegisterPage validation and flow", () => {
    it("preserves the immutability rule sentence on RegisterPage", async () => {
      stubHealthOnlyFetch();
      renderApp(["/register"]);
      expect(
        await screen.findByText("What has been read cannot be silently removed."),
      ).toBeInTheDocument();
    });

    it("exposes the 32-character special character set for password policy", () => {
      expect(SPECIAL_CHARACTERS).toBe("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");
      expect(SPECIAL_CHARACTERS).toHaveLength(32);
    });

    it("renders AuthSwitch links between LoginPage (/register) and RegisterPage (/login)", async () => {
      stubHealthOnlyFetch();
      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);

      expect(await screen.findByText("New to Nullspace?")).toBeInTheDocument();
      const toRegister = screen.getByRole("link", { name: /Create your account/i });
      expect(toRegister).toHaveAttribute("href", "/register");
      await user.click(toRegister);

      expect(getPathname()).toBe("/register");
      expect(await screen.findByText("Already have an account?")).toBeInTheDocument();
      const toLogin = screen.getByRole("link", { name: /Log in/i });
      expect(toLogin).toHaveAttribute("href", "/login");
      await user.click(toLogin);

      expect(getPathname()).toBe("/login");
    });

    it("disables browser username autofill attributes on LoginPage and RegisterPage", async () => {
      stubHealthOnlyFetch();
      renderApp(["/login"]);

      const loginUsername = await screen.findByLabelText("Username");
      expect(loginUsername).toHaveAttribute("autocomplete", "off");
      expect(loginUsername).toHaveAttribute("autocapitalize", "none");
      expect(loginUsername).toHaveAttribute("autocorrect", "off");
      expect(loginUsername).toHaveAttribute("spellcheck", "false");
      expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "current-password");

      cleanup();
      renderApp(["/register"]);

      const registerUsername = await screen.findByLabelText("Username");
      expect(registerUsername).toHaveAttribute("autocomplete", "off");
      expect(registerUsername).toHaveAttribute("autocapitalize", "none");
      expect(registerUsername).toHaveAttribute("autocorrect", "off");
      expect(registerUsername).toHaveAttribute("spellcheck", "false");
      expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "new-password");
      expect(screen.getByLabelText("Confirm password")).toHaveAttribute(
        "autocomplete",
        "new-password",
      );
    });

    it("validates username minimum length (3 chars) after blur and on submit", async () => {
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      const usernameInput = await screen.findByLabelText("Username");
      await user.type(usernameInput, "ab");
      // Helper stays in non-error style while still focused/typing.
      expect(
        screen.getByText("3 to 32 characters: letters, numbers and underscores.").closest("p"),
      ).toHaveClass("field-helper");

      // Blurring after typing switches helper to specific error style.
      await user.tab();
      expect(screen.getByText("Username must be at least 3 characters.")).toHaveClass("field-error");

      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.type(screen.getByLabelText("Confirm password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Create account" }));

      expect(screen.getByRole("alert")).toHaveTextContent("Username must be at least 3 characters.");
      expect(usernameInput).toHaveFocus();
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
    });

    it("enforces username maxLength 32 when typing", async () => {
      stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      const usernameInput = (await screen.findByLabelText("Username")) as HTMLInputElement;
      expect(usernameInput).toHaveAttribute("maxLength", "32");
      await user.type(usernameInput, "a".repeat(35));

      expect(usernameInput.value).toBe("a".repeat(32));
    });

    it("strips invalid username characters without altering case and shows error only after blur", async () => {
      stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      const usernameInput = (await screen.findByLabelText("Username")) as HTMLInputElement;
      expect(
        screen.getByText("3 to 32 characters: letters, numbers and underscores.").closest("p"),
      ).toHaveClass("field-helper");
      expect(usernameInput).toHaveAttribute("aria-describedby", "register-username-helper");

      await user.type(usernameInput, "Al");
      expect(
        screen.getByText("3 to 32 characters: letters, numbers and underscores.").closest("p"),
      ).toHaveClass("field-helper");

      await user.tab();
      expect(screen.getByText("Username must be at least 3 characters.")).toHaveClass("field-error");

      await user.click(usernameInput);
      await user.paste("i @c.E-1!_2");
      expect(usernameInput.value).toBe("AlicE1_2");
      expect(screen.getByText("3 to 32 characters: letters, numbers and underscores.").closest("p")).toHaveClass(
        "field-helper-valid",
      );
    });

    it("allows usernames starting with digits", async () => {
      stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      const usernameInput = (await screen.findByLabelText("Username")) as HTMLInputElement;
      await user.type(usernameInput, "123alice");
      expect(usernameInput.value).toBe("123alice");
      expect(
        screen.getByText("3 to 32 characters: letters, numbers and underscores.").closest("p"),
      ).toHaveClass("field-helper-valid");
    });

    it("validates password minimum length (10 chars)", async () => {
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      await user.type(await screen.findByLabelText("Username"), "alice_01");
      await user.type(screen.getByLabelText("Password"), "Short#123");
      await user.type(screen.getByLabelText("Confirm password"), "Short#123");
      await user.click(screen.getByRole("button", { name: "Create account" }));

      expect(screen.getByText("Password must be at least 10 characters.")).toBeInTheDocument();
      expect(screen.getByLabelText("Password")).toHaveFocus();
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
    });

    it("toggles each of the 5 password checklist items cleanly across all rules", async () => {
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      await screen.findByLabelText("Username");
      const checklist = document.getElementById("register-password-checklist")!;
      const getItems = () => Array.from(checklist.querySelectorAll("li"));
      expect(getItems()).toHaveLength(5);

      // Initially neutral while empty.
      expect(getItems().every((li) => li.dataset.state === "neutral")).toBe(true);
      expect(getItems().every((li) => li.textContent?.includes("not met"))).toBe(true);

      await user.type(screen.getByLabelText("Username"), "Alice_User1");
      const passwordInput = screen.getByLabelText("Password");
      expect(passwordInput).toHaveAttribute(
        "aria-describedby",
        "register-password-checklist",
      );

      // Short (< 10) before blur: unmet length stays neutral, other met rules turn green.
      await user.type(passwordInput, "Short#1");
      expect(getItems()[0].dataset.state).toBe("neutral"); // >= 10
      expect(getItems()[1].dataset.state).toBe("met"); // uppercase
      expect(getItems()[2].dataset.state).toBe("met"); // lowercase
      expect(getItems()[3].dataset.state).toBe("met"); // special
      expect(getItems()[4].dataset.state).toBe("met"); // not same as username

      // Blurring turns unmet length item red ("unmet").
      await user.tab();
      expect(getItems()[0].dataset.state).toBe("unmet");

      // No uppercase.
      await user.clear(passwordInput);
      await user.type(passwordInput, "valid-pass#2026");
      expect(getItems()[0].dataset.state).toBe("met");
      expect(getItems()[1].dataset.state).toBe("unmet");
      expect(getItems()[2].dataset.state).toBe("met");
      expect(getItems()[3].dataset.state).toBe("met");
      expect(getItems()[4].dataset.state).toBe("met");

      // No lowercase.
      await user.clear(passwordInput);
      await user.type(passwordInput, "VALID-PASS#2026");
      expect(getItems()[0].dataset.state).toBe("met");
      expect(getItems()[1].dataset.state).toBe("met");
      expect(getItems()[2].dataset.state).toBe("unmet");
      expect(getItems()[3].dataset.state).toBe("met");
      expect(getItems()[4].dataset.state).toBe("met");

      // No special character (digits/letters only).
      await user.clear(passwordInput);
      await user.type(passwordInput, "ValidPass2026");
      expect(getItems()[0].dataset.state).toBe("met");
      expect(getItems()[1].dataset.state).toBe("met");
      expect(getItems()[2].dataset.state).toBe("met");
      expect(getItems()[3].dataset.state).toBe("unmet");
      expect(getItems()[4].dataset.state).toBe("met");

      // Space is NOT a special character.
      await user.clear(passwordInput);
      await user.type(passwordInput, "Valid Pass 2026");
      expect(getItems()[3].dataset.state).toBe("unmet");

      // Equal to username case-insensitively turns item 5 unmet.
      await user.clear(passwordInput);
      await user.type(passwordInput, "alice_user1");
      expect(getItems()[0].dataset.state).toBe("met");
      expect(getItems()[1].dataset.state).toBe("unmet");
      expect(getItems()[2].dataset.state).toBe("met");
      expect(getItems()[3].dataset.state).toBe("met");
      expect(getItems()[4].dataset.state).toBe("unmet");

      // Valid password satisfies all five items.
      await user.clear(passwordInput);
      await user.type(passwordInput, "Valid-Pass#2026");
      expect(getItems().every((li) => li.dataset.state === "met")).toBe(true);
      expect(
        getItems().every(
          (li) => li.textContent?.includes(" met") && !li.textContent?.includes("not met"),
        ),
      ).toBe(true);
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
    });

    it("validates password maximum 72 UTF-8 bytes even when JS string length is under 72", async () => {
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      // 19 4-byte emoji characters = 38 JS UTF-16 code units, 76 UTF-8 bytes (> 72).
      const tooManyBytes = "😀".repeat(19);
      expect(tooManyBytes.length).toBeLessThan(72);
      expect(new TextEncoder().encode(tooManyBytes).length).toBe(76);

      await user.type(await screen.findByLabelText("Username"), "alice_01");
      await user.type(screen.getByLabelText("Password"), tooManyBytes);
      expect(screen.getByText("Password is too long (72 bytes maximum)")).toBeInTheDocument();

      await user.type(screen.getByLabelText("Confirm password"), tooManyBytes);
      await user.click(screen.getByRole("button", { name: "Create account" }));

      expect(screen.getByRole("alert")).toHaveTextContent("Password is too long (72 bytes maximum)");
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
    });

    it("rejects password equal to username (case-insensitive)", async () => {
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      await user.type(await screen.findByLabelText("Username"), "alice_12345");
      await user.type(screen.getByLabelText("Password"), "Alice_12345");
      await user.type(screen.getByLabelText("Confirm password"), "Alice_12345");
      await user.click(screen.getByRole("button", { name: "Create account" }));

      expect(screen.getByText("Password cannot be equal to username")).toBeInTheDocument();
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
    });

    it("shows server 422 password validation error under the password field", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/register")) {
          return jsonResponse(
            {
              detail: [
                {
                  type: "value_error",
                  loc: ["body"],
                  msg: "Value error, Password must contain a special character",
                  input: { username: "alice_01" },
                },
              ],
            },
            422,
          );
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      renderApp(["/register"]);

      await user.type(await screen.findByLabelText("Username"), "alice_01");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.type(screen.getByLabelText("Confirm password"), "Valid-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Create account" }));

      const errorAlert = await screen.findByText("Password must contain a special character");
      expect(errorAlert).toHaveAttribute("role", "alert");
      expect(errorAlert).toHaveAttribute("id", "register-password-error");
      expect(screen.getByLabelText("Password")).toHaveFocus();
    });

    it("toggles visibility for both Password and Confirm password on RegisterPage without submitting", async () => {
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      const passwordInput = (await screen.findByLabelText("Password")) as HTMLInputElement;
      const confirmInput = screen.getByLabelText("Confirm password") as HTMLInputElement;
      await user.type(passwordInput, "secret_pass_123");
      await user.type(confirmInput, "secret_pass_123");

      expect(passwordInput.type).toBe("password");
      expect(confirmInput.type).toBe("password");

      const toggles = screen.getAllByRole("button", { name: "Show password" });
      expect(toggles).toHaveLength(2);
      expect(toggles[0]).toHaveAttribute("aria-pressed", "false");
      expect(toggles[1]).toHaveAttribute("aria-pressed", "false");

      await user.click(toggles[0]);
      expect(passwordInput.type).toBe("text");
      expect(confirmInput.type).toBe("password");
      expect(screen.getByRole("button", { name: "Hide password" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      await user.click(screen.getByRole("button", { name: "Show password" }));
      expect(confirmInput.type).toBe("text");
      expect(screen.getAllByRole("button", { name: "Hide password" })).toHaveLength(2);

      await user.click(screen.getAllByRole("button", { name: "Hide password" })[0]);
      expect(passwordInput.type).toBe("password");
      expect(confirmInput.type).toBe("text");
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
    });

    it("shows live confirm password match and rejects mismatch on submit focusing confirm input", async () => {
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/register"]);

      await user.type(await screen.findByLabelText("Username"), "alice_01");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      const confirmInput = screen.getByLabelText("Confirm password");
      await user.type(confirmInput, "Different-Pass#2026");
      expect(screen.getByText("Passwords do not match").closest("p")).toHaveClass(
        "field-feedback-mismatch",
      );

      await user.clear(confirmInput);
      await user.type(confirmInput, "Valid-Pass#2026");
      expect(screen.getByText("Passwords match").closest("p")).toHaveClass(
        "field-feedback-match",
      );

      await user.clear(confirmInput);
      await user.type(confirmInput, "Wrong-Pass#2026");
      await user.click(screen.getByRole("button", { name: "Create account" }));

      expect(screen.getByRole("alert")).toHaveTextContent("Passwords do not match.");
      expect(confirmInput).toHaveAttribute("aria-describedby", "register-confirm-password-error");
      expect(confirmInput).toHaveFocus();
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
    });

    it("disables submit button while loading and completes successful registration to /chat", async () => {
      const registerDeferred = createDeferred<Response>();
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/register")) {
          expect(init?.method).toBe("POST");
          expect(JSON.parse(String(init?.body))).toEqual({
            username: "alice_01",
            password: "Valid-Pass#2026",
          });
          return registerDeferred.promise;
        }
        if (url.endsWith("/auth/login")) {
          expect(init?.method).toBe("POST");
          return jsonResponse({
            access_token: "reg-access",
            refresh_token: "reg-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice_01",
            display_name: "alice_01",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/register"]);

      await user.type(await screen.findByLabelText("Username"), "alice_01");
      await user.type(screen.getByLabelText("Password"), "Valid-Pass#2026");
      await user.type(screen.getByLabelText("Confirm password"), "Valid-Pass#2026");

      const submitBtn = screen.getByRole("button", { name: "Create account" });
      await user.click(submitBtn);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Creating account..." })).toBeDisabled();
      });

      registerDeferred.resolve(
        jsonResponse(
          {
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice_01",
            display_name: "alice_01",
            created_at: "2026-11-09T12:00:00Z",
          },
          201,
        ),
      );

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(getAccessToken()).toBe("reg-access");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("reg-refresh");
      expect(screen.getByTestId("authenticated-username")).toHaveTextContent("alice_01");
    });
  });

  describe("LoginPage behavior", () => {
    it("logs in successfully, sets tokens, shows user in AppShell, and navigates to /chat", async () => {
      const loginDeferred = createDeferred<Response>();
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          expect(init?.method).toBe("POST");
          expect(JSON.parse(String(init?.body))).toEqual({
            username: "alice",
            password: "correct_horse_battery_staple",
          });
          return loginDeferred.promise;
        }
        if (url.endsWith("/auth/me")) {
          const headers = new Headers(init?.headers);
          expect(headers.get("Authorization")).toBe("Bearer login-access");
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);

      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Logging in..." })).toBeDisabled();
      });

      loginDeferred.resolve(
        jsonResponse({
          access_token: "login-access",
          refresh_token: "login-refresh",
          token_type: "bearer",
          expires_in: 900,
        }),
      );

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(screen.getByTestId("authenticated-username")).toHaveTextContent("alice");
      expect(screen.getByRole("button", { name: "Logout" })).toBeInTheDocument();
    });

    it("shows friendly error for incorrect credentials and preserves typed username", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({ detail: "invalid_credentials" }, 401);
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      renderApp(["/login"]);

      const usernameInput = (await screen.findByLabelText("Username")) as HTMLInputElement;
      await user.type(usernameInput, "alice");
      await user.type(screen.getByLabelText("Password"), "wrong_password");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      expect(await screen.findByText("Invalid username or password.")).toBeInTheDocument();
      expect(usernameInput.value).toBe("alice");
      expect(screen.getByRole("button", { name: "Log in" })).toBeEnabled();
    });

    it("uses autocomplete fields and defaults Keep me signed in to checked", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "session-login-access",
            refresh_token: "session-login-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);

      const usernameInput = await screen.findByLabelText("Username");
      const passwordInput = screen.getByLabelText("Password");
      const keepSignedInCheckbox = screen.getByLabelText("Keep me signed in") as HTMLInputElement;

      expect(usernameInput).toHaveAttribute("autocomplete", "off");
      expect(passwordInput).toHaveAttribute("autocomplete", "current-password");
      expect(keepSignedInCheckbox.checked).toBe(true);

      await user.type(usernameInput, "alice");
      await user.type(passwordInput, "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });
      expect(getAccessToken()).toBe("session-login-access");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-login-refresh");
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    });

    it("shows Retry-After and disables login after HTTP 429", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/auth/login")) {
          return new Response(JSON.stringify({ detail: "rate_limited" }), {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "9" },
          });
        }
        if (String(input).endsWith("/health")) return jsonResponse({ status: "ok", db: "ok" });
        throw new Error(`Unexpected fetch to ${input}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      const user = userEvent.setup();
      renderApp(["/login"]);
      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "bad-password");
      await user.click(screen.getByRole("button", { name: "Log in" }));
      expect(await screen.findByText("Too many attempts. Try again in 9 seconds")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Try again in 9 seconds" })).toBeDisabled();
    });

    it("keeps a rate-limited refresh temporary and retries without redirecting to login", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "refresh-429");
      let refreshAttempts = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) {
          refreshAttempts += 1;
          if (refreshAttempts === 1) {
            return new Response(JSON.stringify({ detail: "rate_limited" }), {
              status: 429,
              headers: { "Content-Type": "application/json", "Retry-After": "1" },
            });
          }
          return jsonResponse({ access_token: "recovered", refresh_token: "rotated", token_type: "bearer", expires_in: 900 });
        }
        if (url.endsWith("/auth/me")) return jsonResponse({ user_id: "user-a", username: "alice", display_name: "Alice", created_at: "now" });
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      const { getPathname } = renderApp(["/chat"]);
      expect(await screen.findByText("Offline, reconnecting")).toBeInTheDocument();
      expect(getPathname()).toBe("/chat");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("refresh-429");
      // Let findByRole wait through the 1s Retry-After delay (asyncUtilTimeout is 5000 ms in jsdom).
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(getPathname()).toBe("/chat");
      expect(refreshAttempts).toBe(2);
    });

    it("starts username empty, clears any legacy nullspace.username on startup, and toggles password visibility without submitting", async () => {
      localStorage.setItem("nullspace.username", "stale_alice");
      const fetchMock = stubHealthOnlyFetch();
      const user = userEvent.setup();
      renderApp(["/login"]);

      const usernameInput = (await screen.findByLabelText("Username")) as HTMLInputElement;
      expect(usernameInput.value).toBe("");
      expect(localStorage.getItem("nullspace.username")).toBeNull();

      await user.type(usernameInput, "alice");
      await user.type(screen.getByLabelText("Password"), "secret-password");
      const password = screen.getByLabelText("Password") as HTMLInputElement;
      expect(password.type).toBe("password");

      const showBtn = screen.getByRole("button", { name: "Show password" });
      expect(showBtn).toHaveAttribute("aria-pressed", "false");
      await user.click(showBtn);

      expect(password.type).toBe("text");
      const hideBtn = screen.getByRole("button", { name: "Hide password" });
      expect(hideBtn).toHaveAttribute("aria-pressed", "true");
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);

      await user.click(hideBtn);
      expect(password.type).toBe("password");
      expect(screen.getByRole("button", { name: "Show password" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);
      expect(localStorage.getItem("nullspace.username")).toBeNull();
    });

    it("trims leading and trailing spaces in Login username only on submit and allows short legacy passwords without registration rules", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) return jsonResponse({ status: "ok", db: "ok" });
        if (url.endsWith("/auth/login")) {
          expect(JSON.parse(String(init?.body))).toEqual({
            username: "alice",
            password: "abc",
          });
          return jsonResponse({ access_token: "a", refresh_token: "b", token_type: "bearer", expires_in: 900 });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({ user_id: "user-a", username: "alice", display_name: "Alice", created_at: "now" });
        }
        if (url.endsWith("/conversations")) return jsonResponse([]);
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);

      const usernameInput = (await screen.findByLabelText("Username")) as HTMLInputElement;
      expect(document.getElementById("register-password-checklist")).toBeNull();
      expect(screen.queryByText(/At least 10 characters/i)).not.toBeInTheDocument();

      await user.click(usernameInput);
      await user.paste("  alice  ");
      expect(usernameInput.value).toBe("  alice  ");

      await user.type(screen.getByLabelText("Password"), "abc");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(getPathname()).toBe("/chat");
    });

    it("stores the user id and reacts to cross-tab logout and account changes", async () => {
      const assign = vi.fn();
      const reload = vi.fn();
      vi.stubGlobal("location", { pathname: "/chat", assign, reload });
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "restore-refresh");
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) return jsonResponse({ access_token: "a", refresh_token: "b", token_type: "bearer", expires_in: 900 });
        if (url.endsWith("/auth/me")) return jsonResponse({ user_id: "user-a", username: "alice", display_name: "Alice", created_at: "now" });
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(localStorage.getItem(USER_ID_STORAGE_KEY)).toBe("user-a");
      window.dispatchEvent(new StorageEvent("storage", { key: USER_ID_STORAGE_KEY, oldValue: "user-a", newValue: null, storageArea: localStorage }));
      expect(assign).toHaveBeenCalledWith("/login");
      window.dispatchEvent(new StorageEvent("storage", { key: USER_ID_STORAGE_KEY, oldValue: "user-a", newValue: "user-b", storageArea: localStorage }));
      expect(reload).toHaveBeenCalledOnce();
    });

    it("retries an offline session automatically after one second", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "offline-refresh");
      let refreshAttempts = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/refresh")) {
          refreshAttempts += 1;
          if (refreshAttempts === 1) return jsonResponse({ detail: "unavailable" }, 503);
          return jsonResponse({ access_token: "recovered", refresh_token: "rotated", token_type: "bearer", expires_in: 900 });
        }
        if (url.endsWith("/auth/me")) return jsonResponse({ user_id: "user-a", username: "alice", display_name: "Alice", created_at: "now" });
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      renderApp(["/chat"]);
      expect(await screen.findByText("Offline, reconnecting")).toBeInTheDocument();
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("offline-refresh");
      // Let findByRole wait through the 1s automatic retry delay (asyncUtilTimeout is 5000 ms in jsdom).
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(refreshAttempts).toBe(2);
    });

    it("stores refresh token in localStorage when Keep me signed in is checked", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "local-login-access",
            refresh_token: "local-login-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);

      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });
      expect(getAccessToken()).toBe("local-login-access");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("local-login-refresh");
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    });

    it("trims leading and trailing whitespace from username on login and rejects whitespace-only username", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          expect(JSON.parse(String(init?.body))).toEqual({
            username: "alice",
            password: "correct_horse_battery_staple",
          });
          return jsonResponse({
            access_token: "trimmed-access",
            refresh_token: "trimmed-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);

      // Whitespace-only username is rejected client-side without calling /auth/login.
      await user.type(await screen.findByLabelText("Username"), "   ");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      expect(await screen.findByText("Username is required.")).toBeInTheDocument();
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/auth/"))).toHaveLength(0);

      // Leading/trailing whitespace is trimmed before submitting to /auth/login.
      await user.clear(screen.getByLabelText("Username"));
      await user.type(screen.getByLabelText("Username"), "  alice  ");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });
      expect(screen.getByTestId("authenticated-username")).toHaveTextContent("alice");
    });
  });

  describe("Routing, session restoration, and logout", () => {
    it("redirects anonymous users from /chat to /login", async () => {
      stubHealthOnlyFetch();
      const { getPathname } = renderApp(["/chat"]);

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(await screen.findByRole("heading", { name: "Log in" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Chat" })).not.toBeInTheDocument();
    });

    it("redirects anonymous users from /chat/:conversationId to /login", async () => {
      stubHealthOnlyFetch();
      const { getPathname } = renderApp(["/chat/conv-123"]);

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(await screen.findByRole("heading", { name: "Log in" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Chat" })).not.toBeInTheDocument();
    });

    it("keeps /spike unregistered outside DEV", async () => {
      vi.stubEnv("DEV", false);
      vi.resetModules();
      const prodRouterModule = await import("../router");
      const allPaths = prodRouterModule.routes.flatMap((r) => [
        r.path,
        ...(r.children ?? []).map((c) => c.path),
      ]);
      expect(allPaths).not.toContain("/spike");
    });

    it("restores authenticated session on startup with a single refresh even in StrictMode and grants access to protected routes", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "startup-refresh-1");

      let refreshCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          refreshCalls += 1;
          expect(JSON.parse(String(init?.body))).toEqual({
            refresh_token: "startup-refresh-1",
          });
          return jsonResponse({
            access_token: "restored-access",
            refresh_token: "startup-refresh-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          const headers = new Headers(init?.headers);
          expect(headers.get("Authorization")).toBe("Bearer restored-access");
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const { getPathname } = renderApp(["/chat/conv-999"], true);

      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(screen.getByLabelText("Chat workspace")).toBeInTheDocument();
      expect(getPathname()).toBe("/chat/conv-999");
      expect(refreshCalls).toBe(1);
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("startup-refresh-2");
      expect(screen.getByTestId("authenticated-username")).toHaveTextContent("alice");
    });

    it("does not render protected content before session restoration finishes and redirects when restoration fails", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "bad-refresh");

      const refreshDeferred = createDeferred<Response>();
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return refreshDeferred.promise;
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const { getPathname } = renderApp(["/chat"]);

      expect(screen.getByText("Getting things ready\u2026")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Chat" })).not.toBeInTheDocument();

      refreshDeferred.resolve(jsonResponse({ detail: "token_expired" }, 401));

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    });

    it("logs out from AppShell and clears local tokens even if server logout fails", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "active-refresh");

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "restored-access",
            refresh_token: "rotated-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        if (url.endsWith("/auth/logout")) {
          throw new Error("Server unreachable");
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/chat"]);

      expect(await screen.findByRole("button", { name: "Logout" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Logout" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(getAccessToken()).toBeNull();
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
      expect(screen.queryByTestId("authenticated-username")).not.toBeInTheDocument();
    });

    it("preserves sessionStorage tier when restoring a non-persistent session", async () => {
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "session-restore-1");

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "restored-session-access",
            refresh_token: "session-restore-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const { getPathname } = renderApp(["/chat"]);

      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(getPathname()).toBe("/chat");
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-restore-2");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    });

    it("preserves tokens and displays 'Offline, reconnecting' on 5xx/network errors during startup and recovers online", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "offline-refresh-1");

      let serverHealthy = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return serverHealthy
            ? jsonResponse({ status: "ok", db: "ok" })
            : jsonResponse({ status: "down", db: "down" }, 503);
        }
        if (url.endsWith("/auth/refresh")) {
          if (!serverHealthy) {
            return jsonResponse({ detail: "service_unavailable" }, 503);
          }
          return jsonResponse({
            access_token: "recovered-access",
            refresh_token: "offline-refresh-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const { getPathname } = renderApp(["/chat"]);

      expect(await screen.findByText("Offline, reconnecting")).toBeInTheDocument();
      expect(getPathname()).toBe("/chat");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("offline-refresh-1");

      serverHealthy = true;
      window.dispatchEvent(new Event("online"));

      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(screen.queryByText("Offline, reconnecting")).not.toBeInTheDocument();
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("offline-refresh-2");
    });

    it("preserves tokens and shows 'Offline, reconnecting' when an authenticated request encounters a network error", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "active-refresh");

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "active-access",
            refresh_token: "rotated-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        if (url.endsWith("/conversations")) {
          throw new TypeError("Failed to fetch");
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const { getPathname } = renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();

      await expect(authFetch("/conversations")).rejects.toThrow("Failed to fetch");

      expect(await screen.findByText("Offline, reconnecting")).toBeInTheDocument();
      expect(getPathname()).toBe("/chat");
      expect(getAccessToken()).toBe("active-access");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("rotated-refresh");
    });

    it("never deletes IndexedDB encryption databases when logging out through AppShell", async () => {
      const userId = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
      const signalStore = new IndexedDBSignalStore(userId);
      const messageStore = new MessageStore(userId);
      const deleteDbSpy = vi.spyOn(indexedDB, "deleteDatabase");

      try {
        await signalStore.setLocalRegistrationId(4242);
        await signalStore.storeSession("bob.1", "serialized-signal-session");
        await messageStore.putMessage({
          id: "msg-keep-1",
          conversationId: "conv-1",
          senderId: userId,
          createdAt: "2026-12-09T10:00:00.000Z",
          status: "SENT",
          currentVersion: 1,
        });

        localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "active-refresh");
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith("/health")) {
            return jsonResponse({ status: "ok", db: "ok" });
          }
          if (url.endsWith("/auth/refresh")) {
            return jsonResponse({
              access_token: "restored-access",
              refresh_token: "rotated-refresh",
              token_type: "bearer",
              expires_in: 900,
            });
          }
          if (url.endsWith("/auth/me")) {
            return jsonResponse({
              user_id: userId,
              username: "alice",
              display_name: "Alice",
              created_at: "2026-11-09T12:00:00Z",
            });
          }
          if (url.endsWith("/auth/logout")) {
            return jsonResponse({ detail: "server_error" }, 500);
          }
          throw new Error(`Unexpected fetch to ${url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        const user = userEvent.setup();
        const { getPathname } = renderApp(["/chat"]);

        await user.click(await screen.findByRole("button", { name: "Logout" }));

        await waitFor(() => {
          expect(getPathname()).toBe("/login");
        });
        expect(getAccessToken()).toBeNull();
        expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
        expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
        expect(deleteDbSpy).not.toHaveBeenCalled();
        expect(await signalStore.getLocalRegistrationId()).toBe(4242);
        expect(await signalStore.loadSession("bob.1")).toBe("serialized-signal-session");
        expect(await messageStore.getMessage("msg-keep-1")).toMatchObject({ id: "msg-keep-1" });
      } finally {
        deleteDbSpy.mockRestore();
        await signalStore.wipe();
        await messageStore.wipe();
      }
    });

    it("preserves tokens and shows 'Offline, reconnecting' on HTTP 500 during an authenticated request and clears when back online", async () => {
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "session-active-refresh");
      let convStatus = 500;

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "session-active-access",
            refresh_token: "session-rotated-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        if (url.endsWith("/conversations")) {
          return convStatus === 500
            ? jsonResponse({ detail: "internal_error" }, 500)
            : jsonResponse([], 200);
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();

      const res500 = await authFetch("/conversations");
      expect(res500.status).toBe(500);
      expect(await screen.findByText("Offline, reconnecting")).toBeInTheDocument();
      expect(getAccessToken()).toBe("session-active-access");
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-rotated-refresh");

      convStatus = 200;
      const res200 = await authFetch("/conversations");
      expect(res200.status).toBe(200);
      await waitFor(() => {
        expect(screen.queryByText("Offline, reconnecting")).not.toBeInTheDocument();
      });
    });

    it("leaves nullspace.user unwritten after a session-only login or restore", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "session-login-access",
            refresh_token: "session-login-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "session-restore-access",
            refresh_token: "session-restore-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-session",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);
      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByLabelText("Keep me signed in"));
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-login-refresh");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem(USER_ID_STORAGE_KEY)).toBeNull();

      cleanup();
      clearTokens();
      localStorage.clear();
      sessionStorage.clear();
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "session-restore-initial");

      renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-restore-refresh");
      expect(localStorage.getItem(USER_ID_STORAGE_KEY)).toBeNull();
    });

    it("does not reload when a session-only tab receives a storage event for another user", async () => {
      const assign = vi.fn();
      const reload = vi.fn();
      vi.stubGlobal("location", { pathname: "/chat", assign, reload });
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "session-refresh-1");

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "session-access",
            refresh_token: "session-refresh-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();

      window.dispatchEvent(
        new StorageEvent("storage", {
          key: USER_ID_STORAGE_KEY,
          oldValue: "user-a",
          newValue: "user-b",
          storageArea: localStorage,
        }),
      );
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: USER_ID_STORAGE_KEY,
          oldValue: null,
          newValue: "user-b",
          storageArea: localStorage,
        }),
      );

      expect(reload).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    });

    it("keeps a session-only tab logged in with its token on a nullspace.user removal event", async () => {
      const assign = vi.fn();
      const reload = vi.fn();
      vi.stubGlobal("location", { pathname: "/chat", assign, reload });
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "session-refresh-1");

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "session-access",
            refresh_token: "session-refresh-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const { getPathname } = renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();

      window.dispatchEvent(
        new StorageEvent("storage", {
          key: USER_ID_STORAGE_KEY,
          oldValue: "other-persistent-user",
          newValue: null,
          storageArea: localStorage,
        }),
      );

      expect(assign).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      expect(getPathname()).toBe("/chat");
      expect(getAccessToken()).toBe("session-access");
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-refresh-2");
      expect(screen.getByTestId("authenticated-username")).toHaveTextContent("alice");
    });

    it("does not remove an existing nullspace.user when logging out from a session-only tab", async () => {
      localStorage.setItem(USER_ID_STORAGE_KEY, "persistent-user");
      sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "session-refresh-1");

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "session-access",
            refresh_token: "session-refresh-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-session",
            username: "bob",
            display_name: "Bob",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        if (url.endsWith("/auth/logout")) {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/chat"]);

      await user.click(await screen.findByRole("button", { name: "Logout" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(getAccessToken()).toBeNull();
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem(USER_ID_STORAGE_KEY)).toBe("persistent-user");
    });

    it("still logs out a persistent tab on removal, reloads on a different user, and reloads an anonymous tab on login", async () => {
      const assign = vi.fn();
      const reload = vi.fn();
      vi.stubGlobal("location", { pathname: "/chat", assign, reload });
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "persistent-refresh-1");

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "persistent-access",
            refresh_token: "persistent-refresh-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(localStorage.getItem(USER_ID_STORAGE_KEY)).toBe("user-a");

      window.dispatchEvent(
        new StorageEvent("storage", {
          key: USER_ID_STORAGE_KEY,
          oldValue: "user-a",
          newValue: "user-b",
          storageArea: localStorage,
        }),
      );
      expect(reload).toHaveBeenCalledTimes(1);

      window.dispatchEvent(
        new StorageEvent("storage", {
          key: USER_ID_STORAGE_KEY,
          oldValue: "user-a",
          newValue: null,
          storageArea: localStorage,
        }),
      );
      expect(assign).toHaveBeenCalledWith("/login");
      expect(getAccessToken()).toBeNull();
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();

      // Anonymous tab picks up a new persistent login via storage event.
      cleanup();
      clearTokens();
      localStorage.clear();
      sessionStorage.clear();
      reload.mockClear();
      renderApp(["/login"]);
      await screen.findByRole("heading", { name: "Log in" });

      window.dispatchEvent(
        new StorageEvent("storage", {
          key: USER_ID_STORAGE_KEY,
          oldValue: null,
          newValue: "user-c",
          storageArea: localStorage,
        }),
      );
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it("removes nullspace.user when a persistent session is ended by the server with 401 refresh_reuse_detected", async () => {
      const assign = vi.fn();
      const reload = vi.fn();
      vi.stubGlobal("location", { pathname: "/chat", assign, reload });
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "persistent-refresh-1");

      let refreshCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            return jsonResponse({
              access_token: "persistent-access",
              refresh_token: "persistent-refresh-2",
              token_type: "bearer",
              expires_in: 900,
            });
          }
          return jsonResponse({ detail: "refresh_reuse_detected" }, 401);
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        if (url.endsWith("/conversations")) {
          return jsonResponse({ detail: "token_expired" }, 401);
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      renderApp(["/chat"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(localStorage.getItem(USER_ID_STORAGE_KEY)).toBe("user-a");

      await act(async () => {
        const res = await authFetch("/conversations");
        expect(res.status).toBe(401);
      });

      expect(getAccessToken()).toBeNull();
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem(USER_ID_STORAGE_KEY)).toBeNull();
      expect(assign).toHaveBeenCalledWith("/login");
    });

    it("redirects to /login with expiry message and returns to /chat/:conversationId after login", async () => {
      const assign = vi.fn();
      const reload = vi.fn();
      vi.stubGlobal("location", { pathname: "/chat/conv-abc", search: "", hash: "", assign, reload });
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "active-refresh-1");

      let refreshCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            return jsonResponse({
              access_token: "initial-access",
              refresh_token: "rotated-refresh-2",
              token_type: "bearer",
              expires_in: 900,
            });
          }
          return jsonResponse({ detail: "token_expired" }, 401);
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        if (url.endsWith("/conversations")) {
          return jsonResponse({ detail: "token_expired" }, 401);
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "relogin-access",
            refresh_token: "relogin-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/chat/conv-abc"]);
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();

      await act(async () => {
        await authFetch("/conversations");
      });

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(assign).toHaveBeenCalledWith("/login");
      expect(screen.getByText(SESSION_EXPIRED_MESSAGE)).toBeInTheDocument();

      // Re-login returns the user directly to /chat/conv-abc and clears expiry state.
      await user.type(screen.getByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat/conv-abc");
      });
      expect(sessionStorage.getItem(SESSION_EXPIRED_STORAGE_KEY)).toBeNull();
      expect(sessionStorage.getItem(RETURN_TO_STORAGE_KEY)).toBeNull();
    });

    it("supports session-expiry full-page reload recovery to /chat and /chat/:conversationId", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "relogin-access",
            refresh_token: "relogin-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      // Case 1: Reloaded on /login after /chat expiry.
      markSessionExpired("/chat");
      const user = userEvent.setup();
      const firstMount = renderApp(["/login"]);

      expect(await screen.findByText(SESSION_EXPIRED_MESSAGE)).toBeInTheDocument();
      await user.type(screen.getByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(firstMount.getPathname()).toBe("/chat");
      });

      cleanup();
      clearTokens();

      // Case 2: Reloaded on /login after /chat/conv-789 expiry.
      markSessionExpired("/chat/conv-789");
      const secondMount = renderApp(["/login"]);
      expect(await screen.findByText(SESSION_EXPIRED_MESSAGE)).toBeInTheDocument();

      await user.clear(screen.getByLabelText("Username"));
      await user.type(screen.getByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(secondMount.getPathname()).toBe("/chat/conv-789");
      });
    });

    it("shows expiry message when startup restoration fails on /chat/:conversationId and returns after login", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "expired-startup-refresh");
      let allowLogin = false;

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({ detail: "token_expired" }, 401);
        }
        if (url.endsWith("/auth/login")) {
          if (!allowLogin) {
            return jsonResponse({ detail: "invalid_credentials" }, 401);
          }
          return jsonResponse({
            access_token: "fresh-access",
            refresh_token: "fresh-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/chat/conv-restore-1"]);

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(screen.getByText(SESSION_EXPIRED_MESSAGE)).toBeInTheDocument();

      // Failed login preserves expiry notice and destination for retry.
      await user.type(screen.getByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "wrong_password");
      await user.click(screen.getByRole("button", { name: "Log in" }));
      expect(await screen.findByText("Invalid username or password.")).toBeInTheDocument();
      expect(screen.getByText(SESSION_EXPIRED_MESSAGE)).toBeInTheDocument();

      allowLogin = true;
      await user.clear(screen.getByLabelText("Password"));
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat/conv-restore-1");
      });
    });

    it("rejects external or invalid return URLs and defaults to /chat", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "safe-access",
            refresh_token: "safe-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      sessionStorage.setItem(RETURN_TO_STORAGE_KEY, "https://evil.com/steal");
      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login?next=//evil.com/phish"]);

      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });
    });

    it("does not display expiry message on normal logout or anonymous redirect and resets destination to /chat", async () => {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "active-refresh");
      let fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "active-access",
            refresh_token: "rotated-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-a",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-11-09T12:00:00Z",
          });
        }
        if (url.endsWith("/auth/logout")) {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "relogin-access",
            refresh_token: "relogin-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/chat/conv-logout-1"]);

      await user.click(await screen.findByRole("button", { name: "Logout" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(screen.queryByText(SESSION_EXPIRED_MESSAGE)).not.toBeInTheDocument();

      // Re-logging in after normal logout navigates to default /chat rather than previous user's chat.
      await user.type(screen.getByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });

      // Anonymous visitor visiting /chat/conv-123 directly does not see session-expired message.
      cleanup();
      clearTokens();
      localStorage.clear();
      sessionStorage.clear();
      fetchMock = stubHealthOnlyFetch();
      const anonMount = renderApp(["/chat/conv-123"]);
      await waitFor(() => {
        expect(anonMount.getPathname()).toBe("/login");
      });
      expect(screen.queryByText(SESSION_EXPIRED_MESSAGE)).not.toBeInTheDocument();
    });
  });

  describe("Global Light/Dark theme integration", () => {
    it("toggles theme in AppShell without reload, persists preference, and preserves theme across auth routes and session expiry", async () => {
      const reloadSpy = vi.fn();
      const assignSpy = vi.fn();
      vi.stubGlobal("location", { pathname: "/login", search: "", hash: "", reload: reloadSpy, assign: assignSpy });

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return jsonResponse({ status: "ok", db: "ok" });
        }
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "theme-access",
            refresh_token: "theme-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: "user-theme",
            username: "alice",
            display_name: "Alice",
            created_at: "2026-12-01T10:00:00Z",
          });
        }
        if (url.endsWith("/conversations")) {
          return jsonResponse({ detail: "token_expired" }, 401);
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderApp(["/login"]);

      // Defaults to dark on LoginPage
      expect(getPathname()).toBe("/login");
      expect(await screen.findByRole("heading", { name: "Log in" })).toBeInTheDocument();
      expect(document.documentElement).toHaveAttribute("data-theme", "dark");
      const toggleBtn = screen.getByRole("button", { name: "Switch to light theme" });
      expect(toggleBtn).toHaveAttribute("aria-pressed", "true");

      // Toggle to light without reloading page
      await user.click(toggleBtn);
      expect(document.documentElement).toHaveAttribute("data-theme", "light");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Switch to dark theme" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );

      // Navigate to RegisterPage: theme persists cleanly across routes
      await user.click(screen.getByRole("link", { name: /Create your account/i }));
      expect(await screen.findByRole("heading", { name: "Create account" })).toBeInTheDocument();
      expect(document.documentElement).toHaveAttribute("data-theme", "light");

      // Return to LoginPage, sign in, enter /chat while staying light
      await user.click(screen.getByRole("link", { name: /Log in/i }));
      await user.type(screen.getByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(document.documentElement).toHaveAttribute("data-theme", "light");

      // Simulate reload with saved light theme on /login after session expiry
      cleanup();
      clearTokens();
      markSessionExpired("/chat/conv-theme-1");
      const reloadedMount = renderApp(["/login"]);
      expect(await screen.findByText(SESSION_EXPIRED_MESSAGE)).toBeInTheDocument();
      expect(document.documentElement).toHaveAttribute("data-theme", "light");
      expect(reloadedMount.getPathname()).toBe("/login");

      // Toggle back to dark and verify persistence on reload
      await user.click(screen.getByRole("button", { name: "Switch to dark theme" }));
      expect(document.documentElement).toHaveAttribute("data-theme", "dark");
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

      cleanup();
      clearTokens();
      renderApp(["/register"]);
      expect(await screen.findByRole("heading", { name: "Create account" })).toBeInTheDocument();
      expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    });

    it("renders the Nullspace keyhole logo in the header and hides Spike and health badge in both DEV and production", async () => {
      stubHealthOnlyFetch();
      vi.stubEnv("DEV", true);
      renderApp(["/login"]);

      expect(await screen.findByRole("heading", { name: "Log in" })).toBeInTheDocument();
      const brandLink = screen.getByRole("link", { name: "Nullspace" });
      expect(brandLink).toHaveAttribute("href", "/chat");
      expect(brandLink.querySelector("svg")).toBeInTheDocument();
      expect(screen.getByText("nullspace")).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Spike" })).not.toBeInTheDocument();
      expect(screen.queryByText(/^backend:/i)).not.toBeInTheDocument();

      cleanup();
      vi.stubEnv("DEV", false);
      renderApp(["/login"]);

      expect(await screen.findByRole("heading", { name: "Log in" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Nullspace" })).toHaveAttribute("href", "/chat");
      expect(screen.queryByRole("link", { name: "Spike" })).not.toBeInTheDocument();
      expect(screen.queryByText(/^backend:/i)).not.toBeInTheDocument();
    });
  });

  describe("Draft persistence, Keep me signed in, and logout cleanup", () => {
    const ALICE_ID = "11111111-1111-4111-8111-111111111111";
    const BOB_ID = "22222222-2222-4222-8222-222222222222";
    const PEER_ID = "33333333-3333-4333-8333-333333333333";
    const CONV_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const CONV_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    function createControllableWsClient() {
      let status: WsConnectionStatus = "disconnected";
      const listeners = new Map<WsEventName, Set<WsEventHandler<WsEventName>>>();
      const client: WsClient & {
        setStatus: (next: WsConnectionStatus) => void;
        emitFrame: (frame: Parameters<WsEventHandler<"frame">>[0]) => void;
      } = {
        connect: () => {
          client.setStatus("authenticated");
        },
        disconnect: () => {
          client.setStatus("disconnected");
        },
        dispose: () => {
          listeners.clear();
        },
        send: () => {},
        isAuthenticated: () => status === "authenticated",
        isDisposed: () => false,
        getStatus: () => status,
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
        setStatus: (next: WsConnectionStatus) => {
          status = next;
          for (const h of listeners.get("status") ?? []) {
            (h as WsEventHandler<"status">)(next);
          }
        },
        emitFrame: (frame) => {
          for (const h of listeners.get("frame") ?? []) {
            (h as WsEventHandler<"frame">)(frame);
          }
        },
      };
      return client;
    }

    function createTwoConvApi(
      customFetchMessages?: MessagingApi["fetchMessages"],
    ): MessagingApi {
      return {
        listConversations: vi.fn().mockResolvedValue([
          {
            id: CONV_1,
            peer: {
              user_id: PEER_ID,
              username: "charlie",
              display_name: "Charlie",
              created_at: "2026-12-01T00:00:00.000000Z",
            },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T10:00:00.000000Z",
            unreadCount: 0,
          },
          {
            id: CONV_2,
            peer: {
              user_id: "44444444-4444-4444-8444-444444444444",
              username: "dana",
              display_name: "Dana",
              created_at: "2026-12-01T00:00:00.000000Z",
            },
            createdAt: "2026-12-01T00:00:00.000000Z",
            lastMessageAt: "2026-12-10T09:00:00.000000Z",
            unreadCount: 0,
          },
        ]),
        createConversation: vi.fn(),
        fetchMessages: customFetchMessages ?? vi.fn().mockResolvedValue([]),
      };
    }

    function renderChatSessionApp(
      initialEntries: string[],
      api: MessagingApi,
      onWsClient?: (client: ReturnType<typeof createControllableWsClient>) => void,
    ) {
      render(
        <AuthProvider>
          <MessagingProvider
            wsClientFactory={() => {
              const client = createControllableWsClient();
              onWsClient?.(client);
              return client;
            }}
            transportApi={api}
          >
            <MemoryRouter initialEntries={initialEntries}>
              <RoutesUnderTest />
            </MemoryRouter>
          </MessagingProvider>
        </AuthProvider>,
      );

      return {
        getPathname: () => screen.getByTestId("current-pathname").textContent ?? "",
      };
    }

    it("Test C: clears localStorage and sessionStorage draft and unread keys on logout and blocks pending writes", async () => {
      const pendingFetchDeferred = createDeferred<never[]>();
      const api = createTwoConvApi(vi.fn(() => pendingFetchDeferred.promise));
      let wsClient: ReturnType<typeof createControllableWsClient> | null = null;

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) return jsonResponse({ status: "ok", db: "ok" });
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "alice-access",
            refresh_token: "alice-refresh",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: ALICE_ID,
            username: "alice",
            display_name: "Alice",
            created_at: "2026-12-01T00:00:00Z",
          });
        }
        if (url.endsWith("/auth/logout")) {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderChatSessionApp(["/login"], api, (c) => {
        wsClient = c;
      });

      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });

      // Open CONV_1 and type an unsent draft
      await user.click(await screen.findByText("Charlie"));
      const composer = await screen.findByLabelText("Message Charlie");
      await user.type(composer, "Unsent secret draft");

      const draftKey = getDraftStorageKey(ALICE_ID);
      const unreadKey = `${UNREAD_STORAGE_PREFIX}${ALICE_ID}`;
      expect(localStorage.getItem(draftKey)).toContain("Unsent secret draft");

      // Receive an unread message in CONV_2 so unread storage is written
      await act(async () => {
        wsClient?.emitFrame({
          v: 1,
          type: "MESSAGE",
          message_id: "55555555-5555-4555-8555-555555555555",
          conversation_id: CONV_2,
          sender_id: "44444444-4444-4444-8444-444444444444",
          version_no: 1,
          ctype: 1,
          body: btoa("opaque-encrypted-unread-message"),
          created_at: "2026-12-10T10:05:00Z",
        });
      });
      await waitFor(() => {
        expect(localStorage.getItem(unreadKey)).not.toBeNull();
      });

      // Mirror keys in sessionStorage as well to ensure logout clears both locations
      sessionStorage.setItem(draftKey, JSON.stringify({ [CONV_1]: "Session copy" }));
      sessionStorage.setItem(unreadKey, JSON.stringify({ [CONV_2]: { unreadCount: 1, lastReadAt: null } }));

      // Trigger logout
      await user.click(screen.getByRole("button", { name: "Logout" }));
      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });

      expect(localStorage.getItem(draftKey)).toBeNull();
      expect(sessionStorage.getItem(draftKey)).toBeNull();
      expect(localStorage.getItem(unreadKey)).toBeNull();
      expect(sessionStorage.getItem(unreadKey)).toBeNull();

      // Pending async fetch resolving after logout must not recreate keys
      await act(async () => {
        pendingFetchDeferred.resolve([]);
        await Promise.resolve();
      });

      expect(localStorage.getItem(draftKey)).toBeNull();
      expect(sessionStorage.getItem(draftKey)).toBeNull();
      expect(localStorage.getItem(unreadKey)).toBeNull();
      expect(sessionStorage.getItem(unreadKey)).toBeNull();
    });

    it("Test D: stores drafts in sessionStorage (not localStorage) when Keep me signed in is disabled and restores across switches and navigation", async () => {
      const api = createTwoConvApi();
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) return jsonResponse({ status: "ok", db: "ok" });
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: "session-access",
            refresh_token: "session-refresh-1",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/refresh")) {
          return jsonResponse({
            access_token: "session-access-2",
            refresh_token: "session-refresh-2",
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: ALICE_ID,
            username: "alice",
            display_name: "Alice",
            created_at: "2026-12-01T00:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const mount1 = renderChatSessionApp(["/login"], api);

      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByLabelText("Keep me signed in"));
      await user.click(screen.getByRole("button", { name: "Log in" }));

      await waitFor(() => {
        expect(mount1.getPathname()).toBe("/chat");
      });

      // Open Charlie (CONV_1) and type draft
      await user.click(await screen.findByText("Charlie"));
      await user.type(await screen.findByLabelText("Message Charlie"), "Session draft for Charlie");

      const draftKey = `${DRAFT_STORAGE_PREFIX}${ALICE_ID}`;
      expect(sessionStorage.getItem(draftKey)).toContain("Session draft for Charlie");
      expect(localStorage.getItem(draftKey)).toBeNull();

      // Switch to Dana (CONV_2), type another draft, then switch back to Charlie
      await user.click(screen.getByText("Dana"));
      await user.type(await screen.findByLabelText("Message Dana"), "Session draft for Dana");
      await user.click(screen.getByText("Charlie"));
      expect(await screen.findByLabelText("Message Charlie")).toHaveValue(
        "Session draft for Charlie",
      );

      // Navigate to /audit and back to /chat/conv-1
      await user.click(screen.getByRole("link", { name: "Privacy audit" }));
      expect(mount1.getPathname()).toBe("/audit");
      await user.click(screen.getByRole("link", { name: "Chat" }));
      await user.click(await screen.findByText("Charlie"));
      expect(await screen.findByLabelText("Message Charlie")).toHaveValue(
        "Session draft for Charlie",
      );
      expect(localStorage.getItem(draftKey)).toBeNull();

      // Simulate reload within the same browser session
      const savedRefresh = sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY);
      cleanup();
      clearTokens();
      if (savedRefresh) {
        sessionStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, savedRefresh);
      }

      renderChatSessionApp([`/chat/${CONV_1}`], api);
      expect(await screen.findByLabelText("Message Charlie")).toHaveValue(
        "Session draft for Charlie",
      );
      expect(localStorage.getItem(draftKey)).toBeNull();
    });

    it("Test E: stores drafts in localStorage when Keep me signed in is enabled and isolates drafts per user", async () => {
      const api = createTwoConvApi();
      let activeUsername = "alice";
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/health")) return jsonResponse({ status: "ok", db: "ok" });
        if (url.endsWith("/auth/login")) {
          return jsonResponse({
            access_token: `${activeUsername}-access`,
            refresh_token: `${activeUsername}-refresh`,
            token_type: "bearer",
            expires_in: 900,
          });
        }
        if (url.endsWith("/auth/me")) {
          return jsonResponse({
            user_id: activeUsername === "alice" ? ALICE_ID : BOB_ID,
            username: activeUsername,
            display_name: activeUsername === "alice" ? "Alice" : "Bob",
            created_at: "2026-12-01T00:00:00Z",
          });
        }
        if (url.endsWith("/auth/logout")) {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const user = userEvent.setup();
      const { getPathname } = renderChatSessionApp(["/login"], api);

      // Keep me signed in is checked by default
      await user.type(await screen.findByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));
      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });

      await user.click(await screen.findByText("Charlie"));
      await user.type(await screen.findByLabelText("Message Charlie"), "Alice local draft");

      const aliceDraftKey = getDraftStorageKey(ALICE_ID);
      expect(localStorage.getItem(aliceDraftKey)).toContain("Alice local draft");
      expect(sessionStorage.getItem(aliceDraftKey)).toBeNull();

      // Logout Alice and login as Bob -> Bob must never see Alice's draft
      await user.click(screen.getByRole("button", { name: "Logout" }));
      await waitFor(() => {
        expect(getPathname()).toBe("/login");
      });
      expect(localStorage.getItem(aliceDraftKey)).toBeNull();

      // Even if Alice still had a draft in storage (e.g., another session), Bob stays isolated
      localStorage.setItem(aliceDraftKey, JSON.stringify({ [CONV_1]: "Leaked Alice draft" }));

      activeUsername = "bob";
      await user.clear(screen.getByLabelText("Username"));
      await user.type(screen.getByLabelText("Username"), "bob");
      await user.type(screen.getByLabelText("Password"), "correct_horse_battery_staple");
      await user.click(screen.getByRole("button", { name: "Log in" }));
      await waitFor(() => {
        expect(getPathname()).toBe("/chat");
      });

      await user.click(await screen.findByText("Charlie"));
      expect(await screen.findByLabelText("Message Charlie")).toHaveValue("");
    });
  });
});
