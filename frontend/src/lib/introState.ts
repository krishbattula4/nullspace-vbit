export const HAS_VISITED_STORAGE_KEY = "nullspace.hasVisited";
export const INTRO_SEEN_SESSION_KEY = "nullspace.introSeen";
export const INTRO_FADE_OUT_START_MS = 1000;
export const INTRO_DURATION_MS = 1300;
export const INTRO_REDUCED_DURATION_MS = 500;

function safeGetStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window[kind] ?? null;
  } catch {
    return null;
  }
}

export function hasVisitedApp(): boolean {
  try {
    return safeGetStorage("localStorage")?.getItem(HAS_VISITED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markAppVisited(): void {
  try {
    safeGetStorage("localStorage")?.setItem(HAS_VISITED_STORAGE_KEY, "1");
  } catch {
    // App navigation continues normally when storage is restricted.
  }
}

export function hasSeenIntroInSession(): boolean {
  try {
    return safeGetStorage("sessionStorage")?.getItem(INTRO_SEEN_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

export function markIntroSeenInSession(): void {
  try {
    safeGetStorage("sessionStorage")?.setItem(INTRO_SEEN_SESSION_KEY, "1");
  } catch {
    // Intro playback degrades gracefully when sessionStorage is unavailable.
  }
}

export function resolveIntroDestination(isAuthenticated: boolean): "/chat" | "/login" | "/register" {
  if (isAuthenticated) return "/chat";
  return hasVisitedApp() ? "/login" : "/register";
}

export function prefersReducedMotion(): boolean {
  try {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}
