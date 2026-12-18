import { useNavigate } from "react-router-dom";
import { VerificationStateIcon } from "./StatusDot";

export interface KeyChangedBannerProps {
  peerName: string;
  conversationId: string;
  onDismiss: () => void;
}

/**
 * Persistent in-chat security warning rendered whenever a peer's local
 * verification state is KEY_CHANGED. Offers only "Verify again" and a
 * memory-only "I understand" acknowledgment.
 */
export function KeyChangedBanner({
  peerName,
  conversationId,
  onDismiss,
}: KeyChangedBannerProps) {
  const navigate = useNavigate();

  return (
    <div className="key-changed-banner" role="alert">
      <div className="key-changed-banner-copy">
        <VerificationStateIcon state="KEY_CHANGED" />
        <p className="key-changed-banner-text">
          <strong>{peerName}</strong>: their encryption key changed. This happens if they
          reinstalled or cleared their browser data, or if someone is intercepting.
        </p>
      </div>
      <div className="key-changed-banner-actions">
        <button
          type="button"
          className="btn-primary key-changed-btn"
          onClick={() => navigate(`/chat/${encodeURIComponent(conversationId)}/verify`)}
        >
          Verify again
        </button>
        <button
          type="button"
          className="btn-secondary key-changed-btn"
          onClick={onDismiss}
        >
          I understand
        </button>
      </div>
    </div>
  );
}
