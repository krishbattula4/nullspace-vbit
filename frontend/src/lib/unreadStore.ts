import { getUnreadStorageKey, type StorageLike } from "./draftStore";

export interface StoredUnreadEntry {
  unreadCount: number;
  lastReadAt: string | null;
}

/**
 * Loads persisted per-user unread counters and read cursors from browser storage.
 * Never throws; invalid or malformed entries are ignored.
 */
export function loadUnreadMapForUser(
  userId: string,
  storage: StorageLike | null,
): Record<string, StoredUnreadEntry> {
  if (!userId || !storage) {
    return {};
  }
  try {
    const raw = storage.getItem(getUnreadStorageKey(userId));
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, StoredUnreadEntry> = {};
    for (const [convId, entry] of Object.entries(parsed)) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const candidate = entry as Record<string, unknown>;
      const count =
        typeof candidate.unreadCount === "number" &&
        Number.isInteger(candidate.unreadCount) &&
        candidate.unreadCount >= 0
          ? candidate.unreadCount
          : 0;
      const lastReadAt = typeof candidate.lastReadAt === "string" ? candidate.lastReadAt : null;
      if (count > 0 || lastReadAt !== null) {
        result[convId] = { unreadCount: count, lastReadAt };
      }
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Persists per-user unread counters and read cursors to browser storage.
 * Removes the storage key when the map is empty.
 */
export function persistUnreadMapForUser(
  userId: string,
  unreadMap: Record<string, StoredUnreadEntry>,
  storage: StorageLike | null,
): void {
  if (!userId || !storage) {
    return;
  }
  const key = getUnreadStorageKey(userId);
  try {
    if (Object.keys(unreadMap).length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(unreadMap));
    }
  } catch {
    // Best-effort persistence: ignore quota or storage access errors.
  }
}
