// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDraftsForUser,
  clearUserSessionStorage,
  createDraftStore,
  DRAFT_STORAGE_PREFIX,
  getDraftStorageKey,
  getUnreadStorageKey,
  loadDraftsForUser,
  resolveStorage,
  type StorageLike,
} from "./draftStore";

describe("draftStore", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("persists drafts per user across store reloads and isolates accounts", () => {
    const aliceStore = createDraftStore("user-alice");
    const bobStore = createDraftStore("user-bob");

    aliceStore.set("conv-1", "Hello Bob");
    aliceStore.set("conv-2", "Second draft");
    bobStore.set("conv-1", "Hey Alice");

    expect(aliceStore.get("conv-1")).toBe("Hello Bob");
    expect(bobStore.get("conv-1")).toBe("Hey Alice");

    // Reload for Alice -> restores Alice's drafts only
    const aliceReloaded = createDraftStore("user-alice");
    expect(aliceReloaded.getAll()).toEqual({
      "conv-1": "Hello Bob",
      "conv-2": "Second draft",
    });

    // Clearing one draft removes only that entry; clearing last removes storage key
    aliceReloaded.clear("conv-1");
    expect(loadDraftsForUser("user-alice")).toEqual({ "conv-2": "Second draft" });

    aliceReloaded.set("conv-2", "");
    expect(localStorage.getItem(getDraftStorageKey("user-alice"))).toBeNull();
    expect(loadDraftsForUser("user-bob")).toEqual({ "conv-1": "Hey Alice" });
  });

  it("handles corrupt JSON, non-object JSON, and null storage safely", () => {
    localStorage.setItem(`${DRAFT_STORAGE_PREFIX}u1`, "{bad-json");
    expect(loadDraftsForUser("u1")).toEqual({});

    localStorage.setItem(`${DRAFT_STORAGE_PREFIX}u1`, JSON.stringify(["not", "an", "object"]));
    expect(loadDraftsForUser("u1")).toEqual({});

    localStorage.setItem(
      `${DRAFT_STORAGE_PREFIX}u1`,
      JSON.stringify({ "conv-a": "valid", "conv-b": 123, "conv-c": "" }),
    );
    expect(loadDraftsForUser("u1")).toEqual({ "conv-a": "valid" });

    const nullStore = createDraftStore("u1", null);
    expect(nullStore.getAll()).toEqual({});
    nullStore.set("conv-1", "offline draft");
    expect(nullStore.get("conv-1")).toBe("offline draft");
  });

  it("does not throw if storage setItem or removeItem throws", () => {
    const failingStorage: StorageLike = {
      getItem: vi.fn(() => null),
      setItem: vi.fn(() => {
        throw new Error("QuotaExceededError");
      }),
      removeItem: vi.fn(() => {
        throw new Error("SecurityError");
      }),
    };

    const store = createDraftStore("u2", failingStorage);
    expect(() => store.set("conv-1", "test")).not.toThrow();
    expect(store.get("conv-1")).toBe("test");
    expect(() => store.clear("conv-1")).not.toThrow();
    expect(store.get("conv-1")).toBe("");
  });

  it("clears both localStorage and sessionStorage draft/unread keys, blocks pending writes after logout, and allows fresh writes on re-login", () => {
    vi.useFakeTimers();
    const aliceStore = createDraftStore("user-alice", resolveStorage("local"));
    aliceStore.set("conv-1", "Local draft");

    const draftKey = getDraftStorageKey("user-alice");
    const unreadKey = getUnreadStorageKey("user-alice");
    sessionStorage.setItem(draftKey, JSON.stringify({ "conv-2": "Session draft" }));
    localStorage.setItem(unreadKey, JSON.stringify({ "conv-1": { unreadCount: 2, lastReadAt: null } }));
    sessionStorage.setItem(unreadKey, JSON.stringify({ "conv-2": { unreadCount: 1, lastReadAt: null } }));

    // Schedule a delayed write that fires after logout
    setTimeout(() => {
      aliceStore.set("conv-1", "Recreated after logout");
    }, 50);

    clearUserSessionStorage("user-alice");

    expect(localStorage.getItem(draftKey)).toBeNull();
    expect(sessionStorage.getItem(draftKey)).toBeNull();
    expect(localStorage.getItem(unreadKey)).toBeNull();
    expect(sessionStorage.getItem(unreadKey)).toBeNull();
    expect(aliceStore.getAll()).toEqual({});

    // Pending timer fires after logout -> must NOT recreate the key
    vi.advanceTimersByTime(50);
    expect(localStorage.getItem(draftKey)).toBeNull();
    expect(sessionStorage.getItem(draftKey)).toBeNull();

    // Direct call on stale store instance -> also blocked
    aliceStore.set("conv-1", "Stale write");
    expect(localStorage.getItem(draftKey)).toBeNull();

    // Logging back in creates a fresh DraftStore that works normally
    const reloadedStore = createDraftStore("user-alice", resolveStorage("session"));
    reloadedStore.set("conv-1", "Fresh session draft");
    expect(sessionStorage.getItem(draftKey)).toBe(JSON.stringify({ "conv-1": "Fresh session draft" }));
    expect(localStorage.getItem(draftKey)).toBeNull();

    clearDraftsForUser("user-alice");
    expect(sessionStorage.getItem(draftKey)).toBeNull();
    vi.useRealTimers();
  });
});
