import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { authFetch, getAccessToken } from "../lib/auth";
import { useAuth } from "../lib/AuthContext";
import {
  clearUserSessionStorage,
  type DraftStorageKind,
  type StorageLike,
} from "../lib/draftStore";
import type { ClientFrame, ServerFrame } from "../lib/protocol";
import { createWsClient, type WsClient, type WsClientOptions } from "../lib/wsClient";
import {
  createPlaintextTransport,
  type PlaintextTransportApi,
} from "./plaintextTransport";
import { createMessagingSession, type MessagingSession } from "./session";
import type {
  MessagingTransport,
  MessagingTransportSnapshot,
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
  /** Optional replacement transport factory (used in tests and P3.6b swap). */
  createTransport?: (options: {
    userId: string;
    sendFrame: (frame: ClientFrame) => void | Promise<void>;
  }) => MessagingTransport;
  /** Optional REST API override for the default plaintext transport. */
  transportApi?: PlaintextTransportApi;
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

  useEffect(() => {
    if (!userId) {
      setState(IDLE_STATE);
      return;
    }

    let cancelled = false;
    let session: MessagingSession;

    try {
      session = createMessagingSession({
        userId,
        authFetch,
        getToken: getAccessToken,
        sendFrame: (frame) => {
          if (sendFrameRef.current) {
            return sendFrameRef.current(frame);
          }
          return Promise.reject(new Error("Messaging transport is not connected"));
        },
      });
    } catch {
      setState({
        userId,
        status: "error",
        session: null,
        keysStatus: "idle",
      });
      return;
    }

    setState({
      userId,
      status: "ready",
      session,
      keysStatus: "publishing",
    });

    let publishing = false;
    const runPublish = async () => {
      if (cancelled || publishing) return;
      publishing = true;
      try {
        const result = await session.publishKeys();
        if (cancelled) return;
        setState((prev) =>
          prev.session === session ? { ...prev, keysStatus: result.status } : prev,
        );
      } catch {
        if (cancelled) return;
        setState((prev) =>
          prev.session === session ? { ...prev, keysStatus: "failed" } : prev,
        );
      } finally {
        publishing = false;
        if (cancelled) {
          session.close();
        }
      }
    };

    // Defer initial IndexedDB work past StrictMode's synchronous mount/unmount cycle.
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void runPublish();
      }
    });

    const activeTimer = timerRef.current;
    const intervalId = activeTimer.setInterval(() => {
      void runPublish();
    }, publishIntervalMs);

    return () => {
      cancelled = true;
      activeTimer.clearInterval(intervalId);
      session.close();
    };
  }, [userId, publishIntervalMs]);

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
      setTransportState(IDLE_TRANSPORT_STATE);
      return;
    }

    let cancelled = false;
    const wsClient = socket
      ? null
      : (wsClientFactoryRef.current ?? createWsClient)({ getToken: getAccessToken });

    const forwardSendFrame = (frame: ClientFrame) => {
      if (sendFrameRef.current) {
        return sendFrameRef.current(frame);
      }
      if (wsClient) {
        wsClient.send(frame);
        return;
      }
      throw new Error("Messaging transport is not connected");
    };

    const transport = createTransportRef.current
      ? createTransportRef.current({ userId, sendFrame: forwardSendFrame })
      : createPlaintextTransport({
          userId,
          authFetch,
          sendFrame: forwardSendFrame,
          api: transportApiRef.current,
          draftStorage: draftStorageRef.current,
          storageKind: effectiveStorageKind,
          ackTimeoutMs: ackTimeoutMsRef.current,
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

    // Live WsClient frames route strictly to the active transport (never SecureMessenger/historySync).
    const unsubWsFrame = wsClient
      ? wsClient.on("frame", (frame) => {
          transport.handleServerFrame(frame);
        })
      : null;

    const unsubWsStatus = wsClient
      ? wsClient.on("status", (nextStatus) => {
          transport.handleConnectionStatus(nextStatus);
        })
      : null;

    if (wsClient) {
      transport.handleConnectionStatus(wsClient.getStatus());
      // Defer WebSocket connection past React StrictMode's synchronous mount/unmount cycle.
      void Promise.resolve().then(() => {
        if (!cancelled) {
          wsClient.connect();
        }
      });
    }

    return () => {
      cancelled = true;
      unsubWsFrame?.();
      unsubWsStatus?.();
      unsubTransport();
      transport.dispose();
      wsClient?.dispose();
    };
  }, [userId, socket, effectiveStorageKind]);

  const activeSession = state.userId === userId ? state.session : null;

  useEffect(() => {
    if (!activeSession || !socket) {
      return;
    }
    const unsubscribe = socket.on("frame", (frame) => {
      void activeSession.handleServerFrame(frame);
    });
    return () => {
      unsubscribe();
    };
  }, [activeSession, socket]);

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
      retryMessage: (conversationId: string, clientMsgId: string) => {
        if (!activeTransport) {
          return { ok: false as const, error: "Messaging transport is not ready" };
        }
        return activeTransport.retryMessage(conversationId, clientMsgId);
      },
      setDraft: (conversationId: string, text: string) => {
        activeTransport?.setDraft(conversationId, text);
      },
      markConversationRead: (conversationId: string) => {
        activeTransport?.markConversationRead(conversationId);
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
      ...transportActions,
    };
  }, [userId, state, activeSession, activeTransport, transportState.snapshot, transportActions]);

  return <MessagingContext.Provider value={value}>{children}</MessagingContext.Provider>;
}
