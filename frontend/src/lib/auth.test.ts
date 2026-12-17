// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { MessageStore } from "../store/messageStore";
import {
  AUTH_REFRESH_LOCK_NAME,
  REFRESH_TOKEN_STORAGE_KEY,
  authFetch,
  clearTokens,
  getAccessToken,
  getRefreshToken,
  loginUser,
  logoutUser,
  refreshAccessToken,
  setOfflineStateListener,
  setTokens,
} from "./auth";
import {
  RETURN_TO_STORAGE_KEY,
  SESSION_EXPIRED_STORAGE_KEY,
  markSessionExpired,
} from "./authRedirect";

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

describe("auth token management", () => {
  let locationAssignSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
    document.cookie = "";
    locationAssignSpy = vi.fn();
    vi.stubGlobal("location", {
      pathname: "/chat",
      href: "http://localhost:5173/chat",
      assign: locationAssignSpy,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("stores the access token only in memory and refresh token in localStorage under nullspace.refresh", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        access_token: "mem-access-token",
        refresh_token: "persisted-refresh-token",
        token_type: "bearer",
        expires_in: 900,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await loginUser("alice", "correct_horse_battery_staple");

    expect(getAccessToken()).toBe("mem-access-token");
    expect(getRefreshToken()).toBe("persisted-refresh-token");
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("persisted-refresh-token");
    expect(localStorage.length).toBe(1);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");

    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key) {
        expect(localStorage.getItem(key)).not.toContain("mem-access-token");
      }
    }
  });

  it("refreshes automatically 60 seconds before the access token expires", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "short-access", refresh_token: "short-refresh", token_type: "bearer", expires_in: 62 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "renewed-access", refresh_token: "renewed-refresh", token_type: "bearer", expires_in: 900 }));
    vi.stubGlobal("fetch", fetchMock);

    await loginUser("alice", "password");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAccessToken()).toBe("renewed-access");
  });

  it("adds Authorization: Bearer <access_token> header in authFetch", async () => {
    setTokens("access-123", "refresh-123");

    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await authFetch("/auth/me", {
      method: "GET",
      headers: { "X-Custom": "yes" },
    });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/auth\/me$/);
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer access-123");
    expect(headers.get("X-Custom")).toBe("yes");
  });

  it("refreshes on HTTP 401 token_expired and retries the original request exactly once", async () => {
    setTokens("expired-access", "refresh-1");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401))
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "fresh-access",
          refresh_token: "refresh-2",
          token_type: "bearer",
          expires_in: 900,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ user_id: "u1", username: "alice" }, 200));
    vi.stubGlobal("fetch", fetchMock);

    const res = await authFetch("/auth/me");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: "u1", username: "alice" });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/auth\/me$/);
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/auth\/refresh$/);
    expect(fetchMock.mock.calls[2][0]).toMatch(/\/auth\/me$/);

    const retryHeaders = new Headers((fetchMock.mock.calls[2][1] as RequestInit).headers);
    expect(retryHeaders.get("Authorization")).toBe("Bearer fresh-access");
    expect(getAccessToken()).toBe("fresh-access");
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("refresh-2");
  });

  it("never retries indefinitely when the retried request also returns 401 token_expired", async () => {
    setTokens("expired-access", "refresh-1");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401))
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "still-bad-access",
          refresh_token: "refresh-2",
          token_type: "bearer",
          expires_in: 900,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401));
    vi.stubGlobal("fetch", fetchMock);

    const res = await authFetch("/conversations");

    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(locationAssignSpy).not.toHaveBeenCalled();
  });

  it("clears tokens and redirects to /login when refresh fails after token_expired", async () => {
    setTokens("expired-access", "revoked-refresh");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401))
      .mockResolvedValueOnce(jsonResponse({ detail: "refresh_reuse_detected" }, 401));
    vi.stubGlobal("fetch", fetchMock);

    const res = await authFetch("/auth/me");

    expect(res.status).toBe(401);
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    expect(locationAssignSpy).toHaveBeenCalledTimes(1);
    expect(locationAssignSpy).toHaveBeenCalledWith("/login");
    expect(sessionStorage.getItem(SESSION_EXPIRED_STORAGE_KEY)).toBe("1");
    expect(sessionStorage.getItem(RETURN_TO_STORAGE_KEY)).toBe("/chat");
  });

  it("preserves /chat/:conversationId in sessionStorage on session expiry and clears expiry state on logout", async () => {
    vi.stubGlobal("location", {
      pathname: "/chat/conv-expiry-99",
      search: "",
      hash: "",
      href: "http://localhost:5173/chat/conv-expiry-99",
      assign: locationAssignSpy,
    });
    setTokens("expired-access", "revoked-refresh");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401))
      .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401));
    vi.stubGlobal("fetch", fetchMock);

    const res = await authFetch("/conversations");

    expect(res.status).toBe(401);
    expect(locationAssignSpy).toHaveBeenCalledWith("/login");
    expect(sessionStorage.getItem(SESSION_EXPIRED_STORAGE_KEY)).toBe("1");
    expect(sessionStorage.getItem(RETURN_TO_STORAGE_KEY)).toBe("/chat/conv-expiry-99");

    // Normal logout clears any stored session expiry marker and return destination.
    markSessionExpired("/chat/conv-expiry-99");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 })));
    await logoutUser();
    expect(sessionStorage.getItem(SESSION_EXPIRED_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(RETURN_TO_STORAGE_KEY)).toBeNull();
  });

  it("deduplicates five simultaneous refresh calls into one /auth/refresh request and clears shared promise afterwards", async () => {
    setTokens("old-access", "refresh-single-use-1");

    const firstRefreshDeferred = createDeferred<Response>();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => firstRefreshDeferred.promise)
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "access-3",
          refresh_token: "refresh-single-use-3",
          token_type: "bearer",
          expires_in: 900,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const concurrentCalls = [
      refreshAccessToken(),
      refreshAccessToken(),
      refreshAccessToken(),
      refreshAccessToken(),
      refreshAccessToken(),
    ];

    expect(fetchMock).toHaveBeenCalledTimes(1);

    firstRefreshDeferred.resolve(
      jsonResponse({
        access_token: "access-2",
        refresh_token: "refresh-single-use-2",
        token_type: "bearer",
        expires_in: 900,
      }),
    );

    const results = await Promise.all(concurrentCalls);
    expect(results).toEqual(["access-2", "access-2", "access-2", "access-2", "access-2"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      refresh_token: "refresh-single-use-1",
    });

    // Shared promise was cleared after completion; next refresh uses the rotated refresh token.
    const nextToken = await refreshAccessToken();
    expect(nextToken).toBe("access-3");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body))).toEqual({
      refresh_token: "refresh-single-use-2",
    });
  });

  it("clears local tokens during logout even if the server logout request fails", async () => {
    setTokens("access-token", "refresh-token-to-revoke");

    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(logoutUser()).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/auth\/logout$/);
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      refresh_token: "refresh-token-to-revoke",
    });
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it("stores refresh token in sessionStorage when keepSignedIn is false and preserves storage tier on refresh", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "session-access-1",
          refresh_token: "session-refresh-1",
          token_type: "bearer",
          expires_in: 900,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "session-access-2",
          refresh_token: "session-refresh-2",
          token_type: "bearer",
          expires_in: 900,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await loginUser("alice", "correct_horse_battery_staple", false);

    expect(getAccessToken()).toBe("session-access-1");
    expect(getRefreshToken()).toBe("session-refresh-1");
    expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-refresh-1");
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();

    const newAccess = await refreshAccessToken();
    expect(newAccess).toBe("session-access-2");
    expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-refresh-2");
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it("only clears tokens on 401 with token_expired, invalid_token, or refresh_reuse_detected", async () => {
    const terminalCodes = ["token_expired", "invalid_token", "refresh_reuse_detected"];
    for (const code of terminalCodes) {
      setTokens("acc", "ref", false);
      const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ detail: code }, 401));
      vi.stubGlobal("fetch", fetchMock);

      await expect(refreshAccessToken()).rejects.toThrow();
      expect(getAccessToken()).toBeNull();
      expect(getRefreshToken()).toBeNull();
      expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    }

    // Non-terminal 401 detail must NOT clear tokens.
    setTokens("acc-keep", "ref-keep", true);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "temporarily_unavailable" }, 401)),
    );
    await expect(refreshAccessToken()).rejects.toThrow();
    expect(getAccessToken()).toBe("acc-keep");
    expect(getRefreshToken()).toBe("ref-keep");
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("ref-keep");
  });

  it("preserves tokens and signals offline state on network errors and 5xx responses", async () => {
    const offlineEvents: boolean[] = [];
    const unsubscribe = setOfflineStateListener((offline) => {
      offlineEvents.push(offline);
    });

    try {
      setTokens("expired-access", "keep-refresh", true);

      // 1. 503 during refresh in authFetch preserves tokens and does not redirect.
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401))
        .mockResolvedValueOnce(jsonResponse({ detail: "service_unavailable" }, 503));
      vi.stubGlobal("fetch", fetchMock);

      await expect(authFetch("/auth/me")).rejects.toMatchObject({ status: 503 });
      expect(getAccessToken()).toBe("expired-access");
      expect(getRefreshToken()).toBe("keep-refresh");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("keep-refresh");
      expect(locationAssignSpy).not.toHaveBeenCalled();
      expect(offlineEvents).toContain(true);

      // 2. Network error during refresh preserves tokens and signals offline.
      vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")));
      await expect(refreshAccessToken()).rejects.toMatchObject({
        status: 0,
        detail: "network_error",
      });
      expect(getRefreshToken()).toBe("keep-refresh");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("keep-refresh");
      expect(locationAssignSpy).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("uses Web Locks API and re-reads the refresh token inside the lock", async () => {
    localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "pre-lock-stale-token");

    const lockWaitDeferred = createDeferred<void>();
    const locksRequestSpy = vi.fn(
      async (name: string, callback: () => Promise<string>): Promise<string> => {
        expect(name).toBe(AUTH_REFRESH_LOCK_NAME);
        await lockWaitDeferred.promise;
        return await callback();
      },
    );

    vi.stubGlobal("navigator", {
      locks: { request: locksRequestSpy },
    });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        access_token: "new-access",
        refresh_token: "new-refresh",
        token_type: "bearer",
        expires_in: 900,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const refreshPromise = refreshAccessToken();
    expect(locksRequestSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    // Simulate another tab rotating the refresh token in storage before this tab acquires the lock.
    localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, "rotated-by-other-tab");
    lockWaitDeferred.resolve();

    const result = await refreshPromise;
    expect(result).toBe("new-access");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      refresh_token: "rotated-by-other-tab",
    });
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("new-refresh");
  });

  it("does not repopulate tokens if logout occurs while refresh is in flight", async () => {
    setTokens("old-access", "refresh-1", true);

    const refreshDeferred = createDeferred<Response>();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => refreshDeferred.promise)
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const pendingRefresh = refreshAccessToken();
    await logoutUser();

    refreshDeferred.resolve(
      jsonResponse({
        access_token: "stale-new-access",
        refresh_token: "stale-new-refresh",
        token_type: "bearer",
        expires_in: 900,
      }),
    );

    await expect(pendingRefresh).rejects.toThrow();
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it("preserves IndexedDB signal and message encryption databases during logout", async () => {
    const userId = `logout-preserve-${Date.now()}`;
    const signalStore = new IndexedDBSignalStore(userId);
    const messageStore = new MessageStore(userId);
    const deleteDbSpy = vi.spyOn(indexedDB, "deleteDatabase");

    try {
      await signalStore.setLocalRegistrationId(4242);
      await signalStore.storeSession("bob.1", "serialized-signal-session");
      await messageStore.putMessage({
        id: "msg-1",
        conversationId: "conv-1",
        senderId: userId,
        createdAt: "2026-12-09T10:00:00.000Z",
        status: "SENT",
        currentVersion: 1,
      });

      setTokens("access-token", "refresh-token", true);
      vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("Network down")));

      await logoutUser();

      expect(getAccessToken()).toBeNull();
      expect(getRefreshToken()).toBeNull();
      expect(deleteDbSpy).not.toHaveBeenCalled();
      expect(await signalStore.getLocalRegistrationId()).toBe(4242);
      expect(await signalStore.loadSession("bob.1")).toBe("serialized-signal-session");
      expect(await messageStore.getMessage("msg-1")).toMatchObject({ id: "msg-1" });
    } finally {
      deleteDbSpy.mockRestore();
      await signalStore.wipe();
      await messageStore.wipe();
    }
  });

  it("keeps rotated access token in memory only and preserves sessionStorage across authFetch 401 refresh", async () => {
    setTokens("expired-session-access", "session-refresh-1", false);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ detail: "token_expired" }, 401))
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "rotated-mem-access",
          refresh_token: "session-refresh-2",
          token_type: "bearer",
          expires_in: 900,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 200));
    vi.stubGlobal("fetch", fetchMock);

    const res = await authFetch("/conversations");
    expect(res.status).toBe(200);
    expect(getAccessToken()).toBe("rotated-mem-access");
    expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("session-refresh-2");
    expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).not.toContain("rotated-mem-access");
    expect(document.cookie).toBe("");
  });

  it("does not clear tokens on non-terminal 401 or 403 responses in authFetch", async () => {
    setTokens("acc-keep", "ref-keep", false);

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ detail: "not_authenticated" }, 401))
        .mockResolvedValueOnce(jsonResponse({ detail: "user_mismatch" }, 403)),
    );

    const r401 = await authFetch("/conversations");
    expect(r401.status).toBe(401);
    expect(getAccessToken()).toBe("acc-keep");
    expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("ref-keep");
    expect(locationAssignSpy).not.toHaveBeenCalled();

    const r403 = await authFetch("/keys/bundle");
    expect(r403.status).toBe(403);
    expect(getAccessToken()).toBe("acc-keep");
    expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("ref-keep");
    expect(locationAssignSpy).not.toHaveBeenCalled();
  });

  it("skips refresh when another tab clears the refresh token while waiting for the Web Lock", async () => {
    setTokens("stale-access", "pre-lock-token", true);

    const lockWaitDeferred = createDeferred<void>();
    const locksRequestSpy = vi.fn(
      async (_name: string, callback: () => Promise<string>): Promise<string> => {
        await lockWaitDeferred.promise;
        return await callback();
      },
    );
    vi.stubGlobal("navigator", { locks: { request: locksRequestSpy } });

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const pending = refreshAccessToken();
    // Simulate another tab logging out before this tab acquires the lock.
    localStorage.removeItem(REFRESH_TOKEN_STORAGE_KEY);
    lockWaitDeferred.resolve();

    await expect(pending).rejects.toMatchObject({ status: 401, detail: "not_authenticated" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getAccessToken()).toBeNull();
  });

  it("ignores stale refresh errors and resets coalesced promise if logout and re-login happen mid-refresh", async () => {
    const offlineEvents: boolean[] = [];
    const unsubscribe = setOfflineStateListener((offline) => {
      offlineEvents.push(offline);
    });

    try {
      setTokens("old-access", "old-refresh", true);
      const staleRefreshDeferred = createDeferred<Response>();

      const fetchMock = vi
        .fn()
        .mockImplementationOnce(() => staleRefreshDeferred.promise)
        .mockResolvedValueOnce(new Response(null, { status: 204 })) // logout
        .mockResolvedValueOnce(
          jsonResponse({
            access_token: "new-login-access",
            refresh_token: "new-login-refresh",
            token_type: "bearer",
            expires_in: 900,
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            access_token: "new-rotated-access",
            refresh_token: "new-rotated-refresh",
            token_type: "bearer",
            expires_in: 900,
          }),
        );
      vi.stubGlobal("fetch", fetchMock);

      const staleRefresh = refreshAccessToken();
      await logoutUser();
      await loginUser("alice", "correct_horse_battery_staple", true);

      // New refresh must not coalesce onto the pre-logout refresh promise.
      const freshAccess = await refreshAccessToken();
      expect(freshAccess).toBe("new-rotated-access");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("new-rotated-refresh");

      // Now the stale pre-logout refresh resolves with a terminal 401: must NOT clear new session.
      offlineEvents.length = 0;
      staleRefreshDeferred.resolve(jsonResponse({ detail: "invalid_token" }, 401));
      await expect(staleRefresh).rejects.toMatchObject({
        status: 401,
        detail: "not_authenticated",
      });

      expect(getAccessToken()).toBe("new-rotated-access");
      expect(localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("new-rotated-refresh");
      expect(offlineEvents).not.toContain(true);
    } finally {
      unsubscribe();
    }
  });

  it("trims leading and trailing whitespace from username in loginUser", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        access_token: "trimmed-access",
        refresh_token: "trimmed-refresh",
        token_type: "bearer",
        expires_in: 900,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await loginUser("  alice  ", "correct_horse_battery_staple", false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      username: "alice",
      password: "correct_horse_battery_staple",
    });
  });

  it("clears local tokens during logout even if the server returns HTTP 500", async () => {
    setTokens("access-500", "refresh-500", false);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "err" }, 500)));

    await expect(logoutUser()).resolves.toBeUndefined();
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(sessionStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
  });
});

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("cross-tab session isolation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
  });

  async function setupTwoTabs() {
    const sharedLocalStorage = createMemoryStorage();
    const sessionA = createMemoryStorage();
    const sessionB = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedLocalStorage);

    vi.stubGlobal("sessionStorage", sessionA);
    vi.resetModules();
    const tabA = await import("./auth");

    vi.stubGlobal("sessionStorage", sessionB);
    vi.resetModules();
    const tabB = await import("./auth");

    const runInTab = <T>(session: Storage, fn: () => T): T => {
      vi.stubGlobal("sessionStorage", session);
      return fn();
    };

    const cleanupTabs = () => {
      runInTab(sessionA, () => tabA.clearTokens());
      runInTab(sessionB, () => tabB.clearTokens());
    };

    return { sharedLocalStorage, sessionA, sessionB, tabA, tabB, runInTab, cleanupTabs };
  }

  it("refreshes a session-only tab with its own token after another tab signs in persistently", async () => {
    const { sessionA, sessionB, tabA, tabB, runInTab, cleanupTabs } = await setupTwoTabs();
    const refreshBodies: Array<{ refresh_token: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/login")) {
        const body = JSON.parse(String(init?.body)) as { username: string };
        return jsonResponse({
          access_token: `${body.username}-access-1`,
          refresh_token: `${body.username}-refresh-1`,
          token_type: "bearer",
          expires_in: 900,
        });
      }
      if (url.endsWith("/auth/refresh")) {
        const body = JSON.parse(String(init?.body)) as { refresh_token: string };
        refreshBodies.push(body);
        return jsonResponse({
          access_token: "alice-access-2",
          refresh_token: "alice-refresh-2",
          token_type: "bearer",
          expires_in: 900,
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await runInTab(sessionA, () => tabA.loginUser("alice", "correct_horse_battery_staple", false));
      await runInTab(sessionB, () => tabB.loginUser("bob", "correct_horse_battery_staple", true));

      const refreshedAccess = await runInTab(sessionA, () => tabA.refreshAccessToken());
      expect(refreshedAccess).toBe("alice-access-2");
      expect(refreshBodies).toEqual([{ refresh_token: "alice-refresh-1" }]);
      expect(runInTab(sessionA, () => tabA.getAccessToken())).toBe("alice-access-2");
      expect(runInTab(sessionA, () => tabA.getRefreshToken())).toBe("alice-refresh-2");
    } finally {
      cleanupTabs();
    }
  });

  it("does not remove the other tab's localStorage token when a session-only tab refreshes", async () => {
    const { sharedLocalStorage, sessionA, sessionB, tabA, tabB, runInTab, cleanupTabs } =
      await setupTwoTabs();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/login")) {
        const body = JSON.parse(String(init?.body)) as { username: string };
        return jsonResponse({
          access_token: `${body.username}-access-1`,
          refresh_token: `${body.username}-refresh-1`,
          token_type: "bearer",
          expires_in: 900,
        });
      }
      if (url.endsWith("/auth/refresh")) {
        return jsonResponse({
          access_token: "alice-access-2",
          refresh_token: "alice-refresh-2",
          token_type: "bearer",
          expires_in: 900,
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await runInTab(sessionA, () => tabA.loginUser("alice", "correct_horse_battery_staple", false));
      await runInTab(sessionB, () => tabB.loginUser("bob", "correct_horse_battery_staple", true));

      await runInTab(sessionA, () => tabA.refreshAccessToken());

      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("bob-refresh-1");
      expect(sessionA.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("alice-refresh-2");
    } finally {
      cleanupTabs();
    }
  });

  it("does not remove the other tab's localStorage token on session-only logout or clearTokens", async () => {
    const { sharedLocalStorage, sessionA, sessionB, tabA, tabB, runInTab, cleanupTabs } =
      await setupTwoTabs();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/login")) {
        const body = JSON.parse(String(init?.body)) as { username: string };
        return jsonResponse({
          access_token: `${body.username}-access-1`,
          refresh_token: `${body.username}-refresh-1`,
          token_type: "bearer",
          expires_in: 900,
        });
      }
      if (url.endsWith("/auth/logout")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await runInTab(sessionA, () => tabA.loginUser("alice", "correct_horse_battery_staple", false));
      await runInTab(sessionB, () => tabB.loginUser("bob", "correct_horse_battery_staple", true));

      await runInTab(sessionA, () => tabA.logoutUser());
      expect(sessionA.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("bob-refresh-1");

      // Also verify clearTokens() directly when a session-only token is active.
      runInTab(sessionA, () => tabA.setTokens("alice-access-2", "alice-refresh-2", false));
      runInTab(sessionA, () => tabA.clearTokens());
      expect(sessionA.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("bob-refresh-1");
    } finally {
      cleanupTabs();
    }
  });

  it("still rotates and removes the localStorage token for a persistent session", async () => {
    const { sharedLocalStorage, sessionB, tabB, runInTab, cleanupTabs } = await setupTwoTabs();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/auth/login")) {
        return jsonResponse({
          access_token: "bob-access-1",
          refresh_token: "bob-refresh-1",
          token_type: "bearer",
          expires_in: 900,
        });
      }
      if (url.endsWith("/auth/refresh")) {
        return jsonResponse({
          access_token: "bob-access-2",
          refresh_token: "bob-refresh-2",
          token_type: "bearer",
          expires_in: 900,
        });
      }
      if (url.endsWith("/auth/logout")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await runInTab(sessionB, () => tabB.loginUser("bob", "correct_horse_battery_staple", true));
      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("bob-refresh-1");
      expect(sessionB.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();

      const refreshed = await runInTab(sessionB, () => tabB.refreshAccessToken());
      expect(refreshed).toBe("bob-access-2");
      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("bob-refresh-2");

      await runInTab(sessionB, () => tabB.logoutUser());
      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
      expect(runInTab(sessionB, () => tabB.getAccessToken())).toBeNull();
    } finally {
      cleanupTabs();
    }
  });

  // Alice is session-only in tab A, Bob is persistent in tab B; then the server rejects Alice.
  async function rejectedSessionTab() {
    const tabs = await setupTwoTabs();
    const { sessionA, sessionB, tabA, tabB, runInTab } = tabs;
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/auth/refresh")) {
          sent.push((JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token);
        }
        return jsonResponse({ detail: "token_expired" }, 401);
      }),
    );
    runInTab(sessionA, () => tabA.setTokens("alice-access", "alice-refresh", false));
    runInTab(sessionB, () => tabB.setTokens("bob-access", "bob-refresh", true));
    await expect(runInTab(sessionA, () => tabA.refreshAccessToken())).rejects.toThrow();
    return { ...tabs, sent };
  }

  it("keeps the other tab's login when a rejected session-only tab is cleared twice", async () => {
    const { sharedLocalStorage, sessionA, tabA, runInTab, cleanupTabs } = await rejectedSessionTab();
    try {
      runInTab(sessionA, () => tabA.clearTokens());
      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBe("bob-refresh");
    } finally {
      cleanupTabs();
    }
  });

  it("never falls back to the other user's token after a session-only tab loses its session", async () => {
    const { sessionA, tabA, runInTab, sent, cleanupTabs } = await rejectedSessionTab();
    try {
      expect(runInTab(sessionA, () => tabA.getRefreshToken())).toBeNull();
      await expect(runInTab(sessionA, () => tabA.refreshAccessToken())).rejects.toThrow();
      expect(sent).toEqual(["alice-refresh"]);
    } finally {
      cleanupTabs();
    }
  });

  it("lets a former session-only tab sign in persistently afterwards", async () => {
    const { sharedLocalStorage, sessionA, tabA, runInTab, cleanupTabs } = await rejectedSessionTab();
    try {
      runInTab(sessionA, () => tabA.setTokens("carol-access", "carol-refresh", true));
      expect(runInTab(sessionA, () => tabA.getRefreshToken())).toBe("carol-refresh");
      runInTab(sessionA, () => tabA.clearTokens());
      expect(sharedLocalStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)).toBeNull();
    } finally {
      cleanupTabs();
    }
  });
});
