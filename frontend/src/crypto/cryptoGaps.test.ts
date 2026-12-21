import { afterEach, describe, expect, it, vi } from "vitest";
import { fromBase64, toBase64, validatePreKeyBundle } from "./bundle";
import { syncConversationHistory } from "./historySync";
import { IndexedDBSignalStore } from "./IndexedDBSignalStore";
import { ensureKeysPublished } from "./keyPublisher";
import { buildPreKeyBundle, ensureIdentity, generateSignedPreKey } from "./keys";
import {
  buildMediaPayload,
  decryptMedia,
  encryptMedia,
  MAX_MEDIA_BYTES,
  MediaDecryptError,
  MediaIntegrityError,
  MediaTooLargeError,
  MediaTypeError,
  MediaUploadError,
  parseMediaPayload,
  uploadMedia,
} from "./media";
import { SessionManager } from "./session";
import { InMemoryBundleProvider } from "./bundleProvider";
import { MessageStore } from "../store/messageStore";
import type { SecureMessenger } from "./secureMessaging";

const CONV_ID = "33333333-3333-4333-8333-333333333333";
const MEDIA_ID = "44444444-4444-4444-8444-444444444444";

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP_HEADER = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

function b64(len: number, fill = 0x05): string {
  return toBase64(new Uint8Array(len).fill(fill).buffer);
}

function validBundle() {
  return {
    userId: "alice",
    registrationId: 123,
    identityKey: b64(33),
    signedPreKey: { keyId: 1, publicKey: b64(33), signature: b64(64) },
    oneTimePreKeys: [{ keyId: 1, publicKey: b64(33) }],
    createdAt: "2026-12-19T10:00:00Z",
  };
}

const storesToWipe: Array<{ wipe: () => Promise<void> }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (storesToWipe.length > 0) {
    await storesToWipe.pop()!.wipe();
  }
});

describe("bundle.ts validation edge cases", () => {
  it("fromBase64 rejects empty, invalid characters, and malformed padding", () => {
    expect(() => fromBase64("")).toThrow("Invalid base64 string");
    expect(() => fromBase64("!!!")).toThrow("Invalid base64 string");
    expect(() => fromBase64("abc")).toThrow("Invalid base64 string");
  });

  it("validatePreKeyBundle rejects invalid shapes, keys, dates, and duplicate prekey IDs", () => {
    const cases: unknown[] = [
      null,
      [],
      { ...validBundle(), userId: "   " },
      { ...validBundle(), registrationId: 0 },
      { ...validBundle(), createdAt: "2026-12-19" },
      { ...validBundle(), createdAt: "2026-99-99T10:00:00Z" },
      { ...validBundle(), identityKey: b64(16) },
      { ...validBundle(), signedPreKey: [] },
      { ...validBundle(), signedPreKey: { keyId: 0, publicKey: b64(33), signature: b64(64) } },
      { ...validBundle(), signedPreKey: { keyId: 1, publicKey: b64(16), signature: b64(64) } },
      { ...validBundle(), signedPreKey: { keyId: 1, publicKey: b64(33), signature: b64(16) } },
      { ...validBundle(), oneTimePreKeys: {} },
      { ...validBundle(), oneTimePreKeys: [null] },
      { ...validBundle(), oneTimePreKeys: [{ keyId: 0, publicKey: b64(33) }] },
      {
        ...validBundle(),
        oneTimePreKeys: [
          { keyId: 7, publicKey: b64(33) },
          { keyId: 7, publicKey: b64(33) },
        ],
      },
      { ...validBundle(), oneTimePreKeys: [{ keyId: 1, publicKey: b64(10) }] },
    ];
    for (const c of cases) {
      expect(validatePreKeyBundle(c)).toBe(false);
    }
    expect(validatePreKeyBundle(validBundle())).toBe(true);
  });
});

describe("keys.ts buildPreKeyBundle error guards", () => {
  it("throws explicit errors for missing identity, registrationId, signed prekey, signature, and one-time prekey", async () => {
    const store = new IndexedDBSignalStore("keys-gap-test");
    storesToWipe.push(store);

    await expect(buildPreKeyBundle(store, 1)).rejects.toThrow("Identity key pair not found");

    const { identityKeyPair } = await ensureIdentity(store);
    await store.removeSignedPreKey(1);
    await expect(buildPreKeyBundle(store, 1)).rejects.toThrow("Signed prekey 1 not found");

    await store.storeSignedPreKey(1, identityKeyPair); // no signature attached
    await expect(buildPreKeyBundle(store, 1)).rejects.toThrow("has no signature attached");

    await generateSignedPreKey(store, identityKeyPair, 2);
    await expect(buildPreKeyBundle(store, 2, 999)).rejects.toThrow("One-time prekey 999 not found");
  });
});

describe("keyPublisher.ts error branches", () => {
  it("returns skipped on non-2xx or invalid JSON from /keys/count", async () => {
    const store = new IndexedDBSignalStore("pub-gap-1");
    storesToWipe.push(store);

    const r403 = await ensureKeysPublished({
      userId: "pub-gap-1",
      store,
      authFetch: async () => new Response("nope", { status: 403 }),
    });
    expect(r403).toEqual({ status: "skipped", published: false, reason: "HTTP 403" });

    const badJson = await ensureKeysPublished({
      userId: "pub-gap-1",
      store,
      authFetch: async () => new Response("not-json", { status: 200 }),
    });
    expect(badJson.status).toBe("skipped");
    expect(badJson.published).toBe(false);
    expect(badJson.reason).toContain("Invalid JSON");
  });

  it("returns failed when PUT /keys/bundle throws or fails and tolerates non-JSON 2xx response", async () => {
    const store = new IndexedDBSignalStore("pub-gap-2");
    storesToWipe.push(store);

    const netFail = await ensureKeysPublished({
      userId: "pub-gap-2",
      store,
      authFetch: async (path) => {
        if (path === "/keys/count") {
          return new Response(JSON.stringify({ one_time_prekeys: 0, signed_prekey_id: null }), {
            status: 200,
          });
        }
        throw new Error("put boom");
      },
    });
    expect(netFail).toEqual({ status: "failed", published: false, reason: "put boom" });

    const okNonJson = await ensureKeysPublished({
      userId: "pub-gap-2",
      store,
      authFetch: async (path, init) => {
        if (path === "/keys/count") {
          return new Response(
            JSON.stringify({
              one_time_prekeys: init?.method === "GET" ? 50 : 0,
              signed_prekey_id: null,
            }),
            { status: 200 },
          );
        }
        return new Response("ok-no-json", { status: 200 });
      },
    });
    expect(okNonJson.published).toBe(true);
    expect(okNonJson.status).toBe("ok");
  });
});

describe("media.ts error and validation branches", () => {
  it("validates GIF/WebP magic bytes and rejects mismatched/oversize/disallowed media", async () => {
    const gifEnc = await encryptMedia(GIF_HEADER, "image/gif");
    expect(await decryptMedia(gifEnc)).toEqual(GIF_HEADER);

    const webpEnc = await encryptMedia(WEBP_HEADER, "image/webp");
    expect(await decryptMedia(webpEnc)).toEqual(WEBP_HEADER);

    await expect(encryptMedia(PNG_HEADER, "image/gif")).rejects.toBeInstanceOf(MediaTypeError);
    await expect(encryptMedia(PNG_HEADER, "image/webp")).rejects.toBeInstanceOf(MediaTypeError);
    await expect(encryptMedia(PNG_HEADER, "image/jpeg")).rejects.toBeInstanceOf(MediaTypeError);
    await expect(encryptMedia(GIF_HEADER, "image/png")).rejects.toBeInstanceOf(MediaTypeError);
    await expect(encryptMedia(PNG_HEADER, "application/pdf")).rejects.toBeInstanceOf(MediaTypeError);
    await expect(encryptMedia(new Uint8Array(0), "image/png")).rejects.toBeInstanceOf(
      MediaTooLargeError,
    );
    await expect(encryptMedia(new Uint8Array(MAX_MEDIA_BYTES + 1), "image/png")).rejects.toBeInstanceOf(
      MediaTooLargeError,
    );
  });

  it("rejects truncated ciphertext before subtle.decrypt and wrong key/IV lengths on matching hash", async () => {
    const enc = await encryptMedia(PNG_HEADER, "image/png");
    const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
    await expect(
      decryptMedia({
        ...enc,
        ciphertext: enc.ciphertext.slice(0, enc.ciphertext.length - 4),
      }),
    ).rejects.toBeInstanceOf(MediaIntegrityError);
    expect(decryptSpy).not.toHaveBeenCalled();

    // Matching SHA-256 with wrong key length -> MediaDecryptError
    await expect(
      decryptMedia({ ...enc, key: b64(16) }),
    ).rejects.toBeInstanceOf(MediaDecryptError);

    // Matching SHA-256 with wrong IV length -> MediaDecryptError
    await expect(
      decryptMedia({ ...enc, iv: b64(8) }),
    ).rejects.toBeInstanceOf(MediaDecryptError);
  });

  it("uploadMedia handles network error, non-JSON error body, invalid 2xx JSON, and missing media_id", async () => {
    await expect(
      uploadMedia({
        ciphertext: PNG_HEADER,
        conversationId: CONV_ID,
        authFetch: async () => {
          throw new Error("offline");
        },
      }),
    ).rejects.toBeInstanceOf(MediaUploadError);

    await expect(
      uploadMedia({
        ciphertext: PNG_HEADER,
        conversationId: CONV_ID,
        authFetch: async () => new Response("server text", { status: 502 }),
      }),
    ).rejects.toMatchObject({ status: 502 });

    await expect(
      uploadMedia({
        ciphertext: PNG_HEADER,
        conversationId: CONV_ID,
        authFetch: async () => new Response("not-json", { status: 200 }),
      }),
    ).rejects.toMatchObject({ message: "Server returned invalid JSON response" });

    await expect(
      uploadMedia({
        ciphertext: PNG_HEADER,
        conversationId: CONV_ID,
        authFetch: async () => new Response(JSON.stringify({}), { status: 200 }),
      }),
    ).rejects.toMatchObject({ message: "Server response missing media_id" });
  });

  it("buildMediaPayload and parseMediaPayload reject malformed fields", async () => {
    const enc = await encryptMedia(PNG_HEADER, "image/png");
    expect(() => buildMediaPayload(enc, "NOT-A-UUID")).toThrow("Invalid media_id");

    const valid = buildMediaPayload(enc, MEDIA_ID);
    const badPayloads: unknown[] = [
      null,
      [],
      { ...valid, extra: 1 },
      { ...valid, type: "FILE" },
      { ...valid, media_id: "bad-id" },
      { ...valid, key: 123 },
      { ...valid, key: "!!!" },
      { ...valid, key: b64(16) },
      { ...valid, iv: 123 },
      { ...valid, iv: "!!!" },
      { ...valid, iv: b64(8) },
      { ...valid, sha256: "UPPERCASE" },
      { ...valid, mime: "text/plain" },
      { ...valid, size: 0 },
      { ...valid, size: MAX_MEDIA_BYTES + 1 },
    ];
    for (const bad of badPayloads) {
      expect(() => parseMediaPayload(bad)).toThrow();
    }
    expect(parseMediaPayload(valid)).toEqual(valid);
  });
});

describe("session.ts listener unsubscribe and envelope type checks", () => {
  it("unsubscribes listeners and rejects unsupported envelope types on decrypt", async () => {
    const store = new IndexedDBSignalStore("sess-gap-1");
    storesToWipe.push(store);
    const bundles = new InMemoryBundleProvider();
    const sm = new SessionManager("alice", store, bundles);

    const onId = vi.fn();
    const onKc = vi.fn();
    const offId = sm.addOnIdentityListener(onId);
    const offKc = sm.addOnKeyChangedListener(onKc);
    offId();
    offKc();

    await expect(
      sm.decrypt("bob", { type: 99 as 1, body: b64(16) }),
    ).rejects.toThrow("Unsupported envelope type: 99");
    expect(onId).not.toHaveBeenCalled();
    expect(onKc).not.toHaveBeenCalled();
  });
});

describe("historySync.ts error containment", () => {
  it("returns skipped when custom fetchPage throws or reconcileHistory throws unexpectedly", async () => {
    const msgStore = new MessageStore("hs-gap-1");
    storesToWipe.push(msgStore);

    const mockMessenger = {
      reconcileHistory: vi.fn().mockRejectedValue(new Error("reconcile crash")),
    } as unknown as SecureMessenger;

    const r1 = await syncConversationHistory({
      conversationId: CONV_ID,
      peerId: "bob",
      messenger: mockMessenger,
      messages: msgStore,
      authFetch: async () => new Response("[]", { status: 200 }),
      fetchPage: async () => {
        throw new Error("page fetch failed");
      },
    });
    expect(r1).toEqual({ status: "skipped", reason: "page fetch failed" });

    const r2 = await syncConversationHistory({
      conversationId: CONV_ID,
      peerId: "bob",
      messenger: mockMessenger,
      messages: msgStore,
      authFetch: async () => new Response("[]", { status: 200 }),
      fetchPage: async () => [],
    });
    expect(r2.status).toBe("skipped");
    if (r2.status === "skipped") {
      expect(r2.reason).toContain("reconcile crash");
    }
  });
});
