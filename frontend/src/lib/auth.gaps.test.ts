// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthError,
  authFetch,
  clearTokens,
  fetchCurrentUserDirect,
  getAccessToken,
  getRefreshToken,
  loginUser,
  refreshAccessToken,
  registerUser,
  setOfflineStateListener,
  setTokens,
} from "./auth";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("auth.ts refresh, concurrency, and 401 retry edge cases", () => {
  beforeEach(() => {
    clearTokens();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    clearTokens();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("deduplicates concurrent refreshAccessToken calls into a single /auth/refresh request", async () => {
    setTokens("old-access", "old-refresh", true);

    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const p1 = refreshAccessToken();
    const p2 = refreshAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(
      jsonResponse({
        access_token: "new-access",
        refresh_token: "new-refresh",
        token_type: "bearer",
        expires_in: 900,
      }),
    );

    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toBe("new-access");
    expect(t2).toBe("new-access");
    expect(getAccessToken()).toBe("new-access");
    expect(getRefreshToken()).toBe("new-refresh");
  });

  it("does not re-store tokens if cleared (logout) while refresh is in flight", async () => {
    setTokens("old-access", "old-refresh", true);
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    const pending = refreshAccessToken();
    clearTokens();
    resolveFetch(
      jsonResponse({
        access_token: "stale-access",
        refresh_token: "stale-refresh",
        token_type: "bearer",
        expires_in: 900,
      }),
    );

    await expect(pending).rejects.toMatchObject({ status: 401, detail: "not_authenticated" });
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
  });

  it("preserves refresh token and flags offline on refresh network, 500, 429, and malformed JSON errors", async () => {
    const offlineEvents: boolean[] = [];
    const unsubscribe = setOfflineStateListener((v) => offlineEvents.push(v));

    try {
      setTokens("old-a", "keep-refresh", true);
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValueOnce(new Error("net down")),
      );
      await expect(refreshAccessToken()).rejects.toMatchObject({
        status: 0,
        detail: "network_error",
      });
      expect(getRefreshToken()).toBe("keep-refresh");
      expect(offlineEvents.at(-1)).toBe(true);

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "boom" }, 500)),
      );
      await expect(refreshAccessToken()).rejects.toMatchObject({ status: 500 });
      expect(getRefreshToken()).toBe("keep-refresh");

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "rate_limited" }, 429, { "Retry-After": "12" })),
      );
      await expect(refreshAccessToken()).rejects.toMatchObject({
        status: 429,
        retryAfterSeconds: 12,
      });
      expect(getRefreshToken()).toBe("keep-refresh");

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(new Response("not-json", { status: 200 })),
      );
      await expect(refreshAccessToken()).rejects.toMatchObject({
        status: 500,
        detail: "invalid_response",
      });
      expect(getRefreshToken()).toBe("keep-refresh");

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(jsonResponse({ access_token: "only-one" }, 200)),
      );
      await expect(refreshAccessToken()).rejects.toMatchObject({
        status: 500,
        detail: "invalid_response",
      });
      expect(getRefreshToken()).toBe("keep-refresh");
    } finally {
      unsubscribe();
    }
  });

  it("clears tokens on terminal 401 refresh failure", async () => {
    setTokens("old-a", "bad-refresh", true);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "invalid_token" }, 401)),
    );
    await expect(refreshAccessToken()).rejects.toMatchObject({
      status: 401,
      detail: "invalid_token",
    });
    expect(getRefreshToken()).toBeNull();
    expect(getAccessToken()).toBeNull();
  });

  it("authFetch retries strictly once on 401 token_expired and refuses retry on other 401 details", async () => {
    setTokens("expired-access", "valid-refresh", true);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        return jsonResponse({
          access_token: "fresh-access",
          refresh_token: "fresh-refresh",
          token_type: "bearer",
          expires_in: 900,
        });
      }
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth === "Bearer expired-access") {
        return jsonResponse({ detail: "token_expired" }, 401);
      }
      return jsonResponse({ ok: true }, 200);
    });
    vi.stubGlobal("fetch", fetchMock);

    const okRes = await authFetch("/conversations");
    expect(okRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3); // original 401 + refresh + single retry

    // Non-token_expired 401 clears tokens and does NOT refresh/retry.
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: "invalid_token" }, 401));
    const denied = await authFetch("/conversations");
    expect(denied.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getRefreshToken()).toBeNull();
  });

  it("handles fetchCurrentUserDirect network, 500, and terminal 401 errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("boom")));
    await expect(fetchCurrentUserDirect("tok")).rejects.toMatchObject({
      status: 0,
      detail: "network_error",
    });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "err" }, 500)));
    await expect(fetchCurrentUserDirect("tok")).rejects.toMatchObject({ status: 500 });

    setTokens("tok", "ref", true);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "invalid_token" }, 401)),
    );
    await expect(fetchCurrentUserDirect("tok")).rejects.toMatchObject({ status: 401 });
    expect(getRefreshToken()).toBeNull();
  });

  it("registerUser and loginUser surface 429 Retry-After and propagate network errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "rate_limited" }, 429, { "Retry-After": "9" })),
    );
    await expect(
      registerUser({ username: "alice", password: "Valid-Pass#2026" }),
    ).rejects.toMatchObject({ status: 429, retryAfterSeconds: 9 });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline")));
    await expect(loginUser("alice", "Valid-Pass#2026")).rejects.toThrow("offline");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(jsonResponse({ detail: "rate_limited" }, 429, { "Retry-After": "7" })),
    );
    await expect(loginUser("alice", "Valid-Pass#2026")).rejects.toSatisfy(
      (err: unknown) => err instanceof AuthError && err.status === 429 && err.retryAfterSeconds === 7,
    );
  });
});
