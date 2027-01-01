export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "nullspace.theme";
export const DEFAULT_THEME: Theme = "light";

export function parseTheme(raw: unknown): Theme {
  if (raw === "light" || raw === "dark") {
    return raw;
  }
  return DEFAULT_THEME;
}

export function getSavedTheme(): Theme {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
      return DEFAULT_THEME;
    }
    return parseTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

export function applyTheme(theme: Theme): void {
  if (typeof document === "undefined" || !document.documentElement) {
    return;
  }
  document.documentElement.setAttribute("data-theme", theme);
}

export function persistTheme(theme: Theme): void {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
      return;
    }
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage failures so in-memory theme toggling still works.
  }
}
