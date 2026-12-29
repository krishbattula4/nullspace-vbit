// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  applyTheme,
  getSavedTheme,
} from "./theme";
import { ThemeProvider, useTheme } from "./ThemeContext";

function ThemeHarness() {
  const { theme, setTheme, toggleTheme } = useTheme();
  return (
    <div>
      <span data-testid="active-theme">{theme}</span>
      <button type="button" onClick={toggleTheme}>
        Toggle theme
      </button>
      <button type="button" onClick={() => setTheme("dark")}>
        Force dark
      </button>
      <button type="button" onClick={() => setTheme("light")}>
        Force light
      </button>
    </div>
  );
}

describe("theme state and persistence", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
  });

  it("defaults to dark theme when no saved preference exists and ignores OS light preference", () => {
    const matchMediaMock = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("light"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    vi.stubGlobal("matchMedia", matchMediaMock);

    expect(DEFAULT_THEME).toBe("dark");
    expect(getSavedTheme()).toBe("dark");
    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    );

    expect(screen.getByTestId("active-theme")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(matchMediaMock).not.toHaveBeenCalled();
  });

  it("restores saved dark and light preferences across reloads and rejects invalid values", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    expect(getSavedTheme()).toBe("light");

    const { unmount } = render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("active-theme")).toHaveTextContent("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    unmount();

    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("active-theme")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");

    cleanup();
    localStorage.setItem(THEME_STORAGE_KEY, "sepia");
    expect(getSavedTheme()).toBe("dark");
  });

  it("updates data-theme on html and localStorage when toggled without reloading", async () => {
    const reloadSpy = vi.fn();
    vi.stubGlobal("location", { pathname: "/chat", reload: reloadSpy, assign: vi.fn() });

    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    );

    expect(document.documentElement).toHaveAttribute("data-theme", "dark");

    await user.click(screen.getByRole("button", { name: "Toggle theme" }));
    expect(screen.getByTestId("active-theme")).toHaveTextContent("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    await user.click(screen.getByRole("button", { name: "Toggle theme" }));
    expect(screen.getByTestId("active-theme")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(reloadSpy).not.toHaveBeenCalled();

    // Syncs cross-tab localStorage updates.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: THEME_STORAGE_KEY,
          oldValue: "dark",
          newValue: "light",
          storageArea: localStorage,
        }),
      );
    });
    expect(screen.getByTestId("active-theme")).toHaveTextContent("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });

  it("applies saved theme pre-paint in index.html without automatic OS dark-mode rules", () => {
    applyTheme("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");

    const indexHtml = readFileSync(resolve(__dirname, "../../index.html"), "utf8");
    const themeInitJs = readFileSync(resolve(__dirname, "../../public/theme-init.js"), "utf8");
    const stylesCss = readFileSync(resolve(__dirname, "../styles.css"), "utf8");

    expect(indexHtml).toContain('data-theme="dark"');
    expect(indexHtml).toContain('<script src="/theme-init.js"></script>');
    expect(indexHtml).not.toMatch(/prefers-color-scheme/i);
    expect(themeInitJs).toContain(THEME_STORAGE_KEY);
    expect(themeInitJs).not.toMatch(/prefers-color-scheme/i);

    expect(stylesCss).toContain(':root[data-theme="light"]');
    expect(stylesCss).toContain(':root[data-theme="dark"]');
    expect(stylesCss).not.toMatch(/prefers-color-scheme\s*:\s*dark/i);
  });
});
