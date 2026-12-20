export const KEYS_BACKED_UP_STORAGE_KEY = "nullspace.keysBackedUp";
export const LAST_BACKUP_AT_STORAGE_KEY = "nullspace.lastBackupAt";
export const BACKUP_REMINDER_DISMISSED_KEY = "nullspace.backupReminderDismissed";

function safeStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window[kind] ?? null;
  } catch {
    return null;
  }
}

export function hasBackedUpKeys(): boolean {
  try {
    return safeStorage("localStorage")?.getItem(KEYS_BACKED_UP_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function getLastBackupAt(): string | null {
  try {
    return safeStorage("localStorage")?.getItem(LAST_BACKUP_AT_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function recordKeysBackedUp(timestampIso = new Date().toISOString()): void {
  try {
    const ls = safeStorage("localStorage");
    ls?.setItem(KEYS_BACKED_UP_STORAGE_KEY, "1");
    ls?.setItem(LAST_BACKUP_AT_STORAGE_KEY, timestampIso);
  } catch {
    // Download already succeeded even if storage is unavailable.
  }
}

export function isBackupReminderDismissed(): boolean {
  try {
    return safeStorage("sessionStorage")?.getItem(BACKUP_REMINDER_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissBackupReminderForSession(): void {
  try {
    safeStorage("sessionStorage")?.setItem(BACKUP_REMINDER_DISMISSED_KEY, "1");
  } catch {
    // Ignore storage errors.
  }
}
