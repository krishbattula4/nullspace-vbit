export const DRAFT_STORAGE_PREFIX = "nullspace.drafts.";
export const UNREAD_STORAGE_PREFIX = "nullspace.unread.";

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type DraftStorageKind = "local" | "session";

const draftSessionEpochs = new Map<string, number>();
const unreadSessionEpochs = new Map<string, number>();
const activeDraftCleanups = new Map<string, Set<() => void>>();
const activeUnreadCleanups = new Map<string, Set<() => void>>();

export function resolveStorage(kind: DraftStorageKind = "local"): StorageLike | null {
  try {
    if (kind === "session") {
      if (typeof globalThis.sessionStorage === "undefined") {
        return null;
      }
      return globalThis.sessionStorage;
    }
    if (typeof globalThis.localStorage === "undefined") {
      return null;
    }
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function getDraftStorageKey(userId: string): string {
  return `${DRAFT_STORAGE_PREFIX}${userId}`;
}

export function getUnreadStorageKey(userId: string): string {
  return `${UNREAD_STORAGE_PREFIX}${userId}`;
}

export function getDraftSessionEpoch(userId: string): number {
  return draftSessionEpochs.get(userId) ?? 0;
}

export function getUnreadSessionEpoch(userId: string): number {
  return unreadSessionEpochs.get(userId) ?? 0;
}

export function registerUnreadCleanup(userId: string, cleanup: () => void): () => void {
  if (!userId) return () => {};
  let set = activeUnreadCleanups.get(userId);
  if (!set) {
    set = new Set();
    activeUnreadCleanups.set(userId, set);
  }
  set.add(cleanup);
  return () => {
    const current = activeUnreadCleanups.get(userId);
    if (!current) return;
    current.delete(cleanup);
    if (current.size === 0) {
      activeUnreadCleanups.delete(userId);
    }
  };
}

function removeKeyFromStorages(
  key: string,
  extraStorages: Array<StorageLike | null | undefined> = [],
): void {
  const targets: Array<StorageLike | null | undefined> = [
    resolveStorage("local"),
    resolveStorage("session"),
    ...extraStorages,
  ];
  for (const storage of targets) {
    if (!storage) continue;
    try {
      storage.removeItem(key);
    } catch {
      // Best-effort cleanup: ignore storage access errors.
    }
  }
}

/**
 * Removes persisted drafts for `userId` from both localStorage and sessionStorage,
 * invalidates any active DraftStore instances for that user, and prevents pending
 * or queued writes from recreating the key after logout.
 */
export function clearDraftsForUser(
  userId: string,
  extraStorages: Array<StorageLike | null | undefined> = [],
): void {
  if (!userId) return;
  draftSessionEpochs.set(userId, getDraftSessionEpoch(userId) + 1);
  const cleanups = activeDraftCleanups.get(userId);
  if (cleanups) {
    for (const cleanup of Array.from(cleanups)) {
      cleanup();
    }
    activeDraftCleanups.delete(userId);
  }
  removeKeyFromStorages(getDraftStorageKey(userId), extraStorages);
}

/**
 * Removes persisted unread state for `userId` from both localStorage and sessionStorage,
 * invalidates active transport instances for that user, and prevents pending async writes
 * or timers from recreating the key after logout.
 */
export function clearUnreadForUser(
  userId: string,
  extraStorages: Array<StorageLike | null | undefined> = [],
): void {
  if (!userId) return;
  unreadSessionEpochs.set(userId, getUnreadSessionEpoch(userId) + 1);
  const cleanups = activeUnreadCleanups.get(userId);
  if (cleanups) {
    for (const cleanup of Array.from(cleanups)) {
      cleanup();
    }
    activeUnreadCleanups.delete(userId);
  }
  removeKeyFromStorages(getUnreadStorageKey(userId), extraStorages);
}

/**
 * Clears all persisted per-user messaging metadata (drafts and unread state) across
 * localStorage and sessionStorage and invalidates in-flight persistence for that user.
 */
export function clearUserSessionStorage(
  userId: string,
  extraStorages: Array<StorageLike | null | undefined> = [],
): void {
  clearDraftsForUser(userId, extraStorages);
  clearUnreadForUser(userId, extraStorages);
}

export function loadDraftsForUser(
  userId: string,
  storage: StorageLike | null = resolveStorage("local"),
): Record<string, string> {
  if (!userId || !storage) {
    return {};
  }

  try {
    const raw = storage.getItem(getDraftStorageKey(userId));
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }

    const sanitized: Record<string, string> = {};
    for (const [conversationId, text] of Object.entries(parsed)) {
      if (typeof text === "string" && text.length > 0) {
        sanitized[conversationId] = text;
      }
    }
    return sanitized;
  } catch {
    return {};
  }
}

function persistDraftsForUser(
  userId: string,
  drafts: Record<string, string>,
  storage: StorageLike | null,
): void {
  if (!userId || !storage) {
    return;
  }
  const key = getDraftStorageKey(userId);
  try {
    if (Object.keys(drafts).length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(drafts));
    }
  } catch {
    // Best-effort persistence: ignore quota or storage access errors.
  }
}

export interface DraftStore {
  getAll(): Record<string, string>;
  get(conversationId: string): string;
  set(conversationId: string, text: string): Record<string, string>;
  clear(conversationId: string): Record<string, string>;
  dispose?(): void;
}

/**
 * Creates a per-user draft store backed by browser storage (localStorage or sessionStorage).
 * Drafts are isolated by `userId` and survive page reloads until explicitly cleared.
 */
export function createDraftStore(
  userId: string,
  storage: StorageLike | null = resolveStorage("local"),
): DraftStore {
  const createdEpoch = getDraftSessionEpoch(userId);
  let invalidated = false;
  let drafts = loadDraftsForUser(userId, storage);

  const cleanup = () => {
    invalidated = true;
    drafts = {};
    if (userId && storage) {
      try {
        storage.removeItem(getDraftStorageKey(userId));
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  if (userId) {
    let set = activeDraftCleanups.get(userId);
    if (!set) {
      set = new Set();
      activeDraftCleanups.set(userId, set);
    }
    set.add(cleanup);
  }

  function isActive(): boolean {
    return !invalidated && getDraftSessionEpoch(userId) === createdEpoch;
  }

  return {
    getAll(): Record<string, string> {
      return isActive() ? { ...drafts } : {};
    },

    get(conversationId: string): string {
      return isActive() ? (drafts[conversationId] ?? "") : "";
    },

    set(conversationId: string, text: string): Record<string, string> {
      if (!isActive()) {
        return {};
      }
      if (text.length === 0) {
        if (!(conversationId in drafts)) {
          return { ...drafts };
        }
        const next = { ...drafts };
        delete next[conversationId];
        drafts = next;
      } else {
        drafts = { ...drafts, [conversationId]: text };
      }
      persistDraftsForUser(userId, drafts, storage);
      return { ...drafts };
    },

    clear(conversationId: string): Record<string, string> {
      if (!isActive()) {
        return {};
      }
      if (!(conversationId in drafts)) {
        return { ...drafts };
      }
      const next = { ...drafts };
      delete next[conversationId];
      drafts = next;
      persistDraftsForUser(userId, drafts, storage);
      return { ...drafts };
    },

    dispose(): void {
      if (!userId) return;
      const set = activeDraftCleanups.get(userId);
      if (!set) return;
      set.delete(cleanup);
      if (set.size === 0) {
        activeDraftCleanups.delete(userId);
      }
    },
  };
}
