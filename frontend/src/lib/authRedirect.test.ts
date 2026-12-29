// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_POST_LOGIN_PATH,
  RETURN_TO_STORAGE_KEY,
  SESSION_EXPIRED_STORAGE_KEY,
  clearSessionRedirectState,
  markSessionExpired,
  readSessionExpiredFlag,
  readStoredReturnDestination,
  resolvePostLoginDestination,
  storeReturnDestination,
  validateReturnDestination,
} from "./authRedirect";

describe("authRedirect", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
  });

  describe("validateReturnDestination", () => {
    it("accepts valid internal chat and audit routes", () => {
      expect(validateReturnDestination("/chat")).toBe("/chat");
      expect(validateReturnDestination("/chat/")).toBe("/chat");
      expect(validateReturnDestination("/chat/conv-123")).toBe("/chat/conv-123");
      expect(validateReturnDestination("/chat/550e8400-e29b-41d4-a716-446655440000")).toBe(
        "/chat/550e8400-e29b-41d4-a716-446655440000",
      );
      expect(validateReturnDestination("/chat/conv-123?tab=info#bottom")).toBe(
        "/chat/conv-123?tab=info#bottom",
      );
      expect(validateReturnDestination("/chat/abc/verify?x=1")).toBe("/chat/abc/verify?x=1");
      expect(validateReturnDestination("/audit")).toBe("/audit");
      expect(validateReturnDestination("/backup")).toBe("/backup");
      expect(validateReturnDestination("/invite/bob")).toBe("/invite/bob");
      expect(validateReturnDestination("/invite/Alice_123")).toBe("/invite/Alice_123");
      expect(validateReturnDestination(`/invite/${"a".repeat(32)}`)).toBe(
        `/invite/${"a".repeat(32)}`,
      );
    });

    it("rejects external, protocol-relative, backslash, traversal, and auth URLs", () => {
      const invalidCandidates = [
        null,
        undefined,
        "",
        "/",
        "/login",
        "/register",
        "/spike",
        "/external",
        "chat/conv-123",
        "https://evil.com",
        "https://evil.com/chat",
        "http://localhost:8000/chat",
        "//evil.com",
        "//evil.com/chat",
        "///evil.com",
        "/\\evil.com",
        "\\evil.com",
        "/%2f/evil.com",
        "/chat/%2f/evil.com",
        "/chat/%5cevil.com",
        "/chat/.",
        "/chat/..",
        "/chat/%2e%2e",
        "/chat/../login",
        "/chat/a/b",
        "/chat/./verify",
        "/chat/../verify",
        "/chat/a/b/verify",
        "/chat@evil.com",
        "/invite",
        "/invite/",
        "/invite/ab",
        `/invite/${"a".repeat(33)}`,
        "/invite/a/b",
        "/invite/../x",
        "/invite/alice/",
        "/invite/alice-bob",
        "/invite/%2f/evil",
        "/invite/alice\n//evil.com",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        " /chat/conv-123",
        "/chat/conv-123\n//evil.com",
      ];

      for (const candidate of invalidCandidates) {
        expect(validateReturnDestination(candidate)).toBeNull();
      }
    });
  });

  describe("sessionStorage helpers and post-login destination resolution", () => {
    it("persists session expiry flag and sanitized return URL, then clears cleanly", () => {
      markSessionExpired("/chat/conv-42");
      expect(readSessionExpiredFlag()).toBe(true);
      expect(readStoredReturnDestination()).toBe("/chat/conv-42");
      expect(sessionStorage.getItem(SESSION_EXPIRED_STORAGE_KEY)).toBe("1");
      expect(sessionStorage.getItem(RETURN_TO_STORAGE_KEY)).toBe("/chat/conv-42");

      clearSessionRedirectState();
      expect(readSessionExpiredFlag()).toBe(false);
      expect(readStoredReturnDestination()).toBeNull();
    });

    it("ignores invalid return URLs when marking session expiry", () => {
      markSessionExpired("https://evil.com/phish");
      expect(readSessionExpiredFlag()).toBe(true);
      expect(readStoredReturnDestination()).toBeNull();
      expect(sessionStorage.getItem(RETURN_TO_STORAGE_KEY)).toBeNull();
    });

    it("resolves destination from state, query params, or sessionStorage with safe default fallback", () => {
      expect(resolvePostLoginDestination({ state: { from: { pathname: "/chat/conv-9" } } })).toBe(
        "/chat/conv-9",
      );
      expect(resolvePostLoginDestination({ search: "?next=%2Fchat%2Fconv-77" })).toBe(
        "/chat/conv-77",
      );
      expect(resolvePostLoginDestination({ search: "?next=https://evil.com" })).toBe(
        DEFAULT_POST_LOGIN_PATH,
      );

      markSessionExpired("/chat/conv-stored");
      expect(resolvePostLoginDestination({})).toBe("/chat/conv-stored");

      expect(
        resolvePostLoginDestination({ state: { from: { pathname: "//evil.com" } }, search: "?next=//evil.com" }),
      ).toBe(DEFAULT_POST_LOGIN_PATH);

      sessionStorage.setItem(RETURN_TO_STORAGE_KEY, "//evil.com");
      expect(resolvePostLoginDestination({})).toBe(DEFAULT_POST_LOGIN_PATH);

      expect(storeReturnDestination("/invite/bob_123")).toBe("/invite/bob_123");
      expect(readSessionExpiredFlag()).toBe(true);
      expect(readStoredReturnDestination()).toBe("/invite/bob_123");
      expect(storeReturnDestination("//evil.com")).toBeNull();
      expect(readStoredReturnDestination()).toBe("/invite/bob_123");
      clearSessionRedirectState();
      expect(storeReturnDestination("/invite/bob_123")).toBe("/invite/bob_123");
      expect(readSessionExpiredFlag()).toBe(false);
    });
  });
});
