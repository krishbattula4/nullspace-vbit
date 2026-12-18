import { describe, expect, it, vi } from "vitest";
import { ChatApiError, createChatApi } from "./chatApi";
import { HistoryParseError } from "./history";

const CONV_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const MSG_ID = "55555555-5555-4555-8555-555555555555";
const VER_ID = "88888888-8888-4888-8888-888888888888";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("chatApi", () => {
  it("lists and parses conversations via GET /conversations", async () => {
    const authFetch = vi.fn().mockResolvedValue(
      jsonResponse([
        {
          id: CONV_ID,
          user_a_id: "11111111-1111-4111-8111-111111111111",
          user_b_id: USER_ID,
          peer: {
            user_id: USER_ID,
            username: "bob",
            display_name: "Bob",
            created_at: "2026-12-01T00:00:00Z",
          },
          verified_by_me: false,
          verified_by_peer: false,
          created_at: "2026-12-01T00:00:00Z",
          last_message_at: "2026-12-10T10:00:00+00:00",
          unread_count: 3,
        },
      ]),
    );

    const api = createChatApi(authFetch);
    const list = await api.listConversations();

    expect(authFetch).toHaveBeenCalledWith("/conversations", {
      method: "GET",
      signal: undefined,
    });
    expect(list).toEqual([
      {
        id: CONV_ID,
        peer: {
          user_id: USER_ID,
          username: "bob",
          display_name: "Bob",
          created_at: "2026-12-01T00:00:00.000000Z",
        },
        createdAt: "2026-12-01T00:00:00.000000Z",
        lastMessageAt: "2026-12-10T10:00:00.000000Z",
        unreadCount: 3,
      },
    ]);
  });

  it("creates or retrieves a conversation via POST /conversations", async () => {
    const authFetch = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          id: CONV_ID,
          peer: {
            user_id: USER_ID,
            username: "bob",
            display_name: "Bob",
            created_at: "2026-12-01T00:00:00Z",
          },
          created_at: "2026-12-02T00:00:00Z",
          last_message_at: null,
          unread_count: 0,
        },
        201,
      ),
    );

    const api = createChatApi(authFetch);
    const created = await api.createConversation(USER_ID);

    expect(authFetch).toHaveBeenCalledWith("/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ peer_id: USER_ID }),
      signal: undefined,
    });
    expect(created.id).toBe(CONV_ID);
    expect(created.lastMessageAt).toBeNull();
  });

  it("fetches and validates paginated messages via GET /conversations/{id}/messages", async () => {
    const authFetch = vi.fn().mockResolvedValue(
      jsonResponse([
        {
          id: MSG_ID,
          conversation_id: CONV_ID,
          sender_id: USER_ID,
          client_msg_id: "66666666-6666-4666-8666-666666666666",
          current_version: 1,
          status: "SENT",
          created_at: "2026-12-10T10:00:00Z",
          delivered_at: null,
          read_at: null,
          versions: [
            {
              id: VER_ID,
              message_id: MSG_ID,
              version_no: 1,
              ctype: 1,
              ciphertext: "eyJ0eXBlIjoiVEVYVCIsInRleHQiOiJoaSJ9",
              action: "CREATE",
              actor_id: USER_ID,
              created_at: "2026-12-10T10:00:00Z",
              erased_at: null,
            },
          ],
        },
      ]),
    );

    const api = createChatApi(authFetch);
    const messages = await api.fetchMessages(CONV_ID, { before: MSG_ID, limit: 25 });

    expect(authFetch).toHaveBeenCalledWith(
      `/conversations/${CONV_ID}/messages?limit=25&before=${MSG_ID}`,
      { method: "GET", signal: undefined },
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe(MSG_ID);

    authFetch.mockResolvedValueOnce(jsonResponse([{ bad: "shape" }]));
    await expect(api.fetchMessages(CONV_ID)).rejects.toThrow(HistoryParseError);
  });

  it("skips network for invalid user search lengths, encodes valid queries, and surfaces 429 Retry-After", async () => {
    const authFetch = vi.fn().mockResolvedValue(
      jsonResponse([
        {
          user_id: USER_ID,
          username: "bob_1",
          display_name: "Bob One",
          created_at: "2026-12-01T00:00:00Z",
        },
      ]),
    );

    const api = createChatApi(authFetch);

    // < 2 or > 32 chars short-circuits cleanly
    expect(await api.searchUsers("")).toEqual([]);
    expect(await api.searchUsers(" a ")).toEqual([]);
    expect(await api.searchUsers("a".repeat(33))).toEqual([]);
    expect(authFetch).not.toHaveBeenCalled();

    const controller = new AbortController();
    const results = await api.searchUsers("  bo_1%  ", { signal: controller.signal });
    expect(authFetch).toHaveBeenCalledWith("/users/search?q=bo_1%25", {
      method: "GET",
      signal: controller.signal,
    });
    expect(results).toEqual([
      {
        user_id: USER_ID,
        username: "bob_1",
        display_name: "Bob One",
        created_at: "2026-12-01T00:00:00.000000Z",
      },
    ]);

    authFetch.mockResolvedValueOnce(
      jsonResponse({ detail: "rate_limited" }, 429, { "Retry-After": "12" }),
    );
    await expect(api.searchUsers("bob")).rejects.toMatchObject({
      name: "ChatApiError",
      status: 429,
      detail: "rate_limited",
      retryAfterSeconds: 12,
    });
  });

  it("throws ChatApiError with backend detail on HTTP errors and malformed responses", async () => {
    const authFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ detail: "conversation_not_found" }, 404))
      .mockResolvedValueOnce(jsonResponse({ unexpected: true }, 200));

    const api = createChatApi(authFetch);

    await expect(api.fetchMessages(CONV_ID)).rejects.toMatchObject({
      status: 404,
      detail: "conversation_not_found",
    });

    await expect(api.listConversations()).rejects.toBeInstanceOf(ChatApiError);
  });

  it("verifyConversation posts to /conversations/{id}/verify with no body and parses ConversationApiRecord", async () => {
    const authFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          id: CONV_ID,
          user_a_id: "11111111-1111-4111-8111-111111111111",
          user_b_id: USER_ID,
          peer: {
            user_id: USER_ID,
            username: "bob",
            display_name: "Bob",
            created_at: "2026-12-01T00:00:00Z",
          },
          verified_by_me: true,
          verified_by_peer: false,
          created_at: "2026-12-01T00:00:00Z",
          last_message_at: null,
          unread_count: 0,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ detail: "conversation_not_found" }, 404));

    const api = createChatApi(authFetch);
    const controller = new AbortController();
    const record = await api.verifyConversation(CONV_ID, { signal: controller.signal });

    expect(authFetch).toHaveBeenCalledWith(`/conversations/${CONV_ID}/verify`, {
      method: "POST",
      signal: controller.signal,
    });
    expect(record.id).toBe(CONV_ID);
    expect(record.peer.user_id).toBe(USER_ID);

    await expect(api.verifyConversation(CONV_ID)).rejects.toMatchObject({
      status: 404,
      detail: "conversation_not_found",
    });
  });
});
