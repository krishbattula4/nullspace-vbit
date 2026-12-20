export const VERIFY_NUDGE_THRESHOLD = 20;
export const SNOOZE_1_DAY_MS = 24 * 60 * 60 * 1000;
export const SNOOZE_7_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export type ClockFn = () => number;

export function nudgeStorageKey(userId: string, conversationId: string): string {
  return `nullspace.nudge.${userId}.${conversationId}`;
}

export function readNudgeSnoozeUntil(userId: string, conversationId: string): number | null {
  try {
    if (typeof globalThis.localStorage === "undefined") {
      return null;
    }
    const raw = globalThis.localStorage.getItem(nudgeStorageKey(userId, conversationId));
    if (raw === null || raw.trim() === "") {
      return null;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isNudgeSnoozed(
  userId: string,
  conversationId: string,
  now: ClockFn = Date.now,
): boolean {
  const until = readNudgeSnoozeUntil(userId, conversationId);
  if (until === null) {
    return false;
  }
  return now() < until;
}

export function snoozeNudge(
  userId: string,
  conversationId: string,
  durationMs: number,
  now: ClockFn = Date.now,
): number | null {
  const until = now() + durationMs;
  if (!Number.isFinite(until) || until <= 0) {
    return null;
  }
  try {
    if (typeof globalThis.localStorage === "undefined") {
      return null;
    }
    globalThis.localStorage.setItem(nudgeStorageKey(userId, conversationId), String(until));
    return until;
  } catch {
    return null;
  }
}
