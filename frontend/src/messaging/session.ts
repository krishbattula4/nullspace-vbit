import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { HttpBundleProvider } from "../crypto/bundleProvider";
import { SessionManager, type KeyChangeEvent } from "../crypto/session";
import { SecureMessenger } from "../crypto/secureMessaging";
import {
  VerificationStore,
  attachVerification,
  type TrustRecord,
} from "../crypto/verification";
import { ensureKeysPublished, type KeyPublisherResult } from "../crypto/keyPublisher";
import {
  syncConversationHistory,
  type SyncConversationHistoryResult,
} from "../crypto/historySync";
import type { ServerHistoryMessage } from "../lib/history";
import { MessageStore } from "../store/messageStore";
import { API_URL } from "../lib/api";
import type { ClientFrame, ServerFrame } from "../lib/protocol";

export type MessagingKeyChangeListener = (event: KeyChangeEvent, record: TrustRecord) => void;

export interface CreateMessagingSessionOptions {
  userId: string;
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
  getToken: () => string | null;
  sendFrame: (frame: ClientFrame) => void | Promise<void>;
  baseUrl?: string;
}

export interface MessagingSession {
  readonly userId: string;
  readonly signalStore: IndexedDBSignalStore;
  readonly messageStore: MessageStore;
  readonly verificationStore: VerificationStore;
  readonly sessions: SessionManager;
  readonly messenger: SecureMessenger;
  handleServerFrame(frame: ServerFrame): Promise<void>;
  publishKeys(): Promise<KeyPublisherResult>;
  syncConversation(
    conversationId: string,
    peerId: string,
    options?: {
      fetchPage?: (
        conversationId: string,
        opts: { before?: string; limit: number },
      ) => Promise<ServerHistoryMessage[]>;
      pageSize?: number;
      maxPages?: number;
      fullResync?: boolean;
    },
  ): Promise<SyncConversationHistoryResult>;
  onKeyChanged(listener: MessagingKeyChangeListener): () => void;
  close(): void;
}

/**
 * Creates an isolated per-user messaging session wiring the Signal store,
 * message store, verification store, session manager, and secure messenger.
 */
export function createMessagingSession(
  options: CreateMessagingSessionOptions,
): MessagingSession {
  const { userId, authFetch, getToken, sendFrame, baseUrl = API_URL } = options;

  const signalStore = new IndexedDBSignalStore(userId);
  const messageStore = new MessageStore(userId);
  const verificationStore = new VerificationStore(userId);
  const bundleProvider = new HttpBundleProvider(baseUrl, getToken);
  const sessions = new SessionManager(userId, signalStore, bundleProvider);
  const messenger = new SecureMessenger({
    userId,
    sessions,
    messages: messageStore,
    send: sendFrame,
  });

  const keyChangedListeners = new Set<MessagingKeyChangeListener>();
  let closed = false;

  const detachVerification = attachVerification(sessions, verificationStore, {
    onKeyChanged: (event, record) => {
      if (closed) return;
      for (const listener of Array.from(keyChangedListeners)) {
        try {
          listener(event, record);
        } catch {
          // A failing listener must not disrupt other listeners or the session.
        }
      }
    },
  });

  return {
    userId,
    signalStore,
    messageStore,
    verificationStore,
    sessions,
    messenger,

    async handleServerFrame(frame: ServerFrame): Promise<void> {
      if (closed) return;
      await messenger.onServerFrame(frame);
    },

    async publishKeys(): Promise<KeyPublisherResult> {
      if (closed) {
        return { status: "skipped", published: false, reason: "Session closed" };
      }
      try {
        return await ensureKeysPublished({
          userId,
          store: signalStore,
          authFetch,
        });
      } catch (err) {
        return {
          status: "failed",
          published: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async syncConversation(
      conversationId: string,
      peerId: string,
      syncOptions?: {
        fetchPage?: (
          conversationId: string,
          opts: { before?: string; limit: number },
        ) => Promise<ServerHistoryMessage[]>;
        pageSize?: number;
        maxPages?: number;
        fullResync?: boolean;
      },
    ): Promise<SyncConversationHistoryResult> {
      if (closed) {
        return { status: "skipped", reason: "Session closed" };
      }
      try {
        return await syncConversationHistory({
          messenger,
          messages: messageStore,
          conversationId,
          peerId,
          authFetch,
          fetchPage: syncOptions?.fetchPage,
          pageSize: syncOptions?.pageSize,
          maxPages: syncOptions?.maxPages,
          fullResync: syncOptions?.fullResync,
        });
      } catch (err) {
        return {
          status: "skipped",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },

    onKeyChanged(listener: MessagingKeyChangeListener): () => void {
      if (closed) {
        return () => {};
      }
      keyChangedListeners.add(listener);
      return () => {
        keyChangedListeners.delete(listener);
      };
    },

    close(): void {
      if (closed) return;
      closed = true;
      detachVerification();
      keyChangedListeners.clear();
      signalStore.close();
      messageStore.close();
      verificationStore.close();
    },
  };
}
