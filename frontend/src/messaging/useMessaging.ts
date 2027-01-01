import { createContext, useContext } from "react";
import type { VerificationState } from "../crypto/verification";
import type { PreparedImage } from "../lib/imagePrep";
import type { RecordedVoice } from "../lib/voiceRecorder";
import type { MessagingSession } from "./session";
import type {
  ConnectionStatus,
  ConversationItem,
  ConversationTimelineState,
  EditErrorState,
  EditingTarget,
  SaveEditResult,
  SendMediaOptions,
  SendMessageResult,
} from "./transport";

export type MessagingStatus = "idle" | "starting" | "ready" | "error";

export type KeysStatus = "idle" | "publishing" | "ok" | "skipped" | "failed" | "missing_local_keys";

export interface MessagingContextValue {
  status: MessagingStatus;
  session: MessagingSession | null;
  keysStatus: KeysStatus;
  connectionStatus: ConnectionStatus;
  conversations: ConversationItem[];
  conversationsLoading: boolean;
  conversationsError: string | null;
  activeConversationId: string | null;
  timelines: Record<string, ConversationTimelineState>;
  drafts: Record<string, string>;
  peerTrustStates?: Record<string, VerificationState>;
  peerKeyChangeTokens?: Record<string, string>;
  editingTarget?: EditingTarget | null;
  editErrors?: Record<string, EditErrorState>;
  setActiveConversation: (conversationId: string | null) => void;
  refreshConversations: () => Promise<void>;
  startConversation: (peerId: string) => Promise<ConversationItem>;
  loadOlderMessages: (conversationId: string) => Promise<void>;
  retryLoadMessages: (conversationId: string) => Promise<void>;
  sendMessage: (conversationId: string, text: string) => SendMessageResult;
  sendSticker?: (conversationId: string, stickerId: string) => SendMessageResult;
  retryMessage: (conversationId: string, clientMsgId: string) => SendMessageResult;
  sendMedia?: (
    conversationId: string,
    prepared: PreparedImage,
    options?: SendMediaOptions,
  ) => Promise<SendMessageResult>;
  sendVoice?: (
    conversationId: string,
    recorded: RecordedVoice,
    options?: SendMediaOptions,
  ) => Promise<SendMessageResult>;
  retryMedia?: (conversationId: string, clientMsgId: string) => Promise<SendMessageResult>;
  authFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  markPeerVerified: (peerId: string, conversationId?: string) => Promise<void>;
  continueWithNewKey: (conversationId: string, clientMsgId: string) => Promise<SendMessageResult>;
  setDraft: (conversationId: string, text: string) => void;
  markConversationRead: (conversationId: string) => void;
  startEdit?: (conversationId: string, messageId: string, initialText?: string) => SaveEditResult;
  cancelEdit?: () => void;
  saveEdit?: (newText: string) => Promise<SaveEditResult>;
  retryRejectedEdit?: (conversationId: string, messageId: string) => SaveEditResult;
  clearEditError?: (messageId: string) => void;
  reloadSession?: () => void;
}

export const MessagingContext = createContext<MessagingContextValue | null>(null);

export function useMessaging(): MessagingContextValue {
  const ctx = useContext(MessagingContext);
  if (!ctx) {
    throw new Error("useMessaging must be used within a MessagingProvider");
  }
  return ctx;
}
