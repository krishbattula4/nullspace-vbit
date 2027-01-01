import { decodeMessagePayload } from "../crypto/messagePayload";
import { parseUtcTimestamp } from "../lib/history";
import type { VersionRecord } from "../store/messageStore";

export const EDIT_UNDISPLAYABLE_VERSION_TEXT = "This version can't be displayed";

export interface EditHistoryEntry {
  versionNo: number;
  displayText: string;
  isUndisplayable: boolean;
  createdAt: string | null;
  isCurrent: boolean;
}

/**
 * Returns a plain, friendly sentence for any server or client edit refusal reason.
 * Never includes ciphertext, message content, or stack details.
 */
export function formatEditError(code: string, detail?: string): string {
  const normalizedDetail = (detail ?? "").toLowerCase();

  switch (code) {
    case "rate_limited":
      return "You're editing messages too quickly. Please wait a moment and try again.";
    case "forbidden":
      if (normalizedDetail.includes("deleted")) {
        return "This message was deleted and can no longer be edited.";
      }
      if (normalizedDetail.includes("retracted")) {
        return "This message was retracted and can no longer be edited.";
      }
      return "You don't have permission to edit this message.";
    case "message_not_found":
    case "not_found":
      return "This message could not be found. It may have been removed.";
    case "invalid_frame":
      return "The edit couldn't be sent because the message format was invalid.";
    case "internal_error":
      return "Something went wrong while saving your edit. Please try again.";
    case "imported":
      return "Imported messages are read-only and can't be edited.";
    case "not_sender":
      return "You can only edit your own messages.";
    case "not_confirmed":
      return "Wait for this message to finish sending before editing it.";
    case "deleted":
      return "This message was deleted and can no longer be edited.";
    case "retracted":
      return "This message was retracted and can no longer be edited.";
    case "not_text":
      return "Only text messages can be edited.";
    case "empty":
      return "Edited message can't be empty.";
    case "edit_pending":
      return "Your previous edit is still saving. Please wait a moment.";
    case "delete_pending":
      return "This message is being deleted. Please wait a moment.";
    case "retract_pending":
      return "This message is being retracted. Please wait a moment.";
    case "not_saved":
      return "This edit wasn't saved. You can try again.";
    case "offline":
      return "You're offline. Reconnect to edit this message.";
    case "identity_changed":
      return "Your contact's encryption key changed. Verify their key before editing.";
    case "missing_local_keys":
      return "Encryption keys are missing on this browser. Editing is disabled.";
    case "invalid_payload":
      return "Your edited message is too long. Please shorten it and try again.";
    case "already_read":
    case "not_read":
      return "This message can't be edited right now.";
    case "send_failed":
    default:
      return "Your edit couldn't be saved. Please try again.";
  }
}

/**
 * Formats a version timestamp safely as local time (with date when not today).
 * Reuses `parseUtcTimestamp` so timezone-naive timestamps still parse as UTC.
 */
export function formatVersionTime(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "";
  const date = parseUtcTimestamp(iso);
  if (!date) return "";

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Builds the complete list of version entries from `maxVersionNo` down to `1`,
 * strictly ordered by `version_no` descending (never by timestamp).
 * Any missing version number or undecryptable/non-TEXT/empty record is shown as
 * "This version can't be displayed" and is never skipped or blank.
 */
export function buildHistoryEntries(
  versions: VersionRecord[],
  latestVersionNo: number,
): EditHistoryEntry[] {
  const byVersionNo = new Map<number, VersionRecord>();
  let maxVersionNo = Math.max(1, latestVersionNo);

  for (const v of versions) {
    if (Number.isInteger(v.versionNo) && v.versionNo >= 1) {
      byVersionNo.set(v.versionNo, v);
      if (v.versionNo > maxVersionNo) {
        maxVersionNo = v.versionNo;
      }
    }
  }

  const entries: EditHistoryEntry[] = [];
  for (let versionNo = maxVersionNo; versionNo >= 1; versionNo--) {
    const rec = byVersionNo.get(versionNo);
    const isCurrent = versionNo === maxVersionNo;

    if (!rec || !rec.plaintext) {
      entries.push({
        versionNo,
        displayText: EDIT_UNDISPLAYABLE_VERSION_TEXT,
        isUndisplayable: true,
        createdAt: rec?.createdAt ?? null,
        isCurrent,
      });
      continue;
    }

    try {
      const payload = decodeMessagePayload(rec.plaintext);
      if (payload.type === "TEXT" && payload.text.trim().length > 0) {
        entries.push({
          versionNo,
          displayText: payload.text,
          isUndisplayable: false,
          createdAt: rec.createdAt,
          isCurrent,
        });
      } else {
        entries.push({
          versionNo,
          displayText: EDIT_UNDISPLAYABLE_VERSION_TEXT,
          isUndisplayable: true,
          createdAt: rec.createdAt,
          isCurrent,
        });
      }
    } catch {
      entries.push({
        versionNo,
        displayText: EDIT_UNDISPLAYABLE_VERSION_TEXT,
        isUndisplayable: true,
        createdAt: rec.createdAt,
        isCurrent,
      });
    }
  }

  return entries;
}
