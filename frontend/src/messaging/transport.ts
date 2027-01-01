import type { MediaPayload } from "../crypto/media";
import type { VerificationState } from "../crypto/verification";
import type { PreparedImage } from "../lib/imagePrep";
import type { RecordedVoice } from "../lib/voiceRecorder";
import type { ChatApi } from "../lib/chatApi";
import type { ServerFrame } from "../lib/protocol";
import type { WsConnectionStatus } from "../lib/wsClient";

export type MessagingApi = Pick<
  ChatApi,
  "listConversations" | "createConversation" | "fetchMessages"
> &
  Partial<Pick<ChatApi, "verifyConversation">>;

export type ConnectionStatus = WsConnectionStatus;

export type MessageDeliveryState =
  | "SENDING"
  | "SENT"
  | "QUEUED"
  | "DELIVERED"
  | "READ"
  | "FAILED";

export interface ChatPeer {
  user_id: string;
  username: string;
  display_name: string;
  created_at: string;
}

export const UNDISPLAYABLE_MESSAGE_TEXT = "Message can't be displayed";

export type ConversationPreviewKind =
  | "message"
  | "sticker"
  | "photo"
  | "voice"
  | "deleted"
  | "retracted"
  | "decrypt_failed"
  | "pending";

export interface ConversationPreview {
  kind: ConversationPreviewKind;
  /** Single-line plaintext preview; always "" unless kind === "message". */
  text: string;
  /** True when the latest message was sent by the current user. */
  isOwn: boolean;
  /** True when an own outgoing message is currently in FAILED state. */
  isFailed?: boolean;
  /** Normalized UTC ISO-8601 timestamp of the message represented by this preview. */
  createdAt: string;
}

export interface ConversationItem {
  id: string;
  peer: ChatPeer;
  createdAt: string;
  lastMessageAt: string | null;
  unreadCount: number;
  lastMessagePreview?: ConversationPreview | null;
}

export interface TimelineMessage {
  /** Stable React key (`clientMsgId` for local sends, server `id` for remote/history items). */
  localKey: string;
  id: string | null;
  clientMsgId: string | null;
  conversationId: string;
  senderId: string;
  isOwn: boolean;
  text: string;
  decodeFailed: boolean;
  /** Canonical 6-digit microsecond UTC ISO-8601 timestamp ending in Z. */
  createdAt: string;
  deliveredAt?: string;
  status: MessageDeliveryState;
  errorCode?: string;
  errorMessage?: string;
  isDeleted?: boolean;
  deletedAt?: string;
  isRetracted?: boolean;
  versionCount?: number;
  latestVersionNo?: number;
  canEdit?: boolean;
  isEditPending?: boolean;
  stickerId?: string;
  mediaPayload?: MediaPayload;
  mediaMime?: string;
  mediaDurationMs?: number;
  localPreviewUrl?: string;
  mediaStage?: "encrypting" | "uploading" | "upload_failed" | "send_failed";
}

/**
 * Lightweight edit session target stored in transport snapshot.
 * Live keystroke text stays strictly local in `MessageComposer` so typing never re-renders the timeline.
 */
export interface EditingTarget {
  conversationId: string;
  messageId: string;
  originalText: string;
  initialText: string;
  token: number;
}

export interface EditErrorState {
  conversationId: string;
  messageId: string;
  code: string;
  message: string;
  rejectedText: string;
}

export type SaveEditResult =
  | { ok: true; closed?: boolean }
  | { ok: false; error: string; code?: string };

export interface ConversationTimelineState {
  messages: TimelineMessage[];
  isLoadingInitial: boolean;
  isLoadingOlder: boolean;
  hasMoreOlder: boolean;
  error: string | null;
}

export type SendMessageResult =
  | { ok: true; clientMsgId: string }
  | { ok: false; error: string; hasBubble?: boolean };

export interface SendMediaOptions {
  onBubbleCreated?: () => void;
}

export interface MessagingTransportSnapshot {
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
}

export const EMPTY_TIMELINE_STATE: ConversationTimelineState = {
  messages: [],
  isLoadingInitial: false,
  isLoadingOlder: false,
  hasMoreOlder: false,
  error: null,
};

/**
 * Transport abstraction consumed by `MessagingProvider` and UI components.
 * Keeps UI components agnostic to plaintext (P2.6) vs E2EE (P3.6b) internals.
 */
export interface MessagingTransport {
  getSnapshot(): MessagingTransportSnapshot;
  subscribe(listener: (snapshot: MessagingTransportSnapshot) => void): () => void;
  handleServerFrame(frame: ServerFrame): void;
  handleConnectionStatus(status: ConnectionStatus): void;
  setActiveConversation(conversationId: string | null): void;
  refreshConversations(): Promise<void>;
  startConversation(peerId: string): Promise<ConversationItem>;
  loadOlderMessages(conversationId: string): Promise<void>;
  retryLoadMessages(conversationId: string): Promise<void>;
  sendMessage(conversationId: string, text: string): SendMessageResult;
  sendSticker?(conversationId: string, stickerId: string): SendMessageResult;
  retryMessage(conversationId: string, clientMsgId: string): SendMessageResult;
  sendMedia?(
    conversationId: string,
    prepared: PreparedImage,
    options?: SendMediaOptions,
  ): Promise<SendMessageResult>;
  sendVoice?(
    conversationId: string,
    recorded: RecordedVoice,
    options?: SendMediaOptions,
  ): Promise<SendMessageResult>;
  retryMedia?(conversationId: string, clientMsgId: string): Promise<SendMessageResult>;
  markPeerVerified(peerId: string, conversationId?: string): Promise<void>;
  continueWithNewKey(conversationId: string, clientMsgId: string): Promise<SendMessageResult>;
  setDraft(conversationId: string, text: string): void;
  markConversationRead(conversationId: string): void;
  startEdit?(conversationId: string, messageId: string, initialText?: string): SaveEditResult;
  cancelEdit?(): void;
  saveEdit?(newText: string): Promise<SaveEditResult>;
  retryRejectedEdit?(conversationId: string, messageId: string): SaveEditResult;
  clearEditError?(messageId: string): void;
  dispose(): void;
}
