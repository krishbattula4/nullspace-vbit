// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import * as AuthContextModule from "../lib/AuthContext";
import type { AuthContextValue } from "../lib/AuthContext";
import { ThemeProvider } from "../lib/ThemeContext";
import { routes } from "../router";
import { RouteErrorPage } from "./RouteErrorPage";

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

describe("NotFoundPage and RouteErrorPage", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders NotFoundPage inside AppShell with exactly one focused h1 and /login target when logged out", () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(makeAuthValue());
    const testRouter = createMemoryRouter(routes, { initialEntries: ["/does-not-exist"] });

    render(
      <ThemeProvider>
        <RouterProvider router={testRouter} />
      </ThemeProvider>,
    );

    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent("This page doesn't exist");
    expect(headings[0]).toHaveFocus();
    expect(
      screen.getByText("The link may be mistyped or the page may have moved."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to login" })).toHaveAttribute("href", "/login");
    expect(screen.getByRole("banner")).toBeInTheDocument();
  });

  it("renders NotFoundPage with /chat target when logged in", () => {
    vi.spyOn(AuthContextModule, "useAuth").mockReturnValue(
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
    const testRouter = createMemoryRouter(routes, { initialEntries: ["/some/unknown/path"] });

    render(
      <ThemeProvider>
        <RouterProvider router={testRouter} />
      </ThemeProvider>,
    );

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Go to chat" })).toHaveAttribute("href", "/chat");
  });

  it("catches thrown errors with RouteErrorPage, logs via console.error, and hides technical error text", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    function Bomb(): never {
      throw new Error("secret-internal-detail");
    }

    const testRouter = createMemoryRouter(
      [
        {
          path: "/",
          element: <Bomb />,
          errorElement: <RouteErrorPage />,
        },
      ],
      { initialEntries: ["/"] },
    );

    render(<RouterProvider router={testRouter} />);

    expect(screen.getByRole("heading", { level: 1, name: "Something went wrong" })).toBeInTheDocument();
    expect(
      screen.getByText("Please reload the page. Your messages are safe on this device."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to start" })).toHaveAttribute("href", "/");
    expect(document.body.textContent).not.toContain("secret-internal-detail");
    expect(document.body.textContent).not.toContain("Unexpected Application Error");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("falls through /spike to NotFoundPage when import.meta.env.DEV is false", async () => {
    vi.stubEnv("DEV", false);
    vi.resetModules();
    const authModule = await import("../lib/AuthContext");
    vi.spyOn(authModule, "useAuth").mockReturnValue(makeAuthValue());
    const prodRouterModule = await import("../router");
    const prodRouter = createMemoryRouter(prodRouterModule.routes, {
      initialEntries: ["/spike"],
    });

    render(
      <ThemeProvider>
        <RouterProvider router={prodRouter} />
      </ThemeProvider>,
    );

    expect(
      screen.getByRole("heading", { level: 1, name: "This page doesn't exist" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Signal Protocol Spike" })).not.toBeInTheDocument();
  });
});
