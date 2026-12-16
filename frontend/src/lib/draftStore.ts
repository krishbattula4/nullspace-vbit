export const DRAFT_STORAGE_PREFIX = "nullspace.drafts.";

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function resolveDefaultStorage(): StorageLike | null {
  try {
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

export function loadDraftsForUser(
  userId: string,
  storage: StorageLike | null = resolveDefaultStorage(),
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
}

/**
 * Creates a per-user draft store backed by localStorage.
 * Drafts are isolated by `userId` and survive page reloads until explicitly cleared.
 */
export function createDraftStore(
  userId: string,
  storage: StorageLike | null = resolveDefaultStorage(),
): DraftStore {
  let drafts = loadDraftsForUser(userId, storage);

  return {
    getAll(): Record<string, string> {
      return { ...drafts };
    },

    get(conversationId: string): string {
      return drafts[conversationId] ?? "";
    },

    set(conversationId: string, text: string): Record<string, string> {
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
      if (!(conversationId in drafts)) {
        return { ...drafts };
      }
      const next = { ...drafts };
      delete next[conversationId];
      drafts = next;
      persistDraftsForUser(userId, drafts, storage);
      return { ...drafts };
    },
  };
}
