// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MediaPayload } from "../crypto/media";
import {
  clearMediaCache,
  deleteCachedMediaBlob,
  getCachedMediaBlob,
  getMediaCacheStats,
  loadMediaBlob,
  setCachedMediaBlob,
} from "./mediaCache";

function makePayload(mediaId: string, size = 4): MediaPayload {
  return {
    type: "IMAGE",
    media_id: mediaId,
    key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    iv: "AAAAAAAAAAAAAAAA",
    sha256: "a".repeat(64),
    mime: "image/png",
    size,
  };
}

describe("mediaCache and download queue", () => {
  afterEach(() => {
    clearMediaCache();
  });

  it("evicts least-recently-used blobs when exceeding byte limit", () => {
    const b1 = new Blob([new Uint8Array(6)], { type: "image/png" });
    const b2 = new Blob([new Uint8Array(6)], { type: "image/png" });
    const b3 = new Blob([new Uint8Array(6)], { type: "image/png" });

    setCachedMediaBlob("m1", b1, undefined, 12);
    setCachedMediaBlob("m2", b2, undefined, 12);
    // Touch m1 so m2 becomes LRU
    expect(getCachedMediaBlob("m1")).toBe(b1);
    setCachedMediaBlob("m3", b3, undefined, 12);

    expect(getCachedMediaBlob("m2")).toBeUndefined();
    expect(getCachedMediaBlob("m1")).toBe(b1);
    expect(getCachedMediaBlob("m3")).toBe(b3);
    expect(getMediaCacheStats().totalBytes).toBe(12);
  });

  it("deduplicates concurrent downloads for the same media_id and limits concurrency to 3", async () => {
    let inFlight = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const downloader = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inFlight -= 1;
      return new Uint8Array([1, 2, 3, 4]);
    });
    const authFetch = vi.fn();

    // Two bubbles requesting the same media_id share ONE download.
    const dupA = loadMediaBlob({
      payload: makePayload("00000000-0000-4000-8000-000000000001"),
      authFetch,
      downloader,
    });
    const dupB = loadMediaBlob({
      payload: makePayload("00000000-0000-4000-8000-000000000001"),
      authFetch,
      downloader,
    });
    expect(dupA).toBe(dupB);

    // 4 more distinct media IDs -> queue must keep peak <= 3.
    const extras = [2, 3, 4, 5].map((n) =>
      loadMediaBlob({
        payload: makePayload(`00000000-0000-4000-8000-00000000000${n}`),
        authFetch,
        downloader,
      }),
    );

    await Promise.resolve();
    expect(downloader).toHaveBeenCalledTimes(3);
    expect(peak).toBe(3);

    while (resolvers.length > 0 || (await Promise.resolve(), resolvers.length > 0)) {
      resolvers.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all([dupA, dupB, ...extras]);
    expect(downloader).toHaveBeenCalledTimes(5);
    expect(peak).toBe(3);
  });

  it("never repopulates cache when a download completes after logout or delete", async () => {
    let finishLogout!: () => void;
    const pLogout = loadMediaBlob({
      payload: makePayload("10000000-0000-4000-8000-000000000001"),
      authFetch: vi.fn(),
      downloader: () =>
        new Promise<Uint8Array>((resolve) => {
          finishLogout = () => resolve(new Uint8Array([9, 9, 9, 9]));
        }),
    });
    clearMediaCache();
    finishLogout();
    await expect(pLogout).rejects.toMatchObject({ name: "AbortError" });
    expect(getCachedMediaBlob("10000000-0000-4000-8000-000000000001")).toBeUndefined();

    let finishDelete!: () => void;
    const pDelete = loadMediaBlob({
      payload: makePayload("20000000-0000-4000-8000-000000000002"),
      authFetch: vi.fn(),
      downloader: () =>
        new Promise<Uint8Array>((resolve) => {
          finishDelete = () => resolve(new Uint8Array([8, 8, 8, 8]));
        }),
    });
    deleteCachedMediaBlob("20000000-0000-4000-8000-000000000002");
    finishDelete();
    await expect(pDelete).rejects.toMatchObject({ name: "AbortError" });
    expect(getCachedMediaBlob("20000000-0000-4000-8000-000000000002")).toBeUndefined();
  });
});
