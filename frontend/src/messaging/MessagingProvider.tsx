import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { authFetch, getAccessToken } from "../lib/auth";
import { useAuth } from "../lib/AuthContext";
import type { ClientFrame, ServerFrame } from "../lib/protocol";
import { createMessagingSession, type MessagingSession } from "./session";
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
  /** Transport callback used by `SecureMessenger` to send outgoing `ClientFrame`s. */
  sendFrame?: (frame: ClientFrame) => void | Promise<void>;
  /** Optional socket event source emitting `"frame"` events with `ServerFrame`s. */
  socket?: MessagingSocket | null;
  /** Optional interval timer override (defaults to global `setInterval`/`clearInterval`). */
  timer?: MessagingTimer;
  /** Interval between background key-publication runs (defaults to 6 hours). */
  publishIntervalMs?: number;
}

interface InternalMessagingState {
  userId: string | null;
  status: MessagingStatus;
  session: MessagingSession | null;
  keysStatus: KeysStatus;
}

const IDLE_STATE: InternalMessagingState = {
  userId: null,
  status: "idle",
  session: null,
  keysStatus: "idle",
};

export function MessagingProvider({
  children,
  sendFrame,
  socket,
  timer = defaultTimer,
  publishIntervalMs = KEY_PUBLISH_INTERVAL_MS,
}: MessagingProviderProps) {
  const { user } = useAuth();
  const userId = user?.user_id ?? null;

  const [state, setState] = useState<InternalMessagingState>(IDLE_STATE);

  const sendFrameRef = useRef(sendFrame);
  sendFrameRef.current = sendFrame;

  const timerRef = useRef(timer);
  timerRef.current = timer;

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

  const value = useMemo<MessagingContextValue>(() => {
    if (!userId) {
      return { status: "idle", session: null, keysStatus: "idle" };
    }
    if (state.userId !== userId) {
      return { status: "starting", session: null, keysStatus: "idle" };
    }
    return {
      status: state.status,
      session: state.session,
      keysStatus: state.keysStatus,
    };
  }, [userId, state]);

  return <MessagingContext.Provider value={value}>{children}</MessagingContext.Provider>;
}
