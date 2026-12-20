import { authFetch as defaultAuthFetch } from "./auth";
import { normalizeTimestamp, parseHistoryPage, type ServerHistoryMessage } from "./history";
import type { ChatPeer } from "../messaging/transport";

export const DEFAULT_HISTORY_PAGE_SIZE = 50;
export const MIN_USER_SEARCH_QUERY_LEN = 2;
export const MAX_USER_SEARCH_QUERY_LEN = 32;

export type AuthFetchFn = (path: string, init?: RequestInit) => Promise<Response>;

export interface ConversationApiRecord {
  id: string;
  peer: ChatPeer;
  createdAt: string;
  lastMessageAt: string | null;
  unreadCount: number;
}

export class ChatApiError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly retryAfterSeconds: number | null;

  constructor(
    message: string,
    status: number,
    detail = "",
    retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "ChatApiError";
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
    Object.setPrototypeOf(this, ChatApiError.prototype);
  }
}

export interface ChatApi {
  listConversations(options?: { signal?: AbortSignal }): Promise<ConversationApiRecord[]>;
  createConversation(
    peerId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConversationApiRecord>;
  fetchMessages(
    conversationId: string,
    options?: { before?: string; limit?: number; signal?: AbortSignal },
  ): Promise<ServerHistoryMessage[]>;
  searchUsers(query: string, options?: { signal?: AbortSignal }): Promise<ChatPeer[]>;
  verifyConversation(
    conversationId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConversationApiRecord>;
}

function parseRetryAfter(res: Response): number | null {
  const raw = res.headers.get("Retry-After");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(1, Math.ceil(seconds));
  const dateMs = Date.parse(raw);
  return Number.isNaN(dateMs) ? null : Math.max(1, Math.ceil((dateMs - Date.now()) / 1000));
}

async function throwApiError(res: Response, fallbackPrefix: string): Promise<never> {
  let detail = "";
  try {
    const body = (await res.clone().json()) as { detail?: unknown };
    if (typeof body?.detail === "string") {
      detail = body.detail;
    }
  } catch {
    // Non-JSON error response; fall back to HTTP status.
  }

  const retryAfter = res.status === 429 ? parseRetryAfter(res) : null;
  const message =
    res.status === 429
      ? `Too many requests. Please wait ${retryAfter ?? 30} seconds and try again.`
      : detail
        ? `${fallbackPrefix}: ${detail}`
        : `${fallbackPrefix} (HTTP ${res.status})`;

  throw new ChatApiError(message, res.status, detail, retryAfter);
}

export function parseUserPublic(raw: unknown): ChatPeer {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ChatApiError("Invalid user payload", 500, "invalid_response");
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.user_id !== "string" ||
    typeof obj.username !== "string" ||
    typeof obj.display_name !== "string" ||
    typeof obj.created_at !== "string"
  ) {
    throw new ChatApiError("Malformed user response", 500, "invalid_response");
  }
  return {
    user_id: obj.user_id,
    username: obj.username,
    display_name: obj.display_name,
    created_at: normalizeTimestamp(obj.created_at),
  };
}

export function parseConversationRecord(raw: unknown): ConversationApiRecord {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ChatApiError("Invalid conversation payload", 500, "invalid_response");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || typeof obj.created_at !== "string") {
    throw new ChatApiError("Malformed conversation response", 500, "invalid_response");
  }
  const peer = parseUserPublic(obj.peer);
  return {
    id: obj.id,
    peer,
    createdAt: normalizeTimestamp(obj.created_at),
    lastMessageAt:
      typeof obj.last_message_at === "string" ? normalizeTimestamp(obj.last_message_at) : null,
    unreadCount: typeof obj.unread_count === "number" ? obj.unread_count : 0,
  };
}

/**
 * Creates typed REST API helpers for conversations, message history, and user search.
 */
export function createChatApi(authFetch: AuthFetchFn = defaultAuthFetch): ChatApi {
  return {
    async listConversations(
      options: { signal?: AbortSignal } = {},
    ): Promise<ConversationApiRecord[]> {
      const res = await authFetch("/conversations", {
        method: "GET",
        signal: options.signal,
      });
      if (!res.ok) {
        return throwApiError(res, "Failed to load conversations");
      }
      const data: unknown = await res.json();
      if (!Array.isArray(data)) {
        throw new ChatApiError("Conversations response must be an array", 500, "invalid_response");
      }
      return data.map(parseConversationRecord);
    },

    async createConversation(
      peerId: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<ConversationApiRecord> {
      const res = await authFetch("/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peer_id: peerId }),
        signal: options.signal,
      });
      if (!res.ok) {
        return throwApiError(res, "Failed to start conversation");
      }
      const data: unknown = await res.json();
      return parseConversationRecord(data);
    },

    async fetchMessages(
      conversationId: string,
      options: { before?: string; limit?: number; signal?: AbortSignal } = {},
    ): Promise<ServerHistoryMessage[]> {
      const params = new URLSearchParams();
      params.set("limit", String(options.limit ?? DEFAULT_HISTORY_PAGE_SIZE));
      if (options.before) {
        params.set("before", options.before);
      }
      const res = await authFetch(
        `/conversations/${encodeURIComponent(conversationId)}/messages?${params.toString()}`,
        {
          method: "GET",
          signal: options.signal,
        },
      );
      if (!res.ok) {
        return throwApiError(res, "Failed to load messages");
      }
      const data: unknown = await res.json();
      return parseHistoryPage(data);
    },

    async searchUsers(
      query: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<ChatPeer[]> {
      const trimmed = query.trim();
      if (
        trimmed.length < MIN_USER_SEARCH_QUERY_LEN ||
        trimmed.length > MAX_USER_SEARCH_QUERY_LEN
      ) {
        return [];
      }
      const params = new URLSearchParams({ q: trimmed });
      const res = await authFetch(`/users/search?${params.toString()}`, {
        method: "GET",
        signal: options.signal,
      });
      if (!res.ok) {
        return throwApiError(res, "Failed to search users");
      }
      const data: unknown = await res.json();
      if (!Array.isArray(data)) {
        throw new ChatApiError("User search response must be an array", 500, "invalid_response");
      }
      return data.map(parseUserPublic);
    },

    async verifyConversation(
      conversationId: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<ConversationApiRecord> {
      const res = await authFetch(
        `/conversations/${encodeURIComponent(conversationId)}/verify`,
        {
          method: "POST",
          signal: options.signal,
        },
      );
      if (!res.ok) {
        return throwApiError(res, "Failed to mark conversation verified");
      }
      const data: unknown = await res.json();
      return parseConversationRecord(data);
    },
  };
}
