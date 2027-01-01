import {
  isAllowedAudioMime,
  MAX_AUDIO_DURATION_MS,
  MAX_MEDIA_BYTES,
  normalizeMediaMime,
  type AllowedAudioType,
} from "../crypto/media";

export const MAX_RECORDING_MS = 60_000;
export const MIN_RECORDING_MS = 500;
export const ONSTOP_TIMEOUT_MS = 2_000;
export const VOICE_BITRATE = 32_000;

export const PREFERRED_VOICE_MIME_TYPES = [
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
] as const;

export type VoiceRecorderErrorCode =
  | "permission_denied"
  | "no_microphone"
  | "mic_in_use"
  | "unsupported"
  | "insecure_context"
  | "too_short"
  | "empty"
  | "failed";

export class VoiceRecorderError extends Error {
  readonly code: VoiceRecorderErrorCode;

  constructor(message: string, code: VoiceRecorderErrorCode) {
    super(message);
    this.name = "VoiceRecorderError";
    this.code = code;
    Object.setPrototypeOf(this, VoiceRecorderError.prototype);
  }
}

export interface RecordedVoice {
  bytes: Uint8Array;
  blob: Blob;
  mime: AllowedAudioType;
  durationMs: number;
  autoStopped?: boolean;
}

export type VoiceRecorderState = "idle" | "requesting" | "recording" | "stopping";

export interface VoiceRecorderEvents {
  onStateChange?: (state: VoiceRecorderState) => void;
  onComplete?: (recorded: RecordedVoice) => void;
  onError?: (error: VoiceRecorderError) => void;
}

export interface MediaRecorderLike {
  readonly state: string;
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface MediaRecorderCtorLike {
  new (stream: MediaStream, options?: MediaRecorderOptions): MediaRecorderLike;
  isTypeSupported?: (mimeType: string) => boolean;
}

export interface VoiceRecorderDeps {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  MediaRecorderCtor?: MediaRecorderCtorLike;
  isSecureContext?: boolean;
  now?: () => number;
  setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
  doc?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
}

export interface VoiceRecorder {
  start(): Promise<void>;
  stop(): void;
  cancel(): void;
  dispose(): void;
  getState(): VoiceRecorderState;
  getElapsedMs(): number;
}

export function formatVoiceDuration(ms: number): string {
  const safeSeconds = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function isVoiceRecordingSupported(deps?: Pick<VoiceRecorderDeps, "isSecureContext" | "getUserMedia" | "MediaRecorderCtor">): boolean {
  const secure =
    deps?.isSecureContext ??
    (typeof window !== "undefined" ? window.isSecureContext !== false : true);
  if (!secure) {
    return false;
  }
  const hasGetUserMedia =
    Boolean(deps?.getUserMedia) ||
    (typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function");
  const hasMediaRecorder =
    Boolean(deps?.MediaRecorderCtor) || typeof MediaRecorder !== "undefined";
  return hasGetUserMedia && hasMediaRecorder;
}

export function pickSupportedVoiceMimeType(
  isTypeSupported?: (mimeType: string) => boolean,
): string | null {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
      ? (t: string) => MediaRecorder.isTypeSupported(t)
      : null);
  if (!checker) {
    return null;
  }
  for (const candidate of PREFERRED_VOICE_MIME_TYPES) {
    try {
      if (checker(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore browser quirks throwing on unknown codec strings.
    }
  }
  return null;
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore stop errors on already-ended tracks.
    }
  }
}

function classifyMicError(err: unknown): VoiceRecorderError {
  if (err instanceof VoiceRecorderError) {
    return err;
  }
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return new VoiceRecorderError(
      "Microphone permission was denied. Allow microphone access in your browser settings to record.",
      "permission_denied",
    );
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return new VoiceRecorderError(
      "No microphone was found on this device.",
      "no_microphone",
    );
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return new VoiceRecorderError(
      "Your microphone is busy or already in use by another app.",
      "mic_in_use",
    );
  }
  return new VoiceRecorderError(
    "Couldn't start recording. Please try again.",
    "failed",
  );
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () =>
      reject(new VoiceRecorderError("Couldn't read the recorded audio.", "failed"));
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

export function createVoiceRecorder(
  events: VoiceRecorderEvents = {},
  deps: VoiceRecorderDeps = {},
): VoiceRecorder {
  const getNow = deps.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const setTimer = deps.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const clearTimer = deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id));
  const win = deps.win ?? (typeof window !== "undefined" ? window : undefined);
  const doc = deps.doc ?? (typeof document !== "undefined" ? document : undefined);

  let state: VoiceRecorderState = "idle";
  let sessionToken = 0;
  let disposed = false;
  let activeStream: MediaStream | null = null;
  let activeRecorder: MediaRecorderLike | null = null;
  let chunks: Blob[] = [];
  let requestedBaseMime: AllowedAudioType = "audio/webm";
  let startedAtMs: number | null = null;
  let maxTimerId: ReturnType<typeof setTimeout> | null = null;
  let onStopTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let trackEndedCleanups: Array<() => void> = [];
  let listenersAttached = false;
  let stopIntent: "keep" | "cancel" = "keep";
  let autoStopped = false;

  const setState = (next: VoiceRecorderState) => {
    state = next;
    events.onStateChange?.(next);
  };

  const clearMaxTimer = () => {
    if (maxTimerId !== null) {
      clearTimer(maxTimerId);
      maxTimerId = null;
    }
  };

  const clearOnStopTimeout = () => {
    if (onStopTimeoutId !== null) {
      clearTimer(onStopTimeoutId);
      onStopTimeoutId = null;
    }
  };

  const detachTrackListeners = () => {
    for (const cleanup of trackEndedCleanups) {
      cleanup();
    }
    trackEndedCleanups = [];
  };

  const detachGlobalListeners = () => {
    if (!listenersAttached) return;
    win?.removeEventListener("pagehide", handlePageHide);
    doc?.removeEventListener("visibilitychange", handleVisibilityChange);
    listenersAttached = false;
  };

  const releaseStreamAndListeners = () => {
    clearMaxTimer();
    detachTrackListeners();
    detachGlobalListeners();
    if (activeStream) {
      stopStreamTracks(activeStream);
      activeStream = null;
    }
  };

  const resetToIdle = (keepListeners = false) => {
    clearMaxTimer();
    clearOnStopTimeout();
    detachTrackListeners();
    if (!keepListeners) {
      detachGlobalListeners();
    }
    if (activeRecorder) {
      activeRecorder.ondataavailable = null;
      activeRecorder.onstop = null;
      activeRecorder.onerror = null;
      activeRecorder = null;
    }
    if (activeStream) {
      stopStreamTracks(activeStream);
      activeStream = null;
    }
    chunks = [];
    startedAtMs = null;
    autoStopped = false;
    stopIntent = "keep";
    setState("idle");
  };

  function handlePageHide(): void {
    if (state === "requesting" || state === "recording") {
      cancel();
    }
  }

  function handleVisibilityChange(): void {
    if (!doc || doc.visibilityState !== "hidden") {
      return;
    }
    if (state === "requesting") {
      // Correction #4: cancel the permission request if page hides while prompt is open.
      cancel();
      return;
    }
    if (state === "recording") {
      // Keep what was recorded so far when the page hides mid-recording.
      stopInternal(false);
    }
  }

  const attachGlobalListeners = () => {
    if (listenersAttached) return;
    // Correction #4: pagehide only, never beforeunload.
    win?.addEventListener("pagehide", handlePageHide);
    doc?.addEventListener("visibilitychange", handleVisibilityChange);
    listenersAttached = true;
  };

  const fail = (err: VoiceRecorderError) => {
    sessionToken += 1;
    resetToIdle();
    events.onError?.(err);
  };

  const stopInternal = (reachedLimit: boolean) => {
    if (state !== "recording") {
      return;
    }
    const token = sessionToken;
    const recorder = activeRecorder;
    const elapsedMs = startedAtMs !== null ? Math.max(0, getNow() - startedAtMs) : 0;
    autoStopped = reachedLimit;
    stopIntent = "keep";
    setState("stopping");
    clearMaxTimer();
    detachTrackListeners();
    detachGlobalListeners();

    if (!recorder) {
      stopStreamTracks(activeStream);
      activeStream = null;
      resetToIdle();
      return;
    }

    // Correction #4: if onstop never fires within 2 s, show an error and leave recording state.
    clearOnStopTimeout();
    onStopTimeoutId = setTimer(() => {
      if (token !== sessionToken || disposed) {
        return;
      }
      fail(new VoiceRecorderError("Recording stopped unexpectedly. Please try again.", "failed"));
    }, ONSTOP_TIMEOUT_MS);

    // If the browser already transitioned the recorder to "inactive" (e.g. mic unplugged),
    // do not call recorder.stop() again — stop tracks and wait for the pending onstop to keep audio.
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        stopStreamTracks(activeStream);
        activeStream = null;
        fail(new VoiceRecorderError("Couldn't stop recording cleanly. Please try again.", "failed"));
        return;
      }
    }

    // Correction #4: stop every microphone track IMMEDIATELY after recorder.stop(), without waiting for onstop.
    stopStreamTracks(activeStream);
    activeStream = null;

    // Record elapsed time at stop moment on the recorder's single clock.
    startedAtMs = getNow() - elapsedMs;
  };

  const finishRecording = async (token: number, recorder: MediaRecorderLike) => {
    clearOnStopTimeout();
    if (token !== sessionToken || disposed) {
      return;
    }
    if (stopIntent === "cancel") {
      resetToIdle();
      return;
    }

    const rawElapsed = startedAtMs !== null ? Math.max(0, getNow() - startedAtMs) : 0;
    const recordedChunks = chunks;
    const wasAutoStopped = autoStopped;

    // Trust recorder.mimeType after recording; strip ;codecs=... parameters.
    const normalizedFromRecorder = recorder.mimeType
      ? normalizeMediaMime(recorder.mimeType)
      : "";
    const finalMime: AllowedAudioType = isAllowedAudioMime(normalizedFromRecorder)
      ? normalizedFromRecorder
      : requestedBaseMime;

    resetToIdle();

    if (rawElapsed < MIN_RECORDING_MS) {
      events.onError?.(new VoiceRecorderError("Too short. Try again.", "too_short"));
      return;
    }

    const blob = new Blob(recordedChunks, { type: finalMime });
    if (blob.size === 0) {
      events.onError?.(new VoiceRecorderError("No audio was recorded. Please try again.", "empty"));
      return;
    }
    if (blob.size > MAX_MEDIA_BYTES) {
      events.onError?.(
        new VoiceRecorderError("This voice message is too large to send (max 5 MB).", "failed"),
      );
      return;
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBlobBytes(blob);
    } catch (err) {
      events.onError?.(classifyMicError(err));
      return;
    }
    if (token !== sessionToken || disposed) {
      return;
    }

    // Correction #2: clamp durationMs to 1..61000 so late auto-stop (e.g. 75 s) can always be sent.
    const clampedDurationMs = Math.min(
      MAX_AUDIO_DURATION_MS,
      Math.max(1, Math.round(rawElapsed)),
    );

    events.onComplete?.({
      bytes,
      blob: blob.type === finalMime ? blob : new Blob([bytes], { type: finalMime }),
      mime: finalMime,
      durationMs: clampedDurationMs,
      autoStopped: wasAutoStopped,
    });
  };

  async function start(): Promise<void> {
    if (disposed || state !== "idle") {
      return;
    }

    const secure =
      deps.isSecureContext ??
      (typeof window !== "undefined" ? window.isSecureContext !== false : true);
    if (!secure) {
      events.onError?.(
        new VoiceRecorderError(
          "Voice messages require a secure (HTTPS) page.",
          "insecure_context",
        ),
      );
      return;
    }

    const getUserMedia =
      deps.getUserMedia ??
      (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia
        ? (constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)
        : undefined);
    const RecorderCtor =
      deps.MediaRecorderCtor ??
      (typeof MediaRecorder !== "undefined" ? (MediaRecorder as unknown as MediaRecorderCtorLike) : undefined);

    if (!getUserMedia || !RecorderCtor) {
      events.onError?.(
        new VoiceRecorderError(
          "Voice messages aren't supported in this browser.",
          "unsupported",
        ),
      );
      return;
    }

    const token = ++sessionToken;
    stopIntent = "keep";
    autoStopped = false;
    chunks = [];
    attachGlobalListeners();
    setState("requesting");

    let stream: MediaStream;
    try {
      stream = await getUserMedia({ audio: { channelCount: 1 } });
    } catch (err) {
      if (token !== sessionToken || disposed) {
        return;
      }
      fail(classifyMicError(err));
      return;
    }

    // If cancelled, disposed, or hidden while permission prompt was open: stop tracks immediately and do not record.
    if (token !== sessionToken || disposed || doc?.visibilityState === "hidden") {
      stopStreamTracks(stream);
      if (token === sessionToken && !disposed) {
        resetToIdle();
      }
      return;
    }

    activeStream = stream;

    const chosenMime = pickSupportedVoiceMimeType(
      typeof RecorderCtor.isTypeSupported === "function"
        ? (t) => RecorderCtor.isTypeSupported!(t)
        : undefined,
    );
    const baseMimeCandidate = chosenMime ? normalizeMediaMime(chosenMime) : "audio/webm";
    requestedBaseMime = isAllowedAudioMime(baseMimeCandidate) ? baseMimeCandidate : "audio/webm";

    const recorderOptions: MediaRecorderOptions = {
      audioBitsPerSecond: VOICE_BITRATE,
      ...(chosenMime ? { mimeType: chosenMime } : {}),
    };

    let recorder: MediaRecorderLike;
    try {
      recorder = new RecorderCtor(stream, recorderOptions);
    } catch (err) {
      fail(classifyMicError(err));
      return;
    }

    activeRecorder = recorder;
    recorder.ondataavailable = (ev) => {
      if (token !== sessionToken || disposed) return;
      if (ev?.data && ev.data.size > 0) {
        chunks.push(ev.data);
      }
    };
    recorder.onstop = () => {
      void finishRecording(token, recorder);
    };
    recorder.onerror = () => {
      if (token !== sessionToken || disposed) return;
      fail(new VoiceRecorderError("Recording failed. Please try again.", "failed"));
    };

    // Unplugged microphone: stop and keep what was recorded so far.
    for (const track of stream.getAudioTracks?.() ?? stream.getTracks()) {
      const onEnded = () => {
        if (token === sessionToken && !disposed && state === "recording") {
          stopInternal(false);
        }
      };
      track.addEventListener?.("ended", onEnded);
      trackEndedCleanups.push(() => {
        track.removeEventListener?.("ended", onEnded);
      });
    }

    try {
      startedAtMs = getNow();
      recorder.start();
    } catch (err) {
      fail(classifyMicError(err));
      return;
    }

    setState("recording");
    maxTimerId = setTimer(() => {
      if (token === sessionToken && !disposed && state === "recording") {
        stopInternal(true);
      }
    }, MAX_RECORDING_MS);
  }

  function stop(): void {
    stopInternal(false);
  }

  function cancel(): void {
    sessionToken += 1;
    stopIntent = "cancel";
    const recorder = activeRecorder;
    releaseStreamAndListeners();
    clearOnStopTimeout();
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== "inactive") {
          recorder.stop();
        }
      } catch {
        // Ignore stop errors during cancel.
      }
      activeRecorder = null;
    }
    chunks = [];
    startedAtMs = null;
    autoStopped = false;
    if (!disposed) {
      setState("idle");
    }
  }

  function dispose(): void {
    disposed = true;
    cancel();
  }

  return {
    start,
    stop,
    cancel,
    dispose,
    getState: () => state,
    getElapsedMs: () =>
      startedAtMs !== null && state === "recording"
        ? Math.max(0, getNow() - startedAtMs)
        : 0,
  };
}
