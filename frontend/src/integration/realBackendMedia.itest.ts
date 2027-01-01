/**
 * Integration check: encrypted photo upload, send, download, tamper rejection, and 403 isolation.
 * NOT part of `npm test`. Run via `python scripts/integration_check.py`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildMediaPayload,
  downloadMedia,
  encryptMedia,
  MediaDownloadError,
  MediaIntegrityError,
  uploadMedia,
  type MediaPayload,
} from "../crypto/media";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { API, Client, MARKER, waitFor } from "./itestClient";

describe("encrypted photo messages against the real backend", () => {
  let alice: Client;
  let bob: Client;
  let outsider: Client;
  let conversationId = "";

  beforeAll(async () => {
    expect(API, "VITE_ITEST_API must be set; run scripts/integration_check.py").not.toBe("");
    // Register minimal users (3 total) to stay well within production rate limits.
    alice = await Client.register("media_alice");
    bob = await Client.register("media_bob");
    outsider = await Client.register("media_out");

    for (const client of [alice, bob]) {
      const pub = await client.publishKeys();
      expect(pub, JSON.stringify(pub)).toMatchObject({ status: "ok", published: true });
    }

    const res = await alice.authFetch("/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ peer_id: bob.userId }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    conversationId = ((await res.json()) as { id: string }).id;

    await alice.connect();
    await bob.connect();
  });

  afterAll(async () => {
    for (const client of [alice, bob, outsider]) {
      if (!client) continue;
      await client.disconnect();
      await client.wipeDevice();
    }
  });

  it("M1. A sends encrypted photo, B downloads identical bytes, server blob is unreadable, tamper refused, outsider gets 403", async () => {
    // Valid PNG header followed by recognizable marker bytes (must never appear in server blob or DB).
    const markerBytes = new TextEncoder().encode(MARKER);
    const plainPng = new Uint8Array(12 + markerBytes.byteLength);
    plainPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d], 0);
    plainPng.set(markerBytes, 12);

    const enc = await encryptMedia(plainPng, "image/png");

    // Capture upload request to verify key/iv/sha256 never appear in URL, headers, or body text.
    const capturedUploads: Array<{ path: string; bodyText: string }> = [];
    const spyingFetch: Client["authFetch"] = async (path, init) => {
      let bodyText = "";
      if (init?.body instanceof FormData) {
        for (const [k, v] of init.body.entries()) {
          bodyText += `${k}:${typeof v === "string" ? v : v.name}`;
        }
      }
      capturedUploads.push({ path, bodyText });
      return alice.authFetch(path, init);
    };

    const { mediaId } = await uploadMedia({
      ciphertext: enc.ciphertext,
      conversationId,
      authFetch: spyingFetch,
    });
    expect(capturedUploads[0].path).toBe("/media");
    expect(capturedUploads[0].bodyText).not.toContain(enc.key);
    expect(capturedUploads[0].bodyText).not.toContain(enc.iv);
    expect(capturedUploads[0].bodyText).not.toContain(enc.sha256);

    const payload = buildMediaPayload(enc, mediaId);
    const acksBefore = alice.acks.length;
    await alice.messenger.sendPayload(conversationId, bob.userId, payload);
    await waitFor("alice receives ACK for photo", () => alice.acks.length === acksBefore + 1);

    let bobPayload: MediaPayload | null = null;
    await waitFor("bob receives IMAGE payload", async () => {
      const records = await bob.messages.listMessages(conversationId, { limit: 10 });
      for (const rec of records) {
        const vers = await bob.messages.getVersions(rec.id);
        const latest = vers[vers.length - 1];
        if (!latest?.plaintext) continue;
        const decoded = decodeMessagePayload(latest.plaintext);
        if (decoded.type === "IMAGE" && decoded.media_id === mediaId) {
          bobPayload = decoded;
          return true;
        }
      }
      return false;
    });
    expect(bobPayload).not.toBeNull();

    // Verify URL/headers contain no key, iv, or sha256 during download.
    const dlRequests: Array<{ path: string; headers: string }> = [];
    const bobSpyFetch: Client["authFetch"] = async (path, init) => {
      dlRequests.push({
        path,
        headers: JSON.stringify(init?.headers ?? {}),
      });
      return bob.authFetch(path, init);
    };
    const downloaded = await downloadMedia({
      payload: bobPayload!,
      authFetch: bobSpyFetch,
    });
    expect(Array.from(downloaded)).toEqual(Array.from(plainPng));
    expect(dlRequests[0].path).toBe(`/media/${mediaId}`);
    expect(dlRequests[0].headers).not.toContain(enc.key);
    expect(dlRequests[0].headers).not.toContain(enc.iv);
    expect(dlRequests[0].headers).not.toContain(enc.sha256);

    // Raw blob from server is NOT a readable PNG and contains NO plaintext marker.
    const rawRes = await bob.authFetch(`/media/${mediaId}`);
    expect(rawRes.status).toBe(200);
    const rawBytes = new Uint8Array(await rawRes.arrayBuffer());
    expect(rawBytes[0] === 0x89 && rawBytes[1] === 0x50 && rawBytes[2] === 0x4e && rawBytes[3] === 0x47).toBe(false);
    expect(new TextDecoder("latin1").decode(rawBytes)).not.toContain(MARKER);

    // Tampered blob is rejected before decryption.
    await expect(
      downloadMedia({
        payload: bobPayload!,
        authFetch: async () => {
          const bad = new Uint8Array(rawBytes);
          bad[bad.byteLength - 1] ^= 0xff;
          return new Response(bad, {
            status: 200,
            headers: { "Content-Length": String(bad.byteLength) },
          });
        },
      }),
    ).rejects.toBeInstanceOf(MediaIntegrityError);

    // Outsider gets 403 Forbidden.
    await expect(
      downloadMedia({
        payload: bobPayload!,
        authFetch: outsider.authFetch,
      }),
    ).rejects.toMatchObject({
      name: MediaDownloadError.name,
      code: "forbidden",
      status: 403,
    });

    // P6.8: AUDIO message reusing the exact same 3 users (zero extra logins).
    const plainWebm = new Uint8Array(12 + markerBytes.byteLength);
    plainWebm.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81], 0);
    plainWebm.set(markerBytes, 12);

    const encAudio = await encryptMedia(plainWebm, "audio/webm;codecs=opus");
    expect(encAudio.mime).toBe("audio/webm");
    const { mediaId: audioMediaId } = await uploadMedia({
      ciphertext: encAudio.ciphertext,
      conversationId,
      authFetch: alice.authFetch,
    });
    const audioPayload = buildMediaPayload(encAudio, audioMediaId, { durationMs: 3_200 });
    const acksBeforeAudio = alice.acks.length;
    await alice.messenger.sendPayload(conversationId, bob.userId, audioPayload);
    await waitFor("alice receives ACK for voice message", () => alice.acks.length === acksBeforeAudio + 1);

    let bobAudioPayload: MediaPayload | null = null;
    await waitFor("bob receives AUDIO payload", async () => {
      const records = await bob.messages.listMessages(conversationId, { limit: 10 });
      for (const rec of records) {
        const vers = await bob.messages.getVersions(rec.id);
        const latest = vers[vers.length - 1];
        if (!latest?.plaintext) continue;
        const decoded = decodeMessagePayload(latest.plaintext);
        if (decoded.type === "AUDIO" && decoded.media_id === audioMediaId) {
          bobAudioPayload = decoded;
          return true;
        }
      }
      return false;
    });
    const downloadedAudio = await downloadMedia({
      payload: bobAudioPayload!,
      authFetch: bob.authFetch,
    });
    expect(Array.from(downloadedAudio)).toEqual(Array.from(plainWebm));

    const rawAudioRes = await bob.authFetch(`/media/${audioMediaId}`);
    const rawAudioBytes = new Uint8Array(await rawAudioRes.arrayBuffer());
    expect(rawAudioBytes[0] === 0x1a && rawAudioBytes[1] === 0x45 && rawAudioBytes[2] === 0xdf && rawAudioBytes[3] === 0xa3).toBe(false);
    expect(new TextDecoder("latin1").decode(rawAudioBytes)).not.toContain(MARKER);

    await expect(
      downloadMedia({
        payload: bobAudioPayload!,
        authFetch: outsider.authFetch,
      }),
    ).rejects.toMatchObject({
      name: MediaDownloadError.name,
      code: "forbidden",
      status: 403,
    });

    // P6.7: STICKER message reusing the exact same 3 users (zero extra logins).
    const acksBeforeSticker = alice.acks.length;
    await alice.messenger.sendPayload(conversationId, bob.userId, { type: "STICKER", id: "s04" });
    await waitFor("alice receives ACK for sticker", () => alice.acks.length === acksBeforeSticker + 1);

    let bobGotSticker = false;
    await waitFor("bob receives STICKER payload", async () => {
      const records = await bob.messages.listMessages(conversationId, { limit: 10 });
      for (const rec of records) {
        const vers = await bob.messages.getVersions(rec.id);
        const latest = vers[vers.length - 1];
        if (!latest?.plaintext) continue;
        const decoded = decodeMessagePayload(latest.plaintext);
        if (decoded.type === "STICKER" && decoded.id === "s04") {
          bobGotSticker = true;
          return true;
        }
      }
      return false;
    });
    expect(bobGotSticker).toBe(true);

    // Server history response must NOT contain readable "STICKER" or {"type":"STICKER" JSON.
    const histRes = await bob.authFetch(`/conversations/${conversationId}/messages?limit=10`);
    expect(histRes.status).toBe(200);
    const histRaw = await histRes.text();
    expect(histRaw).not.toContain("STICKER");
    expect(histRaw).not.toContain('"s04"');
  });
});
