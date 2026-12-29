export const DEFAULT_POST_LOGIN_PATH = "/chat";
export const SESSION_EXPIRED_MESSAGE = "Your session ended, please log in again";
export const SESSION_EXPIRED_STORAGE_KEY = "nullspace.session-expired";
export const RETURN_TO_STORAGE_KEY = "nullspace.return-to";

const VALID_ORIGIN = "https://nullspace.local";
const ENCODED_SLASH_RE = /%(?:2f|5c)/i;
export const INVITE_USERNAME_RE = /^[A-Za-z0-9_]{3,32}$/;

function hasControlOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof globalThis.sessionStorage === "undefined") {
      return null;
    }
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Validates that a post-login return destination is a safe internal application route
 * (`/chat`, `/chat/<conversationId>`, `/chat/<conversationId>/verify`, `/audit`,
 * `/backup`, or `/invite/<username>`). Rejects external URLs, protocol-relative URLs,
 * backslashes, control characters, and auth routes.
 */
export function validateReturnDestination(candidate: string | null | undefined): string | null {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return null;
  }
  if (candidate !== candidate.trim() || hasControlOrBackslash(candidate)) {
    return null;
  }
  if (!candidate.startsWith("/") || candidate.startsWith("//")) {
    return null;
  }
  if (ENCODED_SLASH_RE.test(candidate)) {
    return null;
  }

  const rawPathname = candidate.split(/[?#]/, 1)[0];
  const rawSegments = rawPathname.split("/");
  if (rawSegments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate, VALID_ORIGIN);
  } catch {
    return null;
  }

  if (parsed.origin !== VALID_ORIGIN || parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  const normalizedPathname =
    parsed.pathname === "/chat/" ? DEFAULT_POST_LOGIN_PATH : parsed.pathname;

  if (
    normalizedPathname === DEFAULT_POST_LOGIN_PATH ||
    normalizedPathname === "/audit" ||
    normalizedPathname === "/backup"
  ) {
    return `${normalizedPathname}${parsed.search}${parsed.hash}`;
  }

  if (normalizedPathname.startsWith("/chat/")) {
    const segments = normalizedPathname.slice("/chat/".length).split("/");
    const isChatConversation = segments.length === 1;
    const isChatVerify = segments.length === 2 && segments[1] === "verify";
    if (!isChatConversation && !isChatVerify) {
      return null;
    }
    const segment = segments[0];
    if (segment.length === 0) {
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return null;
    }
    return `${normalizedPathname}${parsed.search}${parsed.hash}`;
  }

  if (normalizedPathname.startsWith("/invite/")) {
    const username = normalizedPathname.slice("/invite/".length);
    if (!INVITE_USERNAME_RE.test(username)) {
      return null;
    }
    return `${normalizedPathname}${parsed.search}${parsed.hash}`;
  }

  return null;
}

export function extractReturnDestinationFromState(state: unknown): string | null {
  if (!state || typeof state !== "object") {
    return null;
  }
  const from = (state as { from?: unknown }).from;
  if (typeof from === "string") {
    return from;
  }
  if (!from || typeof from !== "object") {
    return null;
  }
  const { pathname, search, hash } = from as {
    pathname?: unknown;
    search?: unknown;
    hash?: unknown;
  };
  if (typeof pathname !== "string") {
    return null;
  }
  const safeSearch = typeof search === "string" ? search : "";
  const safeHash = typeof hash === "string" ? hash : "";
  return `${pathname}${safeSearch}${safeHash}`;
}

export function extractSessionExpiredFromState(state: unknown): boolean {
  return Boolean(
    state &&
      typeof state === "object" &&
      (state as { sessionExpired?: unknown }).sessionExpired === true,
  );
}

/**
 * Records that the user's session ended due to auth failure, storing a validated
 * return URL in sessionStorage so it survives full-page redirects to `/login`.
 */
export function markSessionExpired(returnTo?: string | null): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(SESSION_EXPIRED_STORAGE_KEY, "1");
    const safeReturnTo = validateReturnDestination(returnTo);
    if (safeReturnTo) {
      storage.setItem(RETURN_TO_STORAGE_KEY, safeReturnTo);
    } else {
      storage.removeItem(RETURN_TO_STORAGE_KEY);
    }
  } catch {
    // Browser storage may be unavailable in restricted contexts.
  }
}

export function readSessionExpiredFlag(): boolean {
  try {
    return getSessionStorage()?.getItem(SESSION_EXPIRED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function readStoredReturnDestination(): string | null {
  try {
    return validateReturnDestination(getSessionStorage()?.getItem(RETURN_TO_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function clearSessionRedirectState(): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(SESSION_EXPIRED_STORAGE_KEY);
    storage.removeItem(RETURN_TO_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

export function storeReturnDestination(returnTo: string | null | undefined): string | null {
  const safeReturnTo = validateReturnDestination(returnTo);
  if (!safeReturnTo) {
    return null;
  }
  const storage = getSessionStorage();
  if (!storage) {
    return safeReturnTo;
  }
  try {
    storage.setItem(RETURN_TO_STORAGE_KEY, safeReturnTo);
  } catch {
    // Browser storage may be unavailable in restricted contexts.
  }
  return safeReturnTo;
}

export function getReturnDestinationFromLocation(location: {
  state?: unknown;
  search?: string;
}): string | null {
  const fromState = validateReturnDestination(extractReturnDestinationFromState(location.state));
  if (fromState) {
    return fromState;
  }

  if (typeof location.search === "string" && location.search.length > 0) {
    const params = new URLSearchParams(location.search);
    const nextParam = params.get("next") ?? params.get("returnTo");
    if (nextParam !== null) {
      return validateReturnDestination(nextParam);
    }
  }

  return null;
}

export function getExplicitReturnDestination(location: {
  state?: unknown;
  search?: string;
}): string | null {
  const fromLocation = getReturnDestinationFromLocation(location);
  if (fromLocation) {
    return fromLocation;
  }

  if (typeof location.search === "string" && location.search.length > 0) {
    const params = new URLSearchParams(location.search);
    if (params.has("next") || params.has("returnTo")) {
      return null;
    }
  }

  return readStoredReturnDestination();
}

export function resolvePostLoginDestination(location: {
  state?: unknown;
  search?: string;
}): string {
  const fromState = validateReturnDestination(extractReturnDestinationFromState(location.state));
  if (fromState) {
    return fromState;
  }

  if (typeof location.search === "string" && location.search.length > 0) {
    const params = new URLSearchParams(location.search);
    const nextParam = params.get("next") ?? params.get("returnTo");
    if (nextParam !== null) {
      return validateReturnDestination(nextParam) ?? DEFAULT_POST_LOGIN_PATH;
    }
  }

  return readStoredReturnDestination() ?? DEFAULT_POST_LOGIN_PATH;
}
