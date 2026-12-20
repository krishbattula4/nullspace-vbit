import { useCallback, useMemo } from "react";
import type { VerificationState } from "../crypto/verification";
import { useMessaging } from "../messaging/useMessaging";

/**
 * Returns the local verification state for a peer (defaults to "UNVERIFIED" until known).
 */
export function usePeerTrustState(peerId: string | null | undefined): VerificationState {
  const { peerTrustStates } = useMessaging();
  if (!peerId) return "UNVERIFIED";
  return peerTrustStates?.[peerId] ?? "UNVERIFIED";
}

/**
 * Returns the active conversation record, local verification state, key-change token,
 * and a `markVerified` helper for the given conversationId.
 */
export function useConversationVerification(conversationId: string | undefined) {
  const {
    conversations,
    conversationsLoading,
    conversationsError,
    peerTrustStates,
    peerKeyChangeTokens,
    session,
    markPeerVerified,
    refreshConversations,
  } = useMessaging();

  const conversation = useMemo(
    () =>
      conversationId
        ? conversations.find((conv) => conv.id === conversationId) ?? null
        : null,
    [conversationId, conversations],
  );

  const peer = conversation?.peer ?? null;
  const trustState: VerificationState = peer
    ? (peerTrustStates?.[peer.user_id] ?? "UNVERIFIED")
    : "UNVERIFIED";
  const keyChangeToken = peer ? (peerKeyChangeTokens?.[peer.user_id] ?? null) : null;

  const markVerified = useCallback(async () => {
    if (!peer || !conversation) {
      throw new Error("Conversation peer is not available");
    }
    await markPeerVerified(peer.user_id, conversation.id);
  }, [peer, conversation, markPeerVerified]);

  return {
    conversation,
    conversationsLoading,
    conversationsError,
    peer,
    trustState,
    keyChangeToken,
    session,
    markVerified,
    refreshConversations,
  };
}
