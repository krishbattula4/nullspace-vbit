// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDraftStore,
  DRAFT_STORAGE_PREFIX,
  getDraftStorageKey,
  loadDraftsForUser,
  type StorageLike,
} from "./draftStore";

describe("draftStore", () => {
  beforeEach(() => {
    localStorage.clear();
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
});
