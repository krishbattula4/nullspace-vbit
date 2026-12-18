import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { computeSafetyNumber, type SafetyNumber } from "../crypto/safetyNumber";
import { useAuth } from "../lib/AuthContext";
import { StatusDot } from "./StatusDot";
import { VerifyPanel } from "./VerifyPanel";
import { useConversationVerification } from "./hooks";
import "../pages/chat.css";

/**
 * Full safety-number verification screen for a conversation (`/chat/:conversationId/verify`).
 * Computes the safety number from the local identity key and the peer's current TrustRecord key
 * so it remains accurate even when the peer's key just changed.
 */
export function VerificationScreen() {
  const { conversationId } = useParams<{ conversationId: string }>();
  const { user } = useAuth();
  const {
    conversation,
    conversationsLoading,
    conversationsError,
    peer,
    trustState,
    keyChangeToken,
    session,
    markVerified,
    refreshConversations,
  } = useConversationVerification(conversationId);

  const [safetyNumber, setSafetyNumber] = useState<SafetyNumber | null>(null);
  const [isLoadingSafety, setIsLoadingSafety] = useState(true);
  const [isMarking, setIsMarking] = useState(false);

  const backToChatPath = conversationId
    ? `/chat/${encodeURIComponent(conversationId)}`
    : "/chat";

  useEffect(() => {
    let cancelled = false;

    if (!user?.user_id || !peer?.user_id || !session) {
      setSafetyNumber(null);
      setIsLoadingSafety(false);
      return;
    }

    setIsLoadingSafety(true);

    void Promise.all([
      session.signalStore.getIdentityKeyPair(),
      session.verificationStore.get(peer.user_id),
    ])
      .then(async ([localKeyPair, trustRecord]) => {
        if (cancelled) return;
        if (!localKeyPair?.pubKey || !trustRecord?.identityKey) {
          setSafetyNumber(null);
          setIsLoadingSafety(false);
          return;
        }
        const computed = await computeSafetyNumber(
          user.user_id,
          localKeyPair.pubKey,
          peer.user_id,
          trustRecord.identityKey,
        );
        if (!cancelled) {
          setSafetyNumber(computed);
          setIsLoadingSafety(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSafetyNumber(null);
          setIsLoadingSafety(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [user?.user_id, peer?.user_id, session, trustState, keyChangeToken]);

  const handleVerified = useCallback(async () => {
    if (isMarking || !peer) return;
    setIsMarking(true);
    try {
      await markVerified();
    } finally {
      setIsMarking(false);
    }
  }, [isMarking, peer, markVerified]);

  if (!conversation && conversationsLoading) {
    return (
      <section className="verify-screen" aria-label="Safety number verification">
        <div className="verify-screen-nav">
          <Link to={backToChatPath} className="verify-back-link">
            <span aria-hidden="true">&#x2190;</span> Back to chat
          </Link>
        </div>
        <div className="card verify-panel" role="status">
          <p className="muted">Loading conversation...</p>
        </div>
      </section>
    );
  }

  if (!conversation || !peer) {
    return (
      <section className="verify-screen" aria-label="Safety number verification">
        <div className="verify-screen-nav">
          <Link to="/chat" className="verify-back-link">
            <span aria-hidden="true">&#x2190;</span> Back to chat
          </Link>
        </div>
        <div className="card verify-panel" role="status">
          <h1>Conversation not found</h1>
          <p className="muted">
            {conversationsError ??
              "This conversation could not be loaded for verification."}
          </p>
          <div className="verify-actions">
            <button
              type="button"
              className="btn-secondary verify-action-btn"
              onClick={() => void refreshConversations()}
            >
              Refresh
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="verify-screen" aria-label="Safety number verification">
      <div className="verify-screen-nav">
        <Link to={backToChatPath} className="verify-back-link">
          <span aria-hidden="true">&#x2190;</span> Back to chat
        </Link>
      </div>

      <header className="card verify-screen-header">
        <div className="verify-screen-peer-row">
          <div>
            <h1 className="verify-screen-title">Verify {peer.display_name}</h1>
            <p className="muted verify-screen-username">@{peer.username}</p>
          </div>
          <StatusDot state={trustState} />
        </div>
        <p className="verify-screen-intro muted">
          Compare these 60 digits or QR code with {peer.display_name} in person or on a call you
          both trust. If the numbers match, mark this chat as verified.
        </p>
        {trustState === "VERIFIED" && (
          <div className="verify-result verify-result-match" role="status">
            <p className="verify-result-title">This chat is verified on this device.</p>
          </div>
        )}
      </header>

      {isLoadingSafety ? (
        <section className="card verify-panel" role="status">
          <p className="muted">Computing safety number...</p>
        </section>
      ) : (
        <VerifyPanel
          safetyNumber={
            safetyNumber
              ? { digits: safetyNumber.digits, groups: safetyNumber.groups }
              : null
          }
          peerName={peer.display_name}
          onVerified={() => void handleVerified()}
        />
      )}

      {!isLoadingSafety && safetyNumber && trustState !== "VERIFIED" && (
        <section className="card verify-panel verify-aloud-card">
          <p className="muted verify-aloud-hint">
            Checking face to face or over a voice call? Confirm only after reading all 12 groups
            aloud together.
          </p>
          <button
            type="button"
            className="btn-secondary verify-aloud-btn"
            disabled={isMarking}
            onClick={() => void handleVerified()}
          >
            {isMarking ? "Marking verified..." : "We compared the numbers aloud"}
          </button>
        </section>
      )}
    </section>
  );
}
