import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import {
  MediaDecryptError,
  MediaDownloadError,
  MediaIntegrityError,
  MediaTypeError,
  type MediaPayload,
} from "../crypto/media";
import {
  claimActiveAudio,
  releaseActiveAudio,
} from "../lib/activeAudio";
import { getCachedMediaBlob, loadMediaBlob } from "../lib/mediaCache";
import { formatVoiceDuration } from "../lib/voiceRecorder";

export interface AudioBubbleProps {
  mediaPayload?: MediaPayload;
  localPreviewUrl?: string;
  durationMs?: number;
  mediaStage?: "encrypting" | "uploading" | "upload_failed" | "send_failed";
  ariaLabel: string;
  authFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  isMessageStillLive?: () => Promise<boolean> | boolean;
  isDeleted?: boolean;
}

interface LoadErrorState {
  message: string;
  canRetry: boolean;
}

function classifyVoiceLoadError(err: unknown): LoadErrorState {
  if (
    err instanceof MediaIntegrityError ||
    err instanceof MediaDecryptError ||
    err instanceof MediaTypeError
  ) {
    return { message: "Voice message failed its integrity check", canRetry: false };
  }
  if (err instanceof MediaDownloadError) {
    if (err.code === "size_mismatch" || err.code === "invalid_id") {
      return { message: "Voice message failed its integrity check", canRetry: false };
    }
    if (err.code === "not_found") {
      return { message: "Voice message no longer available", canRetry: false };
    }
    if (err.code === "forbidden") {
      return { message: "Couldn't load voice message", canRetry: false };
    }
    if (err.code === "network" || err.code === "server" || err.code === "rate_limited") {
      return { message: "Couldn't load voice message", canRetry: true };
    }
    return { message: "Couldn't load voice message", canRetry: false };
  }
  return { message: "Couldn't load voice message", canRetry: true };
}

export function AudioBubble({
  mediaPayload,
  localPreviewUrl,
  durationMs,
  mediaStage,
  ariaLabel,
  authFetch,
  isMessageStillLive,
  isDeleted = false,
}: AudioBubbleProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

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

  const totalDurationMs =
    mediaPayload?.type === "AUDIO"
      ? mediaPayload.duration_ms
      : durationMs && durationMs > 0
        ? durationMs
        : 0;
  const totalSeconds = Math.max(0.001, totalDurationMs / 1000);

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
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);

  const retryCountForMedia = retryState.mediaId === mediaId ? retryState.count : 0;
  const shouldLoadForMedia = Boolean(mediaId && shouldLoadMediaId === mediaId);
  const activeObjectUrl = mediaId && loaded?.mediaId === mediaId ? loaded.url : null;
  const activeError = sourceKey && errorState?.sourceKey === sourceKey ? errorState.error : null;
  const isLoading = Boolean(mediaId && loadingMediaId === mediaId);
  const displayUrl = localPreviewUrl || activeObjectUrl;

  // Preserve playback position & playing state across sender's localPreviewUrl -> cached blob swap.
  const desiredTimeRef = useRef(0);
  const wantPlayingRef = useRef(false);
  const prevDisplayUrlRef = useRef<string | null>(null);
  const pendingRestoreRef = useRef<{ time: number; resume: boolean } | null>(null);
  const playAttemptRef = useRef(0);

  const pauseSelf = useCallback(() => {
    playAttemptRef.current += 1;
    wantPlayingRef.current = false;
    setIsPlaying(false);
    const el = audioRef.current;
    if (el && !el.paused) {
      el.pause();
    }
  }, []);

  const startElementPlay = useCallback(
    (el: HTMLAudioElement) => {
      claimActiveAudio(pauseSelf);
      const attempt = ++playAttemptRef.current;
      void Promise.resolve(el.play()).catch(() => {
        // Ignore rejections from an older play attempt (e.g. AbortError from a src swap).
        if (playAttemptRef.current !== attempt) {
          return;
        }
        wantPlayingRef.current = false;
        setIsPlaying(false);
        releaseActiveAudio(pauseSelf);
      });
    },
    [pauseSelf],
  );

  // Stop playback immediately when deleted or unmounted.
  useEffect(() => {
    if (isDeleted) {
      pauseSelf();
      releaseActiveAudio(pauseSelf);
    }
  }, [isDeleted, pauseSelf]);

  useEffect(() => {
    const el = audioRef.current;
    return () => {
      if (el && !el.paused) {
        el.pause();
      }
      releaseActiveAudio(pauseSelf);
    };
  }, [pauseSelf]);

  // Synchronous cache read on mount / swap from localPreviewUrl so the sender stays seamless.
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

  // Capture & restore position when displayUrl changes (e.g. localPreviewUrl -> stored blob URL).
  useLayoutEffect(() => {
    if (!displayUrl) {
      return;
    }
    const prevUrl = prevDisplayUrlRef.current;
    prevDisplayUrlRef.current = displayUrl;
    if (!prevUrl || prevUrl === displayUrl) {
      return;
    }
    // Invalidate any in-flight play() promise from the previous src immediately.
    playAttemptRef.current += 1;
    const savedTime = desiredTimeRef.current;
    const shouldResume = wantPlayingRef.current;
    if (savedTime > 0 || shouldResume) {
      pendingRestoreRef.current = { time: savedTime, resume: shouldResume };
    }
    const el = audioRef.current;
    if (el && el.readyState >= 1) {
      const restore = pendingRestoreRef.current;
      if (restore) {
        pendingRestoreRef.current = null;
        if (restore.time > 0) {
          el.currentTime =
            Number.isFinite(el.duration) && el.duration > 0
              ? Math.min(restore.time, el.duration)
              : restore.time;
        }
        if (restore.resume) {
          startElementPlay(el);
        }
      }
    }
  }, [displayUrl, startElementPlay]);

  // Eagerly download when near viewport (do NOT wait for tap, so iOS play() is allowed).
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

  // Async download + decrypt when not cached; depends ONLY on stable primitives.
  useEffect(() => {
    if (isDeleted || hasLocalPreview || !mediaId || !shouldLoadForMedia || !hasAuthFetch) {
      return;
    }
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
              error: { message: "Couldn't load voice message", canRetry: true },
            });
          }
          return;
        }
        setErrorState({
          sourceKey: targetSourceKey,
          error: classifyVoiceLoadError(err),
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

  const applyPendingRestore = () => {
    const el = audioRef.current;
    const restore = pendingRestoreRef.current;
    if (!el || !restore) return;
    pendingRestoreRef.current = null;
    if (restore.time > 0) {
      el.currentTime =
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.min(restore.time, el.duration)
          : restore.time;
    }
    if (restore.resume) {
      startElementPlay(el);
    }
  };

  const handleTogglePlay = () => {
    const el = audioRef.current;
    if (!el || !displayUrl) return;
    if (isPlaying) {
      pauseSelf();
      releaseActiveAudio(pauseSelf);
      return;
    }
    // If already at end, restart cleanly from 0.
    if (desiredTimeRef.current >= totalSeconds - 0.05) {
      desiredTimeRef.current = 0;
      setCurrentSec(0);
      el.currentTime = 0;
    }
    wantPlayingRef.current = true;
    setIsPlaying(true);
    startElementPlay(el);
  };

  const handleSeek = (event: ChangeEvent<HTMLInputElement>) => {
    const nextSec = Number(event.target.value);
    if (Number.isNaN(nextSec)) return;
    desiredTimeRef.current = nextSec;
    setCurrentSec(nextSec);
    const el = audioRef.current;
    if (el) {
      el.currentTime =
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.min(nextSec, el.duration)
          : nextSec;
    }
  };

  const stageLabel =
    mediaStage === "encrypting"
      ? "Encrypting..."
      : mediaStage === "uploading"
        ? "Uploading..."
        : null;

  const displayTimeSec = Math.min(currentSec, totalSeconds);

  return (
    <div ref={containerRef} className="audio-bubble-frame" aria-label={ariaLabel}>
      {displayUrl && !activeError ? (
        <>
          <audio
            ref={audioRef}
            src={displayUrl}
            preload="metadata"
            onLoadedMetadata={applyPendingRestore}
            onCanPlay={applyPendingRestore}
            onPlay={(e) => {
              if (e.currentTarget.getAttribute("src") !== displayUrl) {
                return;
              }
              wantPlayingRef.current = true;
              setIsPlaying(true);
              claimActiveAudio(pauseSelf);
            }}
            onPause={(e) => {
              const el = e.currentTarget;
              if (!el.paused || el.ended || pendingRestoreRef.current) {
                return;
              }
              if (el.getAttribute("src") !== displayUrl) {
                return;
              }
              wantPlayingRef.current = false;
              setIsPlaying(false);
              releaseActiveAudio(pauseSelf);
            }}
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime;
              // Never overwrite saved position with 0 while restoring across a src swap.
              if (pendingRestoreRef.current && t === 0) {
                return;
              }
              desiredTimeRef.current = t;
              setCurrentSec(t);
            }}
            onEnded={() => {
              wantPlayingRef.current = false;
              setIsPlaying(false);
              desiredTimeRef.current = 0;
              setCurrentSec(0);
              releaseActiveAudio(pauseSelf);
            }}
            onError={(e) => {
              // Ignore stale onError events from a previous src.
              if (e.currentTarget.getAttribute("src") !== displayUrl) {
                return;
              }
              pauseSelf();
              releaseActiveAudio(pauseSelf);
              setErrorState({
                sourceKey,
                error: {
                  message: "This voice message can't be played in this browser",
                  canRetry: false,
                },
              });
            }}
          />
          <button
            type="button"
            className="audio-bubble-play-btn"
            aria-label={isPlaying ? "Pause voice message" : "Play voice message"}
            onClick={handleTogglePlay}
          >
            {isPlaying ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14Z" />
              </svg>
            )}
          </button>
          <div className="audio-bubble-controls">
            <input
              type="range"
              className="audio-bubble-seek"
              min={0}
              max={totalSeconds}
              step={0.1}
              value={displayTimeSec}
              aria-label="Voice message progress"
              onChange={handleSeek}
            />
            <div className="audio-bubble-times">
              <span>
                {formatVoiceDuration(displayTimeSec * 1000)} /{" "}
                {formatVoiceDuration(totalDurationMs)}
              </span>
              {stageLabel && (
                <span className="audio-bubble-stage" role="status" aria-live="polite">
                  {stageLabel}
                </span>
              )}
            </div>
          </div>
        </>
      ) : activeError ? (
        <div className="audio-bubble-fallback" role="alert">
          <span className="audio-bubble-error-text">{activeError.message}</span>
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
          className="audio-bubble-placeholder"
          aria-busy={isLoading}
          aria-label="Loading voice message"
        >
          <span>{stageLabel ?? (isLoading ? "Loading voice message..." : "Voice message")}</span>
        </div>
      )}
    </div>
  );
}
