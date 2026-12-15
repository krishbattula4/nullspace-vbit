import { WS_URL } from "./api";
import { getAccessToken, getRefreshToken, refreshAccessToken } from "./auth";
import {
  MAX_BODY_BYTES,
  ProtocolError,
  encodeClientFrame,
  parseServerFrame,
  type AuthFrame,
  type AuthOkFrame,
  type ClientFrame,
  type PongFrame,
  type ServerAckFrame,
  type ServerDeleteFrame,
  type ServerDeliveredFrame,
  type ServerEditFrame,
  type ServerErrorFrame,
  type ServerFrame,
  type ServerMessageFrame,
  type ServerPresenceFrame,
  type ServerReadFrame,
  type ServerRetractFrame,
  type ServerTypingFrame,
} from "./protocol";

export const MAX_WIRE_FRAME_BYTES = MAX_BODY_BYTES;
export const RECONNECT_BASE_DELAY_MS = 500;
export const RECONNECT_MAX_DELAY_MS = 8000;
export const DEAD_CONNECTION_TIMEOUT_MS = 70_000;

export const WS_CLOSE_AUTH_FAILED = 4401;
export const WS_CLOSE_HEARTBEAT_TIMEOUT = 4408;
export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_ABNORMAL = 1006;
export const WS_CLOSE_POLICY_VIOLATION = 1008;
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
export const WS_CLOSE_INTERNAL_ERROR = 1011;

export type WsConnectionStatus =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "authenticated"
  | "reconnecting"
  | "auth_failed";

export interface AuthFailedEvent {
  reason: string;
  code?: number;
  error?: unknown;
}

export interface WsClientErrorEvent {
  code: string;
  message: string;
  error?: unknown;
}

export interface WsEventMap {
  MESSAGE: ServerMessageFrame;
  ACK: ServerAckFrame;
  DELIVERED: ServerDeliveredFrame;
  READ: ServerReadFrame;
  EDIT: ServerEditFrame;
  DELETE: ServerDeleteFrame;
  RETRACT: ServerRetractFrame;
  TYPING: ServerTypingFrame;
  PRESENCE: ServerPresenceFrame;
  ERROR: ServerErrorFrame;
  frame: ServerFrame;
  status: WsConnectionStatus;
  auth_ok: AuthOkFrame;
  auth_failed: AuthFailedEvent;
  error: WsClientErrorEvent;
}

export type WsEventName = keyof WsEventMap;
export type WsEventHandler<K extends WsEventName> = (data: WsEventMap[K]) => void;

export interface WebSocketCloseEventLike {
  code: number;
  reason?: string;
}

export interface WebSocketMessageEventLike {
  data: unknown;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketConstructor {
  new (url: string): WebSocketLike;
  readonly CONNECTING?: number;
  readonly OPEN?: number;
  readonly CLOSING?: number;
  readonly CLOSED?: number;
}

export interface WsClientOptions {
  url?: string;
  getToken?: () => string | null | Promise<string | null>;
  WebSocketImpl?: WebSocketConstructor;
  random?: () => number;
}

export interface WsClient {
  connect(): void;
  disconnect(): void;
  dispose(): void;
  send(frame: ClientFrame): void;
  isAuthenticated(): boolean;
  isDisposed(): boolean;
  getStatus(): WsConnectionStatus;
  getUserId(): string | null;
  on<K extends WsEventName>(event: K, handler: WsEventHandler<K>): () => void;
}

const textEncoder = new TextEncoder();

function resolveDefaultWsUrl(): string {
  const envUrl = import.meta.env.VITE_WS_URL;
  if (typeof envUrl === "string" && envUrl.length > 0) {
    return envUrl;
  }
  return WS_URL;
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

export function createWsClient(options: WsClientOptions = {}): WsClient {
  const endpointUrl = options.url ?? resolveDefaultWsUrl();
  const getToken = options.getToken ?? getAccessToken;
  const random = options.random ?? Math.random;

  let activeSocket: WebSocketLike | null = null;
  let status: WsConnectionStatus = "disconnected";
  let authenticated = false;
  let disposed = false;
  let manualDisconnect = false;
  let currentUserId: string | null = null;

  let reconnectAttempt = 0;
  let authRetryCount = 0;
  let lastFailedAuthToken: string | null = null;
  let pendingRefreshedToken: string | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let deadConnectionTimer: ReturnType<typeof setTimeout> | null = null;

  let connectionGeneration = 0;

  const listeners: { [K in WsEventName]?: Set<WsEventHandler<K>> } = {};

  function resolveWebSocketConstructor(): WebSocketConstructor {
    const ctor =
      options.WebSocketImpl ??
      (typeof globalThis.WebSocket !== "undefined"
        ? (globalThis.WebSocket as unknown as WebSocketConstructor)
        : undefined);
    if (!ctor) {
      throw new Error("WebSocket implementation is not available in this environment");
    }
    return ctor;
  }

  function getWsConstants(ctor: WebSocketConstructor): { connecting: number; open: number } {
    return {
      connecting: ctor.CONNECTING ?? 0,
      open: ctor.OPEN ?? 1,
    };
  }

  function emit<K extends WsEventName>(event: K, data: WsEventMap[K]): void {
    const set = listeners[event] as Set<WsEventHandler<K>> | undefined;
    if (!set || set.size === 0) {
      return;
    }

    for (const handler of Array.from(set)) {
      try {
        const result: unknown = handler(data);
        if (
          result !== null &&
          typeof result === "object" &&
          "catch" in result &&
          typeof (result as Promise<void>).catch === "function"
        ) {
          (result as Promise<void>).catch((err) => {
            console.error(`[wsClient] Async listener error for "${event}"`, err);
          });
        }
      } catch (err) {
        console.error(`[wsClient] Listener error for "${event}"`, err);
      }
    }
  }

  function setStatus(next: WsConnectionStatus): void {
    if (status === next) {
      return;
    }
    status = next;
    emit("status", next);
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearDeadConnectionTimer(): void {
    if (deadConnectionTimer !== null) {
      clearTimeout(deadConnectionTimer);
      deadConnectionTimer = null;
    }
  }

  function resetDeadConnectionTimer(socket: WebSocketLike, connGen: number): void {
    clearDeadConnectionTimer();
    if (disposed || manualDisconnect || socket !== activeSocket || connGen !== connectionGeneration) {
      return;
    }
    deadConnectionTimer = setTimeout(() => {
      deadConnectionTimer = null;
      if (disposed || manualDisconnect || socket !== activeSocket || connGen !== connectionGeneration) {
        return;
      }
      closeActiveSocket(WS_CLOSE_NORMAL, "dead_connection");
      scheduleReconnect();
    }, DEAD_CONNECTION_TIMEOUT_MS);
  }

  function detachSocket(socket: WebSocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
  }

  function closeActiveSocket(code: number, reason: string): void {
    clearDeadConnectionTimer();
    const socket = activeSocket;
    activeSocket = null;
    authenticated = false;
    if (!socket) {
      return;
    }
    detachSocket(socket);
    const ctor = options.WebSocketImpl ?? (globalThis.WebSocket as unknown as WebSocketConstructor | undefined);
    const { connecting, open } = ctor ? getWsConstants(ctor) : { connecting: 0, open: 1 };
    if (socket.readyState === connecting || socket.readyState === open) {
      try {
        socket.close(code, reason);
      } catch {
        // Ignore close errors on already-closing sockets.
      }
    }
  }

  function computeReconnectDelayMs(attempt: number): number {
    const baseDelay = Math.min(
      RECONNECT_BASE_DELAY_MS * 2 ** attempt,
      RECONNECT_MAX_DELAY_MS,
    );
    // Equal jitter keeps delays bounded within [0.5 * baseDelay, baseDelay]
    // so backoff still grows monotonically and never exceeds RECONNECT_MAX_DELAY_MS.
    const jitter = 0.5 + 0.5 * clampUnitInterval(random());
    return Math.round(baseDelay * jitter);
  }

  function scheduleReconnect(): void {
    if (disposed || manualDisconnect) {
      return;
    }
    clearReconnectTimer();
    const delayMs = computeReconnectDelayMs(reconnectAttempt);
    reconnectAttempt += 1;
    setStatus("reconnecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!disposed && !manualDisconnect) {
        openSocket();
      }
    }, delayMs);
  }

  function failAuthentication(reason: string, code?: number, error?: unknown): void {
    clearReconnectTimer();
    authRetryCount = 0;
    lastFailedAuthToken = null;
    pendingRefreshedToken = null;
    closeActiveSocket(WS_CLOSE_NORMAL, "auth_failed");
    setStatus("auth_failed");
    emit("auth_failed", { reason, code, error });
  }

  function dispatchApplicationFrame(frame: ServerFrame): void {
    switch (frame.type) {
      case "MESSAGE":
        emit("MESSAGE", frame);
        break;
      case "ACK":
        emit("ACK", frame);
        break;
      case "DELIVERED":
        emit("DELIVERED", frame);
        break;
      case "READ":
        emit("READ", frame);
        break;
      case "EDIT":
        emit("EDIT", frame);
        break;
      case "DELETE":
        emit("DELETE", frame);
        break;
      case "RETRACT":
        emit("RETRACT", frame);
        break;
      case "TYPING":
        emit("TYPING", frame);
        break;
      case "PRESENCE":
        emit("PRESENCE", frame);
        break;
      case "ERROR":
        emit("ERROR", frame);
        break;
    }
    emit("frame", frame);
  }

  async function handleAuthClose4401(reason: string, connGen: number): Promise<void> {
    if (reason === "session_revoked") {
      failAuthentication("session_revoked", WS_CLOSE_AUTH_FAILED);
      return;
    }

    if (authRetryCount >= 1) {
      failAuthentication(reason || "auth_failed", WS_CLOSE_AUTH_FAILED);
      return;
    }

    setStatus("reconnecting");

    try {
      const refreshed = await refreshAccessToken();
      if (disposed || manualDisconnect || connGen !== connectionGeneration) {
        return;
      }
      authRetryCount += 1;
      pendingRefreshedToken = refreshed;
      openSocket();
    } catch (err) {
      if (disposed || manualDisconnect || connGen !== connectionGeneration) {
        return;
      }
      if (getRefreshToken() === null) {
        failAuthentication("refresh_failed", WS_CLOSE_AUTH_FAILED, err);
        return;
      }
      closeActiveSocket(WS_CLOSE_NORMAL, "refresh_retry");
      scheduleReconnect();
    }
  }

  function openSocket(): void {
    if (disposed || manualDisconnect) {
      return;
    }

    const WebSocketCtor = resolveWebSocketConstructor();
    const { connecting, open } = getWsConstants(WebSocketCtor);

    if (
      activeSocket &&
      (activeSocket.readyState === connecting || activeSocket.readyState === open)
    ) {
      return;
    }

    clearReconnectTimer();
    clearDeadConnectionTimer();
    const connGen = (connectionGeneration += 1);
    authenticated = false;
    setStatus("connecting");

    const socket = new WebSocketCtor(endpointUrl);
    activeSocket = socket;
    let sentAuthToken: string | null = null;

    socket.onopen = () => {
      if (disposed || manualDisconnect || socket !== activeSocket || connGen !== connectionGeneration) {
        return;
      }

      setStatus("authenticating");
      resetDeadConnectionTimer(socket, connGen);

      void (async () => {
        let token: string | null = null;
        try {
          token = await getToken();
        } catch (err) {
          if (disposed || manualDisconnect || socket !== activeSocket || connGen !== connectionGeneration) {
            return;
          }
          failAuthentication("token_unavailable", undefined, err);
          return;
        }

        if (
          (!token || token === lastFailedAuthToken) &&
          pendingRefreshedToken &&
          pendingRefreshedToken !== lastFailedAuthToken
        ) {
          token = pendingRefreshedToken;
        }
        pendingRefreshedToken = null;

        if (!token) {
          if (authRetryCount >= 1) {
            failAuthentication("missing_token");
            return;
          }
          try {
            token = await refreshAccessToken();
            if (disposed || manualDisconnect || socket !== activeSocket || connGen !== connectionGeneration) {
              return;
            }
            authRetryCount += 1;
          } catch (err) {
            if (disposed || manualDisconnect || socket !== activeSocket || connGen !== connectionGeneration) {
              return;
            }
            if (getRefreshToken() === null) {
              failAuthentication("missing_token", undefined, err);
              return;
            }
            closeActiveSocket(WS_CLOSE_NORMAL, "refresh_retry");
            scheduleReconnect();
            return;
          }
        }

        if (
          disposed ||
          manualDisconnect ||
          socket !== activeSocket ||
          connGen !== connectionGeneration ||
          socket.readyState !== open
        ) {
          return;
        }

        sentAuthToken = token;
        const authFrame: AuthFrame = { type: "AUTH", token };
        try {
          socket.send(JSON.stringify(authFrame));
        } catch (err) {
          emit("error", {
            code: "send_failed",
            message: err instanceof Error ? err.message : String(err),
            error: err,
          });
        }
      })();
    };

    socket.onmessage = (event: WebSocketMessageEventLike) => {
      if (disposed || socket !== activeSocket || connGen !== connectionGeneration) {
        return;
      }

      resetDeadConnectionTimer(socket, connGen);

      if (typeof event.data !== "string") {
        console.warn("[wsClient] Ignoring non-text WebSocket frame");
        return;
      }

      let parsed: ReturnType<typeof parseServerFrame>;
      try {
        parsed = parseServerFrame(event.data);
      } catch (err) {
        console.warn("[wsClient] Ignoring malformed or unknown server frame", err);
        return;
      }

      if (parsed.type === "AUTH_OK") {
        authenticated = true;
        currentUserId = parsed.user_id;
        reconnectAttempt = 0;
        authRetryCount = 0;
        lastFailedAuthToken = null;
        pendingRefreshedToken = null;
        setStatus("authenticated");
        emit("auth_ok", parsed);
        return;
      }

      if (parsed.type === "PING") {
        if (socket.readyState === open) {
          const pongFrame: PongFrame = { type: "PONG" };
          try {
            socket.send(JSON.stringify(pongFrame));
          } catch (err) {
            console.warn("[wsClient] Failed to send PONG frame", err);
          }
        }
        return;
      }

      if (parsed.type === "PONG") {
        return;
      }

      if (!authenticated) {
        console.warn("[wsClient] Ignoring application frame received before AUTH_OK");
        return;
      }

      dispatchApplicationFrame(parsed);
    };

    socket.onerror = (event: unknown) => {
      if (disposed || socket !== activeSocket || connGen !== connectionGeneration) {
        return;
      }
      emit("error", {
        code: "socket_error",
        message: "WebSocket transport error",
        error: event,
      });
    };

    socket.onclose = (event: WebSocketCloseEventLike) => {
      if (disposed || socket !== activeSocket || connGen !== connectionGeneration) {
        return;
      }

      clearDeadConnectionTimer();
      detachSocket(socket);
      activeSocket = null;
      authenticated = false;

      if (manualDisconnect) {
        setStatus("disconnected");
        return;
      }

      const code = typeof event?.code === "number" ? event.code : WS_CLOSE_ABNORMAL;
      const reason = typeof event?.reason === "string" ? event.reason : "";

      if (code === WS_CLOSE_AUTH_FAILED) {
        if (reason === "auth_timeout") {
          scheduleReconnect();
          return;
        }
        lastFailedAuthToken = sentAuthToken;
        void handleAuthClose4401(reason, connGen);
        return;
      }

      if (code === WS_CLOSE_POLICY_VIOLATION) {
        emit("error", {
          code: "policy_violation",
          message: reason || "WebSocket connection rejected by policy",
        });
        setStatus("disconnected");
        return;
      }

      if (code === WS_CLOSE_MESSAGE_TOO_BIG) {
        // Never queue or blindly retry oversized frames. Reconnect cleanly so live traffic recovers.
        emit("error", {
          code: "message_too_big",
          message: reason || "WebSocket closed due to oversized message",
        });
        scheduleReconnect();
        return;
      }

      if (
        code === WS_CLOSE_HEARTBEAT_TIMEOUT ||
        code === WS_CLOSE_ABNORMAL ||
        code === WS_CLOSE_INTERNAL_ERROR
      ) {
        scheduleReconnect();
        return;
      }

      // Unexpected closure with any other code (e.g. 1001 going away or server-initiated 1000)
      scheduleReconnect();
    };
  }

  return {
    connect(): void {
      if (disposed) {
        return;
      }
      manualDisconnect = false;
      openSocket();
    },

    disconnect(): void {
      if (disposed) {
        return;
      }
      manualDisconnect = true;
      connectionGeneration += 1;
      clearReconnectTimer();
      clearDeadConnectionTimer();
      authRetryCount = 0;
      lastFailedAuthToken = null;
      pendingRefreshedToken = null;
      closeActiveSocket(WS_CLOSE_NORMAL, "client_disconnect");
      setStatus("disconnected");
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      manualDisconnect = true;
      connectionGeneration += 1;
      clearReconnectTimer();
      clearDeadConnectionTimer();
      closeActiveSocket(WS_CLOSE_NORMAL, "client_disposed");
      status = "disconnected";
      currentUserId = null;

      for (const key of Object.keys(listeners) as WsEventName[]) {
        listeners[key]?.clear();
        delete listeners[key];
      }
    },

    send(frame: ClientFrame): void {
      if (disposed) {
        throw new Error("WebSocket client is disposed");
      }

      const WebSocketCtor = options.WebSocketImpl ?? (globalThis.WebSocket as unknown as WebSocketConstructor | undefined);
      const openState = WebSocketCtor ? getWsConstants(WebSocketCtor).open : 1;

      if (!activeSocket || activeSocket.readyState !== openState) {
        throw new Error("WebSocket is not open");
      }

      if (!authenticated) {
        throw new Error("WebSocket is not authenticated");
      }

      const encoded = encodeClientFrame(frame);
      const byteLength = textEncoder.encode(encoded).byteLength;
      if (byteLength > MAX_WIRE_FRAME_BYTES) {
        throw new ProtocolError(
          "frame_too_large",
          `Encoded frame size ${byteLength} bytes exceeds maximum ${MAX_WIRE_FRAME_BYTES} bytes`,
        );
      }

      activeSocket.send(encoded);
    },

    isAuthenticated(): boolean {
      return authenticated;
    },

    isDisposed(): boolean {
      return disposed;
    },

    getStatus(): WsConnectionStatus {
      return status;
    },

    getUserId(): string | null {
      return currentUserId;
    },

    on<K extends WsEventName>(event: K, handler: WsEventHandler<K>): () => void {
      if (disposed) {
        return () => {};
      }
      let set = listeners[event] as Set<WsEventHandler<K>> | undefined;
      if (!set) {
        set = new Set();
        (listeners as Record<WsEventName, Set<WsEventHandler<K>> | undefined>)[event] = set;
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  };
}
