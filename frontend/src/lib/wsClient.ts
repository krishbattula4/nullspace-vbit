import { syncConversationHistory, type SyncConversationHistoryResult } from "../crypto/historySync";
import type { SecureMessenger } from "../crypto/secureMessaging";
import { MessageStore } from "../store/messageStore";
import { WS_URL } from "./api";
import { authFetch as defaultAuthFetch, getAccessToken, refreshAccessToken } from "./auth";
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

export interface ConversationSyncEntry {
  conversationId: string;
  peerId: string;
  sync: SyncConversationHistoryResult;
}

export interface HistorySyncedEvent {
  userId: string;
  results: ConversationSyncEntry[];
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
  history_synced: HistorySyncedEvent;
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

export interface ConversationSyncTarget {
  conversationId: string;
  peerId: string;
}

interface RawConversationResponse {
  id?: unknown;
  user_a_id?: unknown;
  user_b_id?: unknown;
  peer?: {
    user_id?: unknown;
  } | null;
  conversationId?: unknown;
  peerId?: unknown;
}

export type ConversationSourceItem = ConversationSyncTarget | RawConversationResponse;

export interface WsClientOptions {
  url?: string;
  getToken?: () => string | null | Promise<string | null>;
  WebSocketImpl?: WebSocketConstructor;
  random?: () => number;
  messenger?: SecureMessenger;
  messages?: MessageStore;
  authFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  getConversations?: () =>
    | Promise<readonly ConversationSourceItem[]>
    | readonly ConversationSourceItem[];
}

export interface WsClient {
  connect(): void;
  disconnect(): void;
  dispose(): void;
  send(frame: ClientFrame): void;
  setMessenger(messenger: SecureMessenger | null, messages?: MessageStore | null): void;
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

function extractConversationTarget(
  item: ConversationSourceItem,
  currentUserId: string,
): ConversationSyncTarget | null {
  if (!item || typeof item !== "object") {
    return null;
  }

  const raw = item as RawConversationResponse;
  if (typeof raw.conversationId === "string" && typeof raw.peerId === "string") {
    return { conversationId: raw.conversationId, peerId: raw.peerId };
  }

  if (typeof raw.id !== "string") {
    return null;
  }

  if (raw.peer && typeof raw.peer.user_id === "string") {
    return { conversationId: raw.id, peerId: raw.peer.user_id };
  }

  if (typeof raw.user_a_id === "string" && typeof raw.user_b_id === "string") {
    const peerId = raw.user_a_id === currentUserId ? raw.user_b_id : raw.user_a_id;
    return { conversationId: raw.id, peerId };
  }

  return null;
}

export function createWsClient(options: WsClientOptions = {}): WsClient {
  const endpointUrl = options.url ?? resolveDefaultWsUrl();
  const getToken = options.getToken ?? getAccessToken;
  const random = options.random ?? Math.random;
  const resolvedAuthFetch = options.authFetch ?? defaultAuthFetch;
  const getConversations = options.getConversations;

  let activeMessenger: SecureMessenger | null = options.messenger ?? null;
  let activeMessages: MessageStore | null = options.messages ?? null;
  let ownedMessageStore: MessageStore | null = null;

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

  let connectionGeneration = 0;
  let authGeneration = 0;
  let frameChain: Promise<void> = Promise.resolve();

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

  function detachSocket(socket: WebSocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
  }

  function closeActiveSocket(code: number, reason: string): void {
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

  async function fetchConversationTargets(userId: string): Promise<ConversationSyncTarget[]> {
    if (getConversations) {
      const items = await getConversations();
      return items
        .map((item) => extractConversationTarget(item, userId))
        .filter((target): target is ConversationSyncTarget => target !== null);
    }

    const res = await resolvedAuthFetch("/conversations", { method: "GET" });
    if (!res.ok) {
      console.warn(`[wsClient] Failed to fetch conversations for sync: HTTP ${res.status}`);
      return [];
    }

    const payload: unknown = await res.json();
    if (!Array.isArray(payload)) {
      console.warn("[wsClient] Unexpected /conversations response shape; expected array");
      return [];
    }

    return payload
      .map((item) => extractConversationTarget(item as ConversationSourceItem, userId))
      .filter((target): target is ConversationSyncTarget => target !== null);
  }

  function resolveMessageStoreForSync(userId: string): MessageStore {
    if (activeMessages) {
      return activeMessages;
    }
    if (ownedMessageStore && ownedMessageStore.userId === userId) {
      return ownedMessageStore;
    }
    if (ownedMessageStore) {
      ownedMessageStore.close();
      ownedMessageStore = null;
    }
    ownedMessageStore = new MessageStore(userId);
    return ownedMessageStore;
  }

  async function synchronizeHistory(userId: string, gen: number): Promise<void> {
    if (!activeMessenger) {
      return;
    }

    let targets: ConversationSyncTarget[];
    try {
      targets = await fetchConversationTargets(userId);
    } catch (err) {
      console.warn("[wsClient] Conversation list fetch failed during history sync", err);
      return;
    }

    if (disposed || gen !== authGeneration) {
      return;
    }

    const messagesStore = resolveMessageStoreForSync(userId);
    const results: ConversationSyncEntry[] = [];

    for (const target of targets) {
      if (disposed || gen !== authGeneration || !activeMessenger) {
        return;
      }

      let sync: SyncConversationHistoryResult;
      try {
        sync = await syncConversationHistory({
          messenger: activeMessenger,
          messages: messagesStore,
          conversationId: target.conversationId,
          peerId: target.peerId,
          authFetch: resolvedAuthFetch,
        });
      } catch (err) {
        sync = {
          status: "skipped",
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      if (sync.status === "skipped") {
        console.warn(
          `[wsClient] Skipped history sync for conversation ${target.conversationId}: ${sync.reason}`,
        );
      }

      results.push({
        conversationId: target.conversationId,
        peerId: target.peerId,
        sync,
      });
    }

    if (!disposed && gen === authGeneration) {
      emit("history_synced", { userId, results });
    }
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

  function enqueueServerFrame(frame: ServerFrame): void {
    frameChain = frameChain
      .then(async () => {
        if (disposed) {
          return;
        }
        if (activeMessenger) {
          try {
            await activeMessenger.onServerFrame(frame);
          } catch (err) {
            console.error("[wsClient] SecureMessenger failed to process server frame", err);
            emit("error", {
              code: "messenger_error",
              message: err instanceof Error ? err.message : String(err),
              error: err,
            });
          }
        }
        if (!disposed) {
          dispatchApplicationFrame(frame);
        }
      })
      .catch((err) => {
        console.error("[wsClient] Unexpected error in sequential frame chain", err);
      });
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

    authRetryCount += 1;

    try {
      const refreshed = await refreshAccessToken();
      if (disposed || manualDisconnect || connGen !== connectionGeneration) {
        return;
      }
      pendingRefreshedToken = refreshed;
      openSocket();
    } catch (err) {
      if (disposed || manualDisconnect || connGen !== connectionGeneration) {
        return;
      }
      failAuthentication("refresh_failed", WS_CLOSE_AUTH_FAILED, err);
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
          authRetryCount += 1;
          try {
            token = await refreshAccessToken();
          } catch (err) {
            if (disposed || manualDisconnect || socket !== activeSocket || connGen !== connectionGeneration) {
              return;
            }
            failAuthentication("missing_token", undefined, err);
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
        const currentAuthGen = (authGeneration += 1);
        setStatus("authenticated");
        emit("auth_ok", parsed);
        void synchronizeHistory(parsed.user_id, currentAuthGen);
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

      enqueueServerFrame(parsed);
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
      authGeneration += 1;
      clearReconnectTimer();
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
      authGeneration += 1;
      clearReconnectTimer();
      closeActiveSocket(WS_CLOSE_NORMAL, "client_disposed");
      status = "disconnected";
      currentUserId = null;

      if (ownedMessageStore) {
        ownedMessageStore.close();
        ownedMessageStore = null;
      }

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

    setMessenger(messenger: SecureMessenger | null, messages?: MessageStore | null): void {
      activeMessenger = messenger;
      if (messages !== undefined) {
        activeMessages = messages;
      }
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
