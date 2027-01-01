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
  parseTheme,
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

  it("defaults to light theme on first visit and ignores OS dark preference", () => {
    const matchMediaMock = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("dark"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    vi.stubGlobal("matchMedia", matchMediaMock);

    expect(DEFAULT_THEME).toBe("light");
    expect(getSavedTheme()).toBe("light");
    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    );

    expect(screen.getByTestId("active-theme")).toHaveTextContent("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    expect(matchMediaMock).not.toHaveBeenCalled();
  });

  it("restores saved dark and light preferences across reloads and falls back to light for invalid values", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    expect(getSavedTheme()).toBe("dark");

    const { unmount } = render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("active-theme")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    unmount();

    localStorage.setItem(THEME_STORAGE_KEY, "light");
    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("active-theme")).toHaveTextContent("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");

    cleanup();
    localStorage.setItem(THEME_STORAGE_KEY, "sepia");
    expect(getSavedTheme()).toBe("light");
    expect(parseTheme("DARK")).toBe("light");
    expect(parseTheme("")).toBe("light");
    expect(parseTheme(null)).toBe("light");
    expect(parseTheme("dark")).toBe("dark");
    expect(parseTheme("light")).toBe("light");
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

    expect(document.documentElement).toHaveAttribute("data-theme", "light");

    await user.click(screen.getByRole("button", { name: "Toggle theme" }));
    expect(screen.getByTestId("active-theme")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    await user.click(screen.getByRole("button", { name: "Toggle theme" }));
    expect(screen.getByTestId("active-theme")).toHaveTextContent("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(reloadSpy).not.toHaveBeenCalled();

    // Syncs cross-tab localStorage updates.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: THEME_STORAGE_KEY,
          oldValue: "light",
          newValue: "dark",
          storageArea: localStorage,
        }),
      );
    });
    expect(screen.getByTestId("active-theme")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  });

  it("keeps theme-init.js and theme.ts in agreement for light, dark, invalid, missing, and storage failure", () => {
    const themeInitJs = readFileSync(resolve(__dirname, "../../public/theme-init.js"), "utf8");
    const runInit = () => {
      document.documentElement.removeAttribute("data-theme");
      new Function(themeInitJs)();
      return document.documentElement.getAttribute("data-theme");
    };

    const cases: Array<{ label: string; stored: string | null }> = [
      { label: "light", stored: "light" },
      { label: "dark", stored: "dark" },
      { label: "invalid sepia", stored: "sepia" },
      { label: "invalid case", stored: "DARK" },
      { label: "empty string", stored: "" },
      { label: "missing", stored: null },
    ];

    for (const c of cases) {
      localStorage.clear();
      if (c.stored !== null) {
        localStorage.setItem(THEME_STORAGE_KEY, c.stored);
      }
      const initResult = runInit();
      const tsSavedResult = getSavedTheme();
      const tsParseResult = parseTheme(c.stored);
      expect(initResult, `theme-init.js for ${c.label}`).toBe(tsParseResult);
      expect(tsSavedResult, `getSavedTheme() for ${c.label}`).toBe(tsParseResult);
    }

    // Storage failure falls back to light in both theme-init.js and getSavedTheme().
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(runInit()).toBe("light");
    expect(getSavedTheme()).toBe("light");
  });

  it("applies saved theme pre-paint in index.html without automatic OS dark-mode rules", () => {
    applyTheme("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");

    const indexHtml = readFileSync(resolve(__dirname, "../../index.html"), "utf8");
    const themeInitJs = readFileSync(resolve(__dirname, "../../public/theme-init.js"), "utf8");
    const stylesCss = readFileSync(resolve(__dirname, "../styles.css"), "utf8");

    expect(indexHtml).toContain('data-theme="light"');
    expect(indexHtml).toContain('<script src="/theme-init.js"></script>');
    expect(indexHtml).not.toMatch(/prefers-color-scheme/i);
    expect(themeInitJs).toContain(THEME_STORAGE_KEY);
    expect(themeInitJs).not.toMatch(/prefers-color-scheme/i);

    expect(stylesCss).toContain(':root[data-theme="light"]');
    expect(stylesCss).toContain(':root[data-theme="dark"]');
    expect(stylesCss).not.toMatch(/prefers-color-scheme\s*:\s*dark/i);
  });
});
