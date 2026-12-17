import { clearSessionRedirectState, markSessionExpired } from "./authRedirect";
import { clearUserSessionStorage } from "./draftStore";

export const REFRESH_TOKEN_STORAGE_KEY = "nullspace.refresh";
export const USER_ID_STORAGE_KEY = "nullspace.user";
export const AUTH_REFRESH_LOCK_NAME = "nullspace-auth-refresh";
export const TERMINAL_AUTH_ERROR_CODES = new Set([
  "token_expired",
  "invalid_token",
  "refresh_reuse_detected",
]);

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:8000";

export type RefreshStorageKind = "local" | "session";

export interface AuthUser {
  user_id: string;
  username: string;
  display_name: string;
  created_at: string;
}

export interface TokenPairResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

export interface RegisterRequest {
  username: string;
  password: string;
  display_name?: string;
}

export class AuthError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly retryAfterSeconds: number | null;

  constructor(message: string, status: number, detail = "", retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
    Object.setPrototypeOf(this, AuthError.prototype);
  }
}

export function isTerminalAuthError(status: number, detail: string): boolean {
  return status === 401 && TERMINAL_AUTH_ERROR_CODES.has(detail);
}

// Access token lives strictly in module memory and is never persisted to browser storage.
let accessToken: string | null = null;
let refreshPromise: Promise<string> | null = null;
let refreshInvocationSeq = 0;
let activeRefreshId = 0;
let authFailureListener: (() => void) | null = null;
let offlineListener: ((offline: boolean) => void) | null = null;
let tokenEpoch = 0;
let tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function handleTimedRefreshFailure(err: unknown): void {
  notifyOffline(true);
  if (err instanceof AuthError && isTerminalAuthError(err.status, err.detail)) {
    clearTokens();
    notifyOffline(false);
    redirectToLogin();
    return;
  }
  const retrySeconds = err instanceof AuthError && err.status === 429 ? err.retryAfterSeconds ?? 1 : 30;
  if (tokenRefreshTimer !== null) clearTimeout(tokenRefreshTimer);
  tokenRefreshTimer = setTimeout(() => {
    tokenRefreshTimer = null;
    void refreshAccessToken().catch(handleTimedRefreshFailure);
  }, retrySeconds * 1000);
}

function scheduleTokenRefresh(expiresInSeconds: number): void {
  if (tokenRefreshTimer !== null) clearTimeout(tokenRefreshTimer);
  tokenRefreshTimer = setTimeout(() => {
    tokenRefreshTimer = null;
    void refreshAccessToken().catch(handleTimedRefreshFailure);
  }, Math.max(0, expiresInSeconds - 60) * 1000);
}

function retryAfterSeconds(res: Response): number | null {
  const value = res.headers.get("Retry-After");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(1, Math.ceil(seconds));
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(1, Math.ceil((date - Date.now()) / 1000));
}

function tooManyAttemptsMessage(seconds: number | null): string {
  return `Too many attempts. Try again in ${seconds ?? 30} seconds`;
}

function buildUrl(path: string): string {
  if (path.startsWith("http://") || path.startsWith("https://")) {
    return path;
  }
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${API_URL}${normalizedPath}`;
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof globalThis.localStorage === "undefined") {
      return null;
    }
    return globalThis.localStorage;
  } catch {
    return null;
  }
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

function getStorageByKind(kind: RefreshStorageKind): Storage | null {
  return kind === "local" ? getLocalStorage() : getSessionStorage();
}

// Marks a tab that signed in without "Keep me signed in". It stays after that session ends (and
// across reloads), so the tab never falls back to, or clears, the login that other tabs share.
export const SESSION_ONLY_TAB_KEY = "nullspace.session-only";

function isSessionOnlyTab(): boolean {
  return getSessionStorage()?.getItem(SESSION_ONLY_TAB_KEY) === "1";
}

function getRefreshTokenWithKind(): { token: string; storageKind: RefreshStorageKind } | null {
  const sessionToken = getSessionStorage()?.getItem(REFRESH_TOKEN_STORAGE_KEY);
  if (sessionToken) {
    return { token: sessionToken, storageKind: "session" };
  }
  if (isSessionOnlyTab()) {
    return null;
  }
  const localToken = getLocalStorage()?.getItem(REFRESH_TOKEN_STORAGE_KEY);
  if (localToken) {
    return { token: localToken, storageKind: "local" };
  }
  return null;
}

export function getRefreshStorageKind(): RefreshStorageKind | null {
  return getRefreshTokenWithKind()?.storageKind ?? null;
}

export function getAccessToken(): string | null {
  return accessToken;
}

export function getRefreshToken(): string | null {
  return getRefreshTokenWithKind()?.token ?? null;
}

export function setTokens(
  newAccessToken: string,
  newRefreshToken: string,
  keepSignedIn?: boolean,
  expiresInSeconds = 900,
): void {
  const resolvedKind: RefreshStorageKind =
    keepSignedIn !== undefined
      ? keepSignedIn
        ? "local"
        : "session"
      : (getRefreshStorageKind() ?? "local");

  tokenEpoch += 1;
  refreshPromise = null;
  activeRefreshId = 0;
  accessToken = newAccessToken;

  const target = getStorageByKind(resolvedKind);
  if (resolvedKind === "local") {
    getSessionStorage()?.removeItem(REFRESH_TOKEN_STORAGE_KEY);
    getSessionStorage()?.removeItem(SESSION_ONLY_TAB_KEY);
  } else {
    getSessionStorage()?.setItem(SESSION_ONLY_TAB_KEY, "1");
  }
  target?.setItem(REFRESH_TOKEN_STORAGE_KEY, newRefreshToken);
  scheduleTokenRefresh(expiresInSeconds);
}

export function clearTokens(): void {
  if (tokenRefreshTimer !== null) clearTimeout(tokenRefreshTimer);
  tokenRefreshTimer = null;
  tokenEpoch += 1;
  refreshPromise = null;
  activeRefreshId = 0;
  accessToken = null;
  const session = getSessionStorage();
  if (session?.getItem(REFRESH_TOKEN_STORAGE_KEY)) {
    session.setItem(SESSION_ONLY_TAB_KEY, "1");
    session.removeItem(REFRESH_TOKEN_STORAGE_KEY);
  } else if (!isSessionOnlyTab()) {
    getLocalStorage()?.removeItem(REFRESH_TOKEN_STORAGE_KEY);
  }
}

/** Registers a callback invoked when token refresh fails with a terminal 401 inside authFetch. */
export function setAuthFailureListener(listener: (() => void) | null): () => void {
  authFailureListener = listener;
  return () => {
    if (authFailureListener === listener) {
      authFailureListener = null;
    }
  };
}

/** Registers a callback invoked when network or 5xx errors change offline status. */
export function setOfflineStateListener(listener: ((offline: boolean) => void) | null): () => void {
  offlineListener = listener;
  return () => {
    if (offlineListener === listener) {
      offlineListener = null;
    }
  };
}

function notifyOffline(offline: boolean): void {
  offlineListener?.(offline);
}

function redirectToLogin(): void {
  const loc = globalThis.location;
  if (!loc) {
    markSessionExpired(null);
    authFailureListener?.();
    return;
  }
  if (loc.pathname === "/login") return;
  const currentDestination = `${loc.pathname ?? ""}${loc.search ?? ""}${loc.hash ?? ""}`;
  markSessionExpired(currentDestination);
  authFailureListener?.();
  if (typeof loc.assign === "function") {
    loc.assign("/login");
  } else {
    loc.href = "/login";
  }
}

async function parseErrorResponse(res: Response): Promise<{ detail: string; message: string }> {
  try {
    const body = (await res.clone().json()) as { detail?: unknown };
    if (typeof body?.detail === "string") {
      return { detail: body.detail, message: body.detail };
    }
    if (Array.isArray(body?.detail)) {
      const messages = body.detail
        .map((item) => {
          if (item && typeof item === "object" && "msg" in item) {
            const msg = (item as { msg?: unknown }).msg;
            return typeof msg === "string" ? msg : "";
          }
          return "";
        })
        .filter(Boolean);
      if (messages.length > 0) {
        return { detail: "validation_error", message: messages.join("; ") };
      }
    }
  } catch {
    // Response is not JSON; fall back to HTTP status below.
  }
  return { detail: "", message: `HTTP ${res.status}` };
}

async function runWithRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const nav = typeof globalThis.navigator !== "undefined" ? globalThis.navigator : undefined;
  if (nav?.locks && typeof nav.locks.request === "function") {
    return await nav.locks.request(AUTH_REFRESH_LOCK_NAME, fn);
  }
  return await fn();
}

/**
 * Rotates the single-use refresh token via POST /auth/refresh.
 * Uses Web Locks API for cross-tab coordination, re-reading the refresh token
 * inside the lock, and coalesces concurrent in-tab callers.
 */
export async function refreshAccessToken(): Promise<string> {
  if (refreshPromise) {
    return refreshPromise;
  }

  const invocationId = (refreshInvocationSeq += 1);
  activeRefreshId = invocationId;
  const clearPendingIfCurrent = () => {
    if (activeRefreshId === invocationId) {
      refreshPromise = null;
      activeRefreshId = 0;
    }
  };

  const pending = runWithRefreshLock(async () => {
    // Re-read the refresh token inside the lock so another tab's rotation or logout is respected.
    const stored = getRefreshTokenWithKind();
    if (!stored) {
      accessToken = null;
      clearPendingIfCurrent();
      throw new AuthError("No refresh token available", 401, "not_authenticated");
    }

    const startEpoch = tokenEpoch;

    let res: Response;
    try {
      res = await fetch(buildUrl("/auth/refresh"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: stored.token }),
      });
    } catch (err) {
      clearPendingIfCurrent();
      if (tokenEpoch !== startEpoch) {
        throw new AuthError("Session cleared during token refresh", 401, "not_authenticated");
      }
      // Network error: preserve refresh token and signal offline state.
      notifyOffline(true);
      throw new AuthError(
        err instanceof Error ? err.message : "Network error during token refresh",
        0,
        "network_error",
      );
    }

    if (!res.ok) {
      const { detail, message } = await parseErrorResponse(res);
      const retryAfter = res.status === 429 ? retryAfterSeconds(res) : null;
      clearPendingIfCurrent();
      if (tokenEpoch !== startEpoch) {
        throw new AuthError("Session cleared during token refresh", 401, "not_authenticated");
      }
      if (isTerminalAuthError(res.status, detail)) {
        clearTokens();
        notifyOffline(false);
      } else if (res.status >= 500) {
        notifyOffline(true);
      } else if (res.status === 429) {
        notifyOffline(true);
      }
      throw new AuthError(res.status === 429 ? tooManyAttemptsMessage(retryAfter) : message || "Token refresh failed", res.status, detail, retryAfter);
    }

    let data: Partial<TokenPairResponse>;
    try {
      data = (await res.json()) as Partial<TokenPairResponse>;
    } catch {
      clearPendingIfCurrent();
      if (tokenEpoch !== startEpoch) {
        throw new AuthError("Session cleared during token refresh", 401, "not_authenticated");
      }
      notifyOffline(true);
      throw new AuthError("Malformed refresh response", 500, "invalid_response");
    }

    if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string") {
      clearPendingIfCurrent();
      if (tokenEpoch !== startEpoch) {
        throw new AuthError("Session cleared during token refresh", 401, "not_authenticated");
      }
      notifyOffline(true);
      throw new AuthError("Malformed refresh response", 500, "invalid_response");
    }

    // If tokens were cleared (e.g. logout) while the refresh request was in flight, do not re-store them.
    if (tokenEpoch !== startEpoch) {
      clearPendingIfCurrent();
      throw new AuthError("Session cleared during token refresh", 401, "not_authenticated");
    }

    clearPendingIfCurrent();
    setTokens(data.access_token, data.refresh_token, stored.storageKind === "local", data.expires_in);
    notifyOffline(false);
    return data.access_token;
  }).finally(() => {
    clearPendingIfCurrent();
  });

  refreshPromise = pending;
  return pending;
}

/**
 * Authenticated fetch wrapper: injects Bearer access token and retries once
 * on HTTP 401 with detail "token_expired" after a single-flight refresh.
 * Preserves tokens and flags offline state on network or 5xx errors.
 */
export async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = buildUrl(path);

  const sendWithToken = async (token: string | null): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    try {
      const res = await fetch(url, { ...init, headers });
      if (res.status >= 500) {
        notifyOffline(true);
      } else if (res.ok) {
        notifyOffline(false);
      }
      return res;
    } catch (err) {
      notifyOffline(true);
      throw err;
    }
  };

  if (!accessToken && getRefreshToken()) {
    try {
      await refreshAccessToken();
    } catch (err) {
      if (err instanceof AuthError && isTerminalAuthError(err.status, err.detail) && !getRefreshToken()) {
        clearTokens();
        redirectToLogin();
      }
      throw err;
    }
  }

  const requestEpoch = tokenEpoch;
  const response = await sendWithToken(accessToken);
  if (response.status !== 401) {
    return response;
  }

  if (tokenEpoch !== requestEpoch) {
    return response;
  }

  const { detail } = await parseErrorResponse(response);
  if (detail !== "token_expired") {
    if (tokenEpoch === requestEpoch && isTerminalAuthError(response.status, detail)) {
      clearTokens();
      redirectToLogin();
    }
    return response;
  }

  try {
    const newAccessToken = await refreshAccessToken();
    const activeAccessToken = getAccessToken() ?? newAccessToken;
    if (!getAccessToken()) {
      return response;
    }
    return await sendWithToken(activeAccessToken);
  } catch (err) {
    if (err instanceof AuthError && isTerminalAuthError(err.status, err.detail) && !getRefreshToken()) {
      clearTokens();
      redirectToLogin();
      return response;
    }
    throw err;
  }
}

export async function registerUser(input: RegisterRequest): Promise<AuthUser> {
  const payload: RegisterRequest = {
    username: input.username,
    password: input.password,
  };
  if (input.display_name !== undefined && input.display_name.trim().length > 0) {
    payload.display_name = input.display_name.trim();
  }

  let res: Response;
  try {
    res = await fetch(buildUrl("/auth/register"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    notifyOffline(true);
    throw err;
  }

  if (res.status >= 500) {
    notifyOffline(true);
  } else if (res.ok) {
    notifyOffline(false);
  }

  if (!res.ok) {
    const { detail, message } = await parseErrorResponse(res);
    const retryAfter = res.status === 429 ? retryAfterSeconds(res) : null;
    throw new AuthError(res.status === 429 ? tooManyAttemptsMessage(retryAfter) : message, res.status, detail, retryAfter);
  }

  return (await res.json()) as AuthUser;
}

export async function loginUser(
  username: string,
  password: string,
  keepSignedIn = true,
): Promise<TokenPairResponse> {
  const trimmedUsername = username.trim();
  let res: Response;
  try {
    res = await fetch(buildUrl("/auth/login"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: trimmedUsername, password }),
    });
  } catch (err) {
    notifyOffline(true);
    throw err;
  }

  if (res.status >= 500) {
    notifyOffline(true);
  } else if (res.ok) {
    notifyOffline(false);
  }

  if (!res.ok) {
    const { detail, message } = await parseErrorResponse(res);
    const retryAfter = res.status === 429 ? retryAfterSeconds(res) : null;
    throw new AuthError(res.status === 429 ? tooManyAttemptsMessage(retryAfter) : message, res.status, detail, retryAfter);
  }

  const data = (await res.json()) as TokenPairResponse;
  setTokens(data.access_token, data.refresh_token, keepSignedIn, data.expires_in);
  return data;
}

export async function fetchCurrentUser(): Promise<AuthUser> {
  const res = await authFetch("/auth/me", { method: "GET" });
  if (!res.ok) {
    const { detail, message } = await parseErrorResponse(res);
    throw new AuthError(message, res.status, detail);
  }
  return (await res.json()) as AuthUser;
}

/**
 * Fetches /auth/me directly with the provided access token without triggering
 * browser redirects (used during startup session restoration).
 */
export async function fetchCurrentUserDirect(token: string): Promise<AuthUser> {
  let res: Response;
  try {
    res = await fetch(buildUrl("/auth/me"), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (err) {
    notifyOffline(true);
    throw new AuthError(
      err instanceof Error ? err.message : "Network error fetching current user",
      0,
      "network_error",
    );
  }

  if (!res.ok) {
    const { detail, message } = await parseErrorResponse(res);
    if (isTerminalAuthError(res.status, detail)) {
      clearTokens();
      notifyOffline(false);
    } else if (res.status >= 500) {
      notifyOffline(true);
    }
    throw new AuthError(message, res.status, detail);
  }

  notifyOffline(false);
  return (await res.json()) as AuthUser;
}

export async function logoutUser(userId?: string): Promise<void> {
  const storageKind = getRefreshStorageKind();
  let resolvedUserId = userId ?? null;
  if (!resolvedUserId && storageKind === "local") {
    try {
      resolvedUserId = getLocalStorage()?.getItem(USER_ID_STORAGE_KEY) ?? null;
    } catch {
      resolvedUserId = null;
    }
  }
  const refreshToken = getRefreshToken();
  clearTokens();
  clearSessionRedirectState();
  if (resolvedUserId) {
    clearUserSessionStorage(resolvedUserId);
  }
  notifyOffline(false);

  if (!refreshToken) {
    return;
  }

  try {
    await fetch(buildUrl("/auth/logout"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
  } catch {
    // Always clear local tokens even when the backend logout request fails.
  }
}
