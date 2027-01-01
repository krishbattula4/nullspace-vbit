import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { authFetch, getAccessToken } from "../lib/auth";
import type { PreparedImage } from "../lib/imagePrep";
import type { RecordedVoice } from "../lib/voiceRecorder";
import { useAuth } from "../lib/AuthContext";
import {
  clearUserSessionStorage,
  type DraftStorageKind,
  type StorageLike,
} from "../lib/draftStore";
import type { ClientFrame, ServerFrame } from "../lib/protocol";
import { createWsClient, type WsClient, type WsClientOptions } from "../lib/wsClient";
import {
  createEncryptedTransport,
  type EncryptedTransport,
} from "./encryptedTransport";
import { createMessagingSession, type MessagingSession } from "./session";
import type {
  MessagingApi,
  MessagingTransport,
  MessagingTransportSnapshot,
  SendMediaOptions,
} from "./transport";
import {
  MessagingContext,
  type KeysStatus,
  type MessagingContextValue,
  type MessagingStatus,
} from "./useMessaging";

export const KEY_PUBLISH_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Minimal event-subscription interface for an incoming WebSocket client.
 * `MessagingProvider` subscribes to `"frame"` events carrying `ServerFrame`
 * payloads and invokes the returned cleanup function on unmount or session close.
 */
export interface MessagingSocket {
  on(event: "frame", handler: (frame: ServerFrame) => void): () => void;
}

/**
 * Injectable interval timer interface used by `MessagingProvider` for periodic
 * key publication and prekey maintenance, allowing deterministic unit tests.
 */
export interface MessagingTimer {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

const defaultTimer: MessagingTimer = {
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
};

export interface MessagingProviderProps {
  children: ReactNode;
  /** Transport callback override for sending outgoing `ClientFrame`s. */
  sendFrame?: (frame: ClientFrame) => void | Promise<void>;
  /** Optional socket event source emitting `"frame"` events with `ServerFrame`s. */
  socket?: MessagingSocket | null;
  /** Optional interval timer override (defaults to global `setInterval`/`clearInterval`). */
  timer?: MessagingTimer;
  /** Interval between background key-publication runs (defaults to 6 hours). */
  publishIntervalMs?: number;
  /** Optional WebSocket client factory override (defaults to `createWsClient`). */
  wsClientFactory?: (options?: WsClientOptions) => WsClient;
  /** Optional replacement transport factory (used in tests). */
  createTransport?: (options: {
    userId: string;
    sendFrame: (frame: ClientFrame) => void | Promise<void>;
  }) => MessagingTransport;
  /** Optional REST API override for the encrypted transport. */
  transportApi?: MessagingApi;
  /** Optional draft storage override for deterministic unit tests. */
  draftStorage?: StorageLike | null;
  /** Optional ACK timeout override (defaults to 10,000 ms). */
  ackTimeoutMs?: number;
}

interface InternalMessagingState {
  userId: string | null;
  status: MessagingStatus;
  session: MessagingSession | null;
  keysStatus: KeysStatus;
}

interface InternalTransportState {
  userId: string | null;
  transport: MessagingTransport | null;
  snapshot: MessagingTransportSnapshot;
}

const IDLE_STATE: InternalMessagingState = {
  userId: null,
  status: "idle",
  session: null,
  keysStatus: "idle",
};

const IDLE_TRANSPORT_SNAPSHOT: MessagingTransportSnapshot = {
  connectionStatus: "disconnected",
  conversations: [],
  conversationsLoading: false,
  conversationsError: null,
  activeConversationId: null,
  timelines: {},
  drafts: {},
  peerTrustStates: {},
  peerKeyChangeTokens: {},
  editingTarget: null,
  editErrors: {},
};

const IDLE_TRANSPORT_STATE: InternalTransportState = {
  userId: null,
  transport: null,
  snapshot: IDLE_TRANSPORT_SNAPSHOT,
};

export function MessagingProvider({
  children,
  sendFrame,
  socket,
  timer = defaultTimer,
  publishIntervalMs = KEY_PUBLISH_INTERVAL_MS,
  wsClientFactory,
  createTransport,
  transportApi,
  draftStorage,
  ackTimeoutMs,
}: MessagingProviderProps) {
  const { user, storageKind, authEndReason } = useAuth();
  const userId = user?.user_id ?? null;
  const effectiveStorageKind: DraftStorageKind =
    storageKind === "session" ? "session" : "local";
  const prevUserIdRef = useRef<string | null>(null);

  const [state, setState] = useState<InternalMessagingState>(IDLE_STATE);
  const [transportState, setTransportState] =
    useState<InternalTransportState>(IDLE_TRANSPORT_STATE);
  const [sessionRevision, setSessionRevision] = useState(0);

  const sendFrameRef = useRef(sendFrame);
  sendFrameRef.current = sendFrame;

  const timerRef = useRef(timer);
  timerRef.current = timer;

  const wsClientFactoryRef = useRef(wsClientFactory);
  wsClientFactoryRef.current = wsClientFactory;

  const createTransportRef = useRef(createTransport);
  createTransportRef.current = createTransport;

  const transportApiRef = useRef(transportApi);
  transportApiRef.current = transportApi;

  const draftStorageRef = useRef(draftStorage);
  draftStorageRef.current = draftStorage;

  const ackTimeoutMsRef = useRef(ackTimeoutMs);
  ackTimeoutMsRef.current = ackTimeoutMs;

  const runPublishRef = useRef<(() => Promise<KeysStatus>) | null>(null);

  useEffect(() => {
    const prevUserId = prevUserIdRef.current;
    prevUserIdRef.current = userId;
    if (prevUserId && !userId && authEndReason !== "expired") {
      clearUserSessionStorage(
        prevUserId,
        draftStorageRef.current ? [draftStorageRef.current] : [],
      );
    }
  }, [userId, authEndReason]);

  useEffect(() => {
    if (!userId) {
      runPublishRef.current = null;
      setState(IDLE_STATE);
      setTransportState(IDLE_TRANSPORT_STATE);
      return;
    }

    let cancelled = false;
    const wsClient = socket
      ? null
      : (wsClientFactoryRef.current ?? createWsClient)({ getToken: getAccessToken });

    const rawSendFrame = (frame: ClientFrame): void | Promise<void> => {
      if (sendFrameRef.current) {
        return sendFrameRef.current(frame);
      }
      if (wsClient) {
        wsClient.send(frame);
        return;
      }
      return Promise.reject(new Error("Messaging transport is not connected"));
    };

    let encryptedTransport: EncryptedTransport | null = null;
    let session: MessagingSession;

    try {
      session = createMessagingSession({
        userId,
        authFetch,
        getToken: getAccessToken,
        sendFrame: (frame) => {
          if (encryptedTransport) {
            return encryptedTransport.dispatchClientFrame(frame, rawSendFrame);
          }
          return rawSendFrame(frame);
        },
      });
    } catch {
      runPublishRef.current = null;
      wsClient?.dispose();
      setState({
        userId,
        status: "error",
        session: null,
        keysStatus: "idle",
      });
      setTransportState(IDLE_TRANSPORT_STATE);
      return;
    }

    let transport: MessagingTransport;
    if (createTransportRef.current) {
      transport = createTransportRef.current({ userId, sendFrame: rawSendFrame });
    } else {
      encryptedTransport = createEncryptedTransport({
        userId,
        session,
        authFetch,
        api: transportApiRef.current,
        draftStorage: draftStorageRef.current,
        storageKind: effectiveStorageKind,
        ackTimeoutMs: ackTimeoutMsRef.current,
        sendFrame: rawSendFrame,
      });
      transport = encryptedTransport;
    }

    setState({
      userId,
      status: "ready",
      session,
      keysStatus: "publishing",
    });

    setTransportState({
      userId,
      transport,
      snapshot: transport.getSnapshot(),
    });

    const unsubTransport = transport.subscribe((nextSnapshot) => {
      if (cancelled) return;
      setTransportState((prev) =>
        prev.transport === transport ? { ...prev, snapshot: nextSnapshot } : prev,
      );
    });

    // Single incoming frame pipeline: socket/WsClient -> transport -> SecureMessenger (once).
    const handleIncomingFrame = (frame: ServerFrame) => {
      if (cancelled) return;
      if (wsClient) {
        const wsUserId = wsClient.getUserId();
        if (wsUserId && wsUserId !== userId) {
          return;
        }
      }
      transport.handleServerFrame(frame);
    };

    const unsubWsFrame = wsClient
      ? wsClient.on("frame", handleIncomingFrame)
      : socket
        ? socket.on("frame", handleIncomingFrame)
        : null;

    const unsubWsStatus = wsClient
      ? wsClient.on("status", (nextStatus) => {
          if (cancelled) return;
          transport.handleConnectionStatus(nextStatus);
        })
      : null;

    if (wsClient) {
      transport.handleConnectionStatus(wsClient.getStatus());
    }

    let publishing = false;
    let initialPublishDone = false;
    const runPublish = async (): Promise<KeysStatus> => {
      if (cancelled || publishing) {
        return "skipped";
      }
      publishing = true;
      let resolvedStatus: KeysStatus = "failed";
      try {
        const result = await session.publishKeys();
        resolvedStatus = result.status;
        if (!cancelled) {
          encryptedTransport?.setKeysStatus(result.status);
          setState((prev) =>
            prev.session === session ? { ...prev, keysStatus: result.status } : prev,
          );
        }
      } catch {
        resolvedStatus = "failed";
        if (!cancelled) {
          encryptedTransport?.setKeysStatus("failed");
          setState((prev) =>
            prev.session === session ? { ...prev, keysStatus: "failed" } : prev,
          );
        }
      } finally {
        publishing = false;
        if (cancelled) {
          session.close();
        }
      }
      return resolvedStatus;
    };

    runPublishRef.current = runPublish;

    // Defer key publication and WebSocket connection past React StrictMode's synchronous mount/unmount cycle.
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      const initialKeysStatus = await runPublish();
      initialPublishDone = true;
      if (cancelled) return;
      encryptedTransport?.markSessionReady(initialKeysStatus);
      if (wsClient) {
        wsClient.connect();
      }
    });

    // If initial publish was skipped/failed while offline, retry when WS authenticates.
    const unsubWsRetryKeys = wsClient
      ? wsClient.on("status", (nextStatus) => {
          if (cancelled || !initialPublishDone || nextStatus !== "authenticated") return;
          setState((prev) => {
            if (
              prev.session === session &&
              (prev.keysStatus === "skipped" || prev.keysStatus === "failed")
            ) {
              void runPublish();
            }
            return prev;
          });
        })
      : null;

    return () => {
      cancelled = true;
      if (runPublishRef.current === runPublish) {
        runPublishRef.current = null;
      }
      unsubWsFrame?.();
      unsubWsStatus?.();
      unsubWsRetryKeys?.();
      unsubTransport();
      transport.dispose();
      wsClient?.dispose();
      if (!publishing) {
        session.close();
      }
    };
  }, [userId, socket, effectiveStorageKind, sessionRevision]);

  useEffect(() => {
    if (!userId || state.userId !== userId || !state.session) {
      return;
    }
    const activeTimer = timerRef.current;
    const intervalId = activeTimer.setInterval(() => {
      void runPublishRef.current?.();
    }, publishIntervalMs);
    return () => {
      activeTimer.clearInterval(intervalId);
    };
  }, [userId, state.userId, state.session, publishIntervalMs]);

  const activeSession = state.userId === userId ? state.session : null;
  const activeTransport =
    userId && transportState.userId === userId ? transportState.transport : null;

  const transportActions = useMemo(
    () => ({
      setActiveConversation: (conversationId: string | null) => {
        activeTransport?.setActiveConversation(conversationId);
      },
      refreshConversations: async () => {
        if (activeTransport) {
          await activeTransport.refreshConversations();
        }
      },
      startConversation: async (peerId: string) => {
        if (!activeTransport) {
          throw new Error("Messaging transport is not ready");
        }
        return activeTransport.startConversation(peerId);
      },
      loadOlderMessages: async (conversationId: string) => {
        if (activeTransport) {
          await activeTransport.loadOlderMessages(conversationId);
        }
      },
      retryLoadMessages: async (conversationId: string) => {
        if (activeTransport) {
          await activeTransport.retryLoadMessages(conversationId);
        }
      },
      sendMessage: (conversationId: string, text: string) => {
        if (!activeTransport) {
          return { ok: false as const, error: "Messaging transport is not ready" };
        }
        return activeTransport.sendMessage(conversationId, text);
      },
      sendSticker: (conversationId: string, stickerId: string) => {
        if (!activeTransport?.sendSticker) {
          return { ok: false as const, error: "Sticker sending is not available." };
        }
        return activeTransport.sendSticker(conversationId, stickerId);
      },
      retryMessage: (conversationId: string, clientMsgId: string) => {
        if (!activeTransport) {
          return { ok: false as const, error: "Messaging transport is not ready" };
        }
        return activeTransport.retryMessage(conversationId, clientMsgId);
      },
      sendMedia: async (
        conversationId: string,
        prepared: PreparedImage,
        options?: SendMediaOptions,
      ) => {
        if (!activeTransport?.sendMedia) {
          return { ok: false as const, error: "Photo sending is not available." };
        }
        return activeTransport.sendMedia(conversationId, prepared, options);
      },
      sendVoice: async (
        conversationId: string,
        recorded: RecordedVoice,
        options?: SendMediaOptions,
      ) => {
        if (!activeTransport?.sendVoice) {
          return { ok: false as const, error: "Voice message sending is not available." };
        }
        return activeTransport.sendVoice(conversationId, recorded, options);
      },
      retryMedia: async (conversationId: string, clientMsgId: string) => {
        if (!activeTransport?.retryMedia) {
          return { ok: false as const, error: "Photo retry is not available." };
        }
        return activeTransport.retryMedia(conversationId, clientMsgId);
      },
      markPeerVerified: async (peerId: string, conversationId?: string) => {
        if (!activeTransport) {
          throw new Error("Messaging transport is not ready");
        }
        await activeTransport.markPeerVerified(peerId, conversationId);
      },
      continueWithNewKey: async (conversationId: string, clientMsgId: string) => {
        if (!activeTransport) {
          return { ok: false as const, error: "Messaging transport is not ready" };
        }
        return activeTransport.continueWithNewKey(conversationId, clientMsgId);
      },
      setDraft: (conversationId: string, text: string) => {
        activeTransport?.setDraft(conversationId, text);
      },
      markConversationRead: (conversationId: string) => {
        activeTransport?.markConversationRead(conversationId);
      },
      startEdit: (conversationId: string, messageId: string, initialText?: string) => {
        if (!activeTransport?.startEdit) {
          return { ok: false as const, code: "send_failed", error: "Editing is not available." };
        }
        return activeTransport.startEdit(conversationId, messageId, initialText);
      },
      cancelEdit: () => {
        activeTransport?.cancelEdit?.();
      },
      saveEdit: async (newText: string) => {
        if (!activeTransport?.saveEdit) {
          return { ok: false as const, code: "send_failed", error: "Editing is not available." };
        }
        return activeTransport.saveEdit(newText);
      },
      retryRejectedEdit: (conversationId: string, messageId: string) => {
        if (!activeTransport?.retryRejectedEdit) {
          return { ok: false as const, code: "send_failed", error: "Editing is not available." };
        }
        return activeTransport.retryRejectedEdit(conversationId, messageId);
      },
      clearEditError: (messageId: string) => {
        activeTransport?.clearEditError?.(messageId);
      },
      reloadSession: () => {
        setSessionRevision((n) => n + 1);
      },
    }),
    [activeTransport],
  );

  const value = useMemo<MessagingContextValue>(() => {
    const snap = activeTransport ? transportState.snapshot : IDLE_TRANSPORT_SNAPSHOT;

    const baseStatus: MessagingStatus = !userId
      ? "idle"
      : state.userId !== userId
        ? "starting"
        : state.status;
    const baseKeysStatus: KeysStatus =
      !userId || state.userId !== userId ? "idle" : state.keysStatus;

    return {
      status: baseStatus,
      session: activeSession,
      keysStatus: baseKeysStatus,
      connectionStatus: snap.connectionStatus,
      conversations: snap.conversations,
      conversationsLoading: snap.conversationsLoading,
      conversationsError: snap.conversationsError,
      activeConversationId: snap.activeConversationId,
      timelines: snap.timelines,
      drafts: snap.drafts,
      peerTrustStates: snap.peerTrustStates ?? {},
      peerKeyChangeTokens: snap.peerKeyChangeTokens ?? {},
      editingTarget: snap.editingTarget ?? null,
      editErrors: snap.editErrors ?? {},
      authFetch,
      ...transportActions,
    };
  }, [userId, state, activeSession, activeTransport, transportState.snapshot, transportActions]);

  return <MessagingContext.Provider value={value}>{children}</MessagingContext.Provider>;
}
