import { downloadMedia, type MediaPayload } from "../crypto/media";

export const MAX_MEDIA_CACHE_BYTES = 40 * 1024 * 1024; // 40 MiB
export const MAX_CONCURRENT_MEDIA_DOWNLOADS = 3;

interface CacheEntry {
  blob: Blob;
  bytes: number;
}

const cache = new Map<string, CacheEntry>();
let totalCachedBytes = 0;
let sessionEpoch = 0;
const tombstonedMediaIds = new Set<string>();
const inFlightDownloads = new Map<string, Promise<Blob>>();

interface QueueTask {
  mediaId: string;
  epoch: number;
  signal?: AbortSignal;
  run: () => Promise<Blob>;
  resolve: (blob: Blob) => void;
  reject: (err: unknown) => void;
  cleanupAbort?: () => void;
}

const downloadQueue: QueueTask[] = [];
let activeDownloads = 0;

function makeAbortError(): Error {
  const err = new Error("Download aborted");
  err.name = "AbortError";
  return err;
}

export function getMediaCacheEpoch(): number {
  return sessionEpoch;
}

export function isMediaTombstoned(mediaId: string): boolean {
  return tombstonedMediaIds.has(mediaId);
}

export function getCachedMediaBlob(mediaId: string): Blob | undefined {
  const entry = cache.get(mediaId);
  if (!entry) return undefined;
  // Refresh LRU recency (Map preserves insertion order).
  cache.delete(mediaId);
  cache.set(mediaId, entry);
  return entry.blob;
}

export function setCachedMediaBlob(
  mediaId: string,
  blob: Blob,
  expectedEpoch: number = sessionEpoch,
  maxBytes: number = MAX_MEDIA_CACHE_BYTES,
): boolean {
  if (expectedEpoch !== sessionEpoch || tombstonedMediaIds.has(mediaId)) {
    return false;
  }
  if (blob.size <= 0 || blob.size > maxBytes) {
    return false;
  }
  const existing = cache.get(mediaId);
  if (existing) {
    totalCachedBytes -= existing.bytes;
    cache.delete(mediaId);
  }
  while (totalCachedBytes + blob.size > maxBytes && cache.size > 0) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) {
      totalCachedBytes -= oldest.bytes;
    }
  }
  cache.set(mediaId, { blob, bytes: blob.size });
  totalCachedBytes += blob.size;
  return true;
}

export function deleteCachedMediaBlob(mediaId: string): void {
  tombstonedMediaIds.add(mediaId);
  const existing = cache.get(mediaId);
  if (existing) {
    totalCachedBytes -= existing.bytes;
    cache.delete(mediaId);
  }
  inFlightDownloads.delete(mediaId);
  for (let i = downloadQueue.length - 1; i >= 0; i--) {
    if (downloadQueue[i].mediaId === mediaId) {
      const [task] = downloadQueue.splice(i, 1);
      task.cleanupAbort?.();
      task.reject(makeAbortError());
    }
  }
}

export function clearMediaCache(): void {
  sessionEpoch += 1;
  cache.clear();
  totalCachedBytes = 0;
  tombstonedMediaIds.clear();
  inFlightDownloads.clear();
  while (downloadQueue.length > 0) {
    const task = downloadQueue.shift();
    if (task) {
      task.cleanupAbort?.();
      task.reject(makeAbortError());
    }
  }
}

export function getMediaCacheStats(): { entries: number; totalBytes: number; activeDownloads: number } {
  return {
    entries: cache.size,
    totalBytes: totalCachedBytes,
    activeDownloads,
  };
}

function pumpQueue(): void {
  while (activeDownloads < MAX_CONCURRENT_MEDIA_DOWNLOADS && downloadQueue.length > 0) {
    const task = downloadQueue.shift()!;
    task.cleanupAbort?.();
    if (
      task.signal?.aborted ||
      task.epoch !== sessionEpoch ||
      tombstonedMediaIds.has(task.mediaId)
    ) {
      task.reject(makeAbortError());
      continue;
    }
    activeDownloads += 1;
    task
      .run()
      .then(task.resolve, task.reject)
      .finally(() => {
        activeDownloads = Math.max(0, activeDownloads - 1);
        pumpQueue();
      });
  }
}

/**
 * Fetches and decrypts a media blob with:
 * - In-memory LRU byte cache lookup (never writes decrypted photos to IndexedDB/localStorage).
 * - Deduplication of concurrent downloads for the same media_id.
 * - Max 3 concurrent downloads at once.
 * - Session-epoch and delete-tombstone checks so late downloads never repopulate cache.
 */
export function loadMediaBlob(args: {
  payload: MediaPayload;
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
  isMessageStillLive?: () => Promise<boolean> | boolean;
  downloader?: typeof downloadMedia;
  maxCacheBytes?: number;
}): Promise<Blob> {
  const { payload, authFetch, isMessageStillLive, downloader = downloadMedia, maxCacheBytes } = args;
  const mediaId = payload.media_id;

  if (tombstonedMediaIds.has(mediaId)) {
    return Promise.reject(makeAbortError());
  }

  const cached = getCachedMediaBlob(mediaId);
  if (cached) {
    return Promise.resolve(cached);
  }

  const existing = inFlightDownloads.get(mediaId);
  if (existing) {
    return existing;
  }

  const epoch = sessionEpoch;
  const promise = new Promise<Blob>((resolve, reject) => {
    const task: QueueTask = {
      mediaId,
      epoch,
      run: async () => {
        const plainBytes = await downloader({ payload, authFetch });
        if (epoch !== sessionEpoch || tombstonedMediaIds.has(mediaId)) {
          throw makeAbortError();
        }
        if (isMessageStillLive) {
          const live = await isMessageStillLive();
          if (!live || epoch !== sessionEpoch || tombstonedMediaIds.has(mediaId)) {
            throw makeAbortError();
          }
        }
        const blob = new Blob([plainBytes], { type: payload.mime });
        setCachedMediaBlob(mediaId, blob, epoch, maxCacheBytes);
        return blob;
      },
      resolve,
      reject,
    };
    downloadQueue.push(task);
    pumpQueue();
  }).finally(() => {
    if (inFlightDownloads.get(mediaId) === promise) {
      inFlightDownloads.delete(mediaId);
    }
  });

  inFlightDownloads.set(mediaId, promise);
  return promise;
}
