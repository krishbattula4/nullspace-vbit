import { useState } from "react";
import { useNavigate } from "react-router-dom";
import type { VerificationState } from "../crypto/verification";
import {
  isNudgeSnoozed,
  SNOOZE_1_DAY_MS,
  SNOOZE_7_DAYS_MS,
  snoozeNudge,
  VERIFY_NUDGE_THRESHOLD,
  type ClockFn,
} from "./nudgeStore";

export interface VerifyNudgeProps {
  userId: string | null | undefined;
  conversationId: string;
  /** Raw trust state for the peer; `undefined` means still loading/unknown. */
  trustState: VerificationState | undefined;
  messageCount: number | null;
  /** True when sending is disabled (for example missing local keys). */
  disabled?: boolean;
  /** Injectable clock in epoch milliseconds (defaults to Date.now). */
  now?: ClockFn;
}

/**
 * Quiet, non-blocking reminder shown above the composer once a conversation has
 * 20+ locally stored messages and the peer's verification state is UNVERIFIED.
 */
export function VerifyNudge({
  userId,
  conversationId,
  trustState,
  messageCount,
  disabled = false,
  now = Date.now,
}: VerifyNudgeProps) {
  const navigate = useNavigate();
  const [, setSnoozeVersion] = useState(0);

  if (!userId || disabled) {
    return null;
  }
  if (trustState !== "UNVERIFIED") {
    return null;
  }
  if (messageCount === null || messageCount < VERIFY_NUDGE_THRESHOLD) {
    return null;
  }
  if (isNudgeSnoozed(userId, conversationId, now)) {
    return null;
  }

  const handleSnooze = (durationMs: number) => {
    snoozeNudge(userId, conversationId, durationMs, now);
    setSnoozeVersion((v) => v + 1);
  };

  return (
    <div className="verify-nudge" role="status" aria-live="polite">
      <p className="verify-nudge-text">
        You have not verified this chat&apos;s safety number
      </p>
      <div className="verify-nudge-actions">
        <button
          type="button"
          className="verify-nudge-btn verify-nudge-btn-primary"
          onClick={() => navigate(`/chat/${encodeURIComponent(conversationId)}/verify`)}
        >
          Verify now
        </button>
        <button
          type="button"
          className="verify-nudge-btn"
          onClick={() => handleSnooze(SNOOZE_1_DAY_MS)}
        >
          Snooze 1 day
        </button>
        <button
          type="button"
          className="verify-nudge-btn"
          onClick={() => handleSnooze(SNOOZE_7_DAYS_MS)}
        >
          Snooze 7 days
        </button>
      </div>
    </div>
  );
}
