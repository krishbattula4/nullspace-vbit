import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  THEME_STORAGE_KEY,
  applyTheme,
  getSavedTheme,
  parseTheme,
  persistTheme,
  type Theme,
} from "./theme";

export interface ThemeContextValue {
  theme: Theme;
  setTheme: (next: Theme) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function useThemeController(enabled: boolean): ThemeContextValue {
  const [theme, setThemeState] = useState<Theme>(() => getSavedTheme());

  useEffect(() => {
    if (!enabled) return;
    applyTheme(theme);
  }, [enabled, theme]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== THEME_STORAGE_KEY) {
        return;
      }
      const next = parseTheme(event.newValue);
      setThemeState(next);
      applyTheme(next);
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [enabled]);

  const setTheme = useCallback((next: Theme) => {
    const resolved = parseTheme(next);
    setThemeState(resolved);
    persistTheme(resolved);
    applyTheme(resolved);
  }, []);

  const toggleTheme = useCallback(() => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
  }, [theme, setTheme]);

  return useMemo(
    () => ({
      theme,
      setTheme,
      toggleTheme,
    }),
    [theme, setTheme, toggleTheme],
  );
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const value = useThemeController(true);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  const standalone = useThemeController(ctx === null);
  return ctx ?? standalone;
}
