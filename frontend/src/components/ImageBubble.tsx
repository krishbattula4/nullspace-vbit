import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  MediaDecryptError,
  MediaDownloadError,
  MediaIntegrityError,
  type MediaPayload,
} from "../crypto/media";
import { getCachedMediaBlob, loadMediaBlob } from "../lib/mediaCache";
import { Lightbox } from "./Lightbox";

export interface ImageBubbleProps {
  mediaPayload?: MediaPayload;
  localPreviewUrl?: string;
  mediaStage?: "encrypting" | "uploading" | "upload_failed" | "send_failed";
  altText: string;
  authFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  isMessageStillLive?: () => Promise<boolean> | boolean;
  isDeleted?: boolean;
}

interface LoadErrorState {
  message: string;
  canRetry: boolean;
}

function classifyLoadError(err: unknown): LoadErrorState {
  if (err instanceof MediaIntegrityError || err instanceof MediaDecryptError) {
    return { message: "Image failed its integrity check", canRetry: false };
  }
  if (err instanceof MediaDownloadError) {
    if (err.code === "size_mismatch" || err.code === "invalid_id") {
      return { message: "Image failed its integrity check", canRetry: false };
    }
    if (err.code === "not_found") {
      return { message: "Image no longer available", canRetry: false };
    }
    if (err.code === "forbidden") {
      return { message: "Couldn't load image", canRetry: false };
    }
    // Retry only when retry can actually help: network, 5xx, and 429.
    if (err.code === "network" || err.code === "server" || err.code === "rate_limited") {
      return { message: "Couldn't load image", canRetry: true };
    }
    return { message: "Couldn't load image", canRetry: false };
  }
  return { message: "Couldn't load image", canRetry: true };
}

export function ImageBubble({
  mediaPayload,
  localPreviewUrl,
  mediaStage,
  altText,
  authFetch,
  isMessageStillLive,
  isDeleted = false,
}: ImageBubbleProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // Keep changing object/callback references in refs so effects depend only on stable media_id.
  const mediaPayloadRef = useRef<MediaPayload | undefined>(mediaPayload);
  const authFetchRef = useRef(authFetch);
  const isMessageStillLiveRef = useRef(isMessageStillLive);
  mediaPayloadRef.current = mediaPayload;
  authFetchRef.current = authFetch;
  isMessageStillLiveRef.current = isMessageStillLive;

  const mediaId = mediaPayload?.media_id;
  const hasLocalPreview = Boolean(localPreviewUrl);
  const hasAuthFetch = Boolean(authFetch);
  const sourceKey = localPreviewUrl ? `local:${localPreviewUrl}` : mediaId ? `media:${mediaId}` : "";

  const [shouldLoadMediaId, setShouldLoadMediaId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ mediaId: string; url: string } | null>(null);
  const [errorState, setErrorState] = useState<{ sourceKey: string; error: LoadErrorState } | null>(
    null,
  );
  const [loadingMediaId, setLoadingMediaId] = useState<string | null>(null);
  const [retryState, setRetryState] = useState<{ mediaId: string; count: number }>({
    mediaId: "",
    count: 0,
  });
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  const lastDisplayUrlRef = useRef<string | null>(null);
  const retryCountForMedia = retryState.mediaId === mediaId ? retryState.count : 0;
  const shouldLoadForMedia = Boolean(mediaId && shouldLoadMediaId === mediaId);
  const activeObjectUrl = mediaId && loaded?.mediaId === mediaId ? loaded.url : null;
  const activeError = sourceKey && errorState?.sourceKey === sourceKey ? errorState.error : null;
  const isLoading = Boolean(mediaId && loadingMediaId === mediaId);

  // Close lightbox immediately if the photo becomes deleted.
  useEffect(() => {
    if (isDeleted && isLightboxOpen) {
      setIsLightboxOpen(false);
    }
  }, [isDeleted, isLightboxOpen]);

  // Synchronous cache read on mount / swap from localPreviewUrl so the sender sees no frame without the photo.
  useLayoutEffect(() => {
    if (isDeleted || hasLocalPreview || !mediaId) {
      return;
    }
    const cachedBlob = getCachedMediaBlob(mediaId);
    if (!cachedBlob) {
      return;
    }
    const createdUrl = URL.createObjectURL(cachedBlob);
    setErrorState((prev) => (prev?.sourceKey === `media:${mediaId}` ? null : prev));
    setLoadingMediaId((prev) => (prev === mediaId ? null : prev));
    setShouldLoadMediaId(mediaId);
    setLoaded({ mediaId, url: createdUrl });
    return () => {
      URL.revokeObjectURL(createdUrl);
      setLoaded((prev) => (prev?.url === createdUrl ? null : prev));
    };
  }, [isDeleted, hasLocalPreview, mediaId, retryCountForMedia]);

  // Lazy-load only when near the viewport via IntersectionObserver.
  useEffect(() => {
    if (isDeleted || hasLocalPreview || !mediaId || shouldLoadForMedia || activeObjectUrl) {
      return;
    }
    if (getCachedMediaBlob(mediaId)) {
      setShouldLoadMediaId(mediaId);
      return;
    }
    const node = containerRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setShouldLoadMediaId(mediaId);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldLoadMediaId(mediaId);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [isDeleted, hasLocalPreview, mediaId, shouldLoadForMedia, activeObjectUrl]);

  // Async download + decrypt when not already satisfied by cache; depends ONLY on stable primitives.
  useEffect(() => {
    if (isDeleted || hasLocalPreview || !mediaId || !shouldLoadForMedia || !hasAuthFetch) {
      return;
    }
    // Cache hits are already handled synchronously in useLayoutEffect above.
    if (getCachedMediaBlob(mediaId)) {
      return;
    }
    const payload = mediaPayloadRef.current;
    const fetchFn = authFetchRef.current;
    if (!payload || !fetchFn) {
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    const targetSourceKey = `media:${mediaId}`;
    setLoadingMediaId(mediaId);
    setErrorState((prev) => (prev?.sourceKey === targetSourceKey ? null : prev));

    void loadMediaBlob({
      payload,
      authFetch: fetchFn,
      isMessageStillLive: () =>
        isMessageStillLiveRef.current ? isMessageStillLiveRef.current() : true,
    })
      .then((blob) => {
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setLoaded({ mediaId, url: createdUrl });
        setLoadingMediaId((prev) => (prev === mediaId ? null : prev));
      })
      .catch(async (err) => {
        if (cancelled) return;
        if (err instanceof Error && err.name === "AbortError") {
          let stillLive = true;
          try {
            if (isMessageStillLiveRef.current) {
              stillLive = Boolean(await isMessageStillLiveRef.current());
            }
          } catch {
            stillLive = true;
          }
          if (cancelled) return;
          setLoadingMediaId((prev) => (prev === mediaId ? null : prev));
          if (stillLive) {
            setErrorState({
              sourceKey: targetSourceKey,
              error: { message: "Couldn't load image", canRetry: true },
            });
          }
          return;
        }
        setErrorState({
          sourceKey: targetSourceKey,
          error: classifyLoadError(err),
        });
        setLoadingMediaId((prev) => (prev === mediaId ? null : prev));
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
        setLoaded((prev) => (prev?.url === createdUrl ? null : prev));
      }
    };
  }, [isDeleted, hasLocalPreview, mediaId, shouldLoadForMedia, hasAuthFetch, retryCountForMedia]);

  const handleCloseLightbox = useCallback(() => {
    setIsLightboxOpen(false);
  }, []);

  const displayUrl = localPreviewUrl || activeObjectUrl;
  if (displayUrl) {
    lastDisplayUrlRef.current = displayUrl;
  }
  const stageLabel =
    mediaStage === "encrypting"
      ? "Encrypting..."
      : mediaStage === "uploading"
        ? "Uploading..."
        : null;

  // Keep lightbox mounted across the sender's localPreviewUrl -> stored photo swap so focus never drops.
  const keepLightboxMounted =
    isLightboxOpen && !isDeleted && !activeError && Boolean(displayUrl || lastDisplayUrlRef.current);
  const lightboxSrc = displayUrl ?? lastDisplayUrlRef.current ?? "";

  return (
    <div ref={containerRef} className="image-bubble-frame">
      {displayUrl && !activeError ? (
        <>
          <button
            ref={triggerRef}
            type="button"
            className="image-bubble-trigger"
            aria-label={`Open photo: ${altText}`}
            onClick={() => setIsLightboxOpen(true)}
          >
            <img
              className="image-bubble-img"
              src={displayUrl}
              alt={altText}
              loading="lazy"
              decoding="async"
              onError={(e) => {
                // Ignore late onError events fired by a previous src (e.g. old localPreviewUrl).
                if (e.currentTarget.getAttribute("src") !== displayUrl) {
                  return;
                }
                setErrorState({
                  sourceKey,
                  error: {
                    message: "This image can't be displayed",
                    canRetry: false,
                  },
                });
              }}
            />
          </button>
          {stageLabel && (
            <span className="image-bubble-stage" role="status" aria-live="polite">
              {stageLabel}
            </span>
          )}
        </>
      ) : activeError ? (
        <div className="image-bubble-fallback" role="alert">
          <span className="image-bubble-error-text">{activeError.message}</span>
          {activeError.canRetry && mediaId && (
            <button
              type="button"
              className="timeline-retry-btn"
              onClick={() => {
                setErrorState((prev) => (prev?.sourceKey === sourceKey ? null : prev));
                setShouldLoadMediaId(mediaId);
                setRetryState((prev) => ({
                  mediaId,
                  count: prev.mediaId === mediaId ? prev.count + 1 : 1,
                }));
              }}
            >
              Try again
            </button>
          )}
        </div>
      ) : (
        <div
          className="image-bubble-placeholder"
          aria-busy={isLoading}
          aria-label="Loading photo"
        >
          <span>{stageLabel ?? (isLoading ? "Loading photo..." : "Photo")}</span>
        </div>
      )}

      {keepLightboxMounted && (
        <Lightbox
          src={lightboxSrc}
          alt={altText}
          onClose={handleCloseLightbox}
          returnFocusRef={triggerRef}
        />
      )}
    </div>
  );
}
