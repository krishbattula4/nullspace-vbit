// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { MAX_AUDIO_DURATION_MS } from "../crypto/media";
import {
  createVoiceRecorder,
  formatVoiceDuration,
  MAX_RECORDING_MS,
  ONSTOP_TIMEOUT_MS,
  pickSupportedVoiceMimeType,
  VOICE_BITRATE,
  type MediaRecorderCtorLike,
  type MediaRecorderLike,
  type RecordedVoice,
  type VoiceRecorderError,
} from "./voiceRecorder";

const FAKE_WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);

function makeFakeStream() {
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    stop: vi.fn(),
    readyState: "live",
    addEventListener: vi.fn((ev: string, fn: () => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    }),
    removeEventListener: vi.fn((ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn);
    }),
    emitEnded() {
      this.readyState = "ended";
      for (const fn of listeners.get("ended") ?? []) fn();
    },
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function makeFakeRecorderCtor(opts: {
  supported?: string[];
  reportedMime?: string;
  autoEmitChunk?: Blob;
  skipOnStop?: boolean;
}) {
  let lastInstance: (MediaRecorderLike & { options?: MediaRecorderOptions }) | null = null;
  const setLast = (inst: MediaRecorderLike & { options?: MediaRecorderOptions }) => {
    lastInstance = inst;
  };
  class FakeRecorder implements MediaRecorderLike {
    state = "inactive";
    mimeType = opts.reportedMime ?? "audio/webm;codecs=opus";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    options?: MediaRecorderOptions;
    constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
      this.options = options;
      setLast(this);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      if (opts.autoEmitChunk) {
        this.ondataavailable?.({ data: opts.autoEmitChunk });
      }
      if (!opts.skipOnStop) {
        queueMicrotask(() => this.onstop?.());
      }
    }
    triggerStop() {
      this.onstop?.();
    }
    static isTypeSupported(mime: string) {
      return (opts.supported ?? ["audio/webm;codecs=opus"]).includes(mime);
    }
  }
  return {
    Ctor: FakeRecorder as unknown as MediaRecorderCtorLike,
    getLast: () => lastInstance,
  };
}

describe("voiceRecorder", () => {
  it("picks preferred MIME order, trusts recorder.mimeType, formats duration, and uses mono 32 kbps", async () => {
    expect(pickSupportedVoiceMimeType((t) => t === "audio/webm;codecs=opus" || t === "audio/ogg;codecs=opus")).toBe(
      "audio/webm;codecs=opus",
    );
    expect(pickSupportedVoiceMimeType((t) => t === "audio/mp4;codecs=mp4a.40.2")).toBe(
      "audio/mp4;codecs=mp4a.40.2",
    );
    expect(formatVoiceDuration(7_400)).toBe("0:07");
    expect(formatVoiceDuration(60_000)).toBe("1:00");

    const { stream, track } = makeFakeStream();
    const { Ctor, getLast } = makeFakeRecorderCtor({
      supported: ["audio/webm;codecs=opus"],
      reportedMime: "audio/ogg;codecs=opus",
      autoEmitChunk: new Blob([FAKE_WEBM], { type: "audio/ogg" }),
    });

    let nowMs = 1_000;
    let captured: RecordedVoice | null = null;
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      expect(constraints).toEqual({ audio: { channelCount: 1 } });
      return stream;
    });

    const rec = createVoiceRecorder(
      { onComplete: (r) => { captured = r; } },
      { getUserMedia, MediaRecorderCtor: Ctor, isSecureContext: true, now: () => nowMs },
    );

    await rec.start();
    expect(getLast()?.options?.audioBitsPerSecond).toBe(VOICE_BITRATE);
    nowMs = 4_200;
    expect(rec.getElapsedMs()).toBe(3_200);
    rec.stop();
    // Correction #4: track.stop() called IMMEDIATELY after recorder.stop() (before onstop microtask!).
    expect(track.stop).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(captured).not.toBeNull());
    expect(captured!.mime).toBe("audio/ogg"); // trusted recorder.mimeType, stripped ;codecs=
    expect(captured!.durationMs).toBe(3_200);
  });

  it("discards recordings shorter than 0.5 s and clamps late auto-stop (75 s) to 61000 ms", async () => {
    const { stream: s1, track: t1 } = makeFakeStream();
    const r1 = makeFakeRecorderCtor({ autoEmitChunk: new Blob([FAKE_WEBM], { type: "audio/webm" }) });
    let nowMs = 0;
    let lastErr: VoiceRecorderError | null = null;
    const rec1 = createVoiceRecorder(
      { onError: (e) => { lastErr = e; } },
      { getUserMedia: async () => s1, MediaRecorderCtor: r1.Ctor, isSecureContext: true, now: () => nowMs },
    );
    await rec1.start();
    nowMs = 300;
    rec1.stop();
    await vi.waitFor(() => expect(lastErr?.message).toBe("Too short. Try again."));
    expect(t1.stop).toHaveBeenCalledTimes(1);

    // Late auto-stop firing at 75 s MUST clamp durationMs to 61000.
    const { stream: s2 } = makeFakeStream();
    const r2 = makeFakeRecorderCtor({ autoEmitChunk: new Blob([FAKE_WEBM], { type: "audio/webm" }) });
    const timers: Array<{ cb: () => void; ms: number }> = [];
    let completed: RecordedVoice | null = null;
    nowMs = 0;
    const rec2 = createVoiceRecorder(
      { onComplete: (v) => { completed = v; } },
      {
        getUserMedia: async () => s2,
        MediaRecorderCtor: r2.Ctor,
        isSecureContext: true,
        now: () => nowMs,
        setTimeout: (cb, ms) => {
          timers.push({ cb, ms });
          return timers.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      },
    );
    await rec2.start();
    const maxTimer = timers.find((t) => t.ms === MAX_RECORDING_MS);
    expect(maxTimer).toBeDefined();
    nowMs = 75_000; // simulate busy/sleeping device firing late at 75 s
    maxTimer!.cb();
    await vi.waitFor(() => expect(completed).not.toBeNull());
    expect(completed!.autoStopped).toBe(true);
    expect(completed!.durationMs).toBe(MAX_AUDIO_DURATION_MS);
  });

  it("reports clear errors for denied, no mic, mic in use, unsupported, and insecure page", async () => {
    const errors: Array<{ code: string; msg: string }> = [];
    const { Ctor } = makeFakeRecorderCtor({});

    const runCase = async (deps: Parameters<typeof createVoiceRecorder>[1]) => {
      const rec = createVoiceRecorder(
        { onError: (e) => errors.push({ code: e.code, msg: e.message }) },
        deps,
      );
      await rec.start();
    };

    await runCase({ isSecureContext: false, MediaRecorderCtor: Ctor });
    await runCase({ isSecureContext: true, getUserMedia: undefined, MediaRecorderCtor: undefined });
    await runCase({
      isSecureContext: true,
      MediaRecorderCtor: Ctor,
      getUserMedia: async () => {
        const e = new Error("denied");
        e.name = "NotAllowedError";
        throw e;
      },
    });
    await runCase({
      isSecureContext: true,
      MediaRecorderCtor: Ctor,
      getUserMedia: async () => {
        const e = new Error("none");
        e.name = "NotFoundError";
        throw e;
      },
    });
    await runCase({
      isSecureContext: true,
      MediaRecorderCtor: Ctor,
      getUserMedia: async () => {
        const e = new Error("busy");
        e.name = "NotReadableError";
        throw e;
      },
    });

    expect(errors.map((e) => e.code)).toEqual([
      "insecure_context",
      "unsupported",
      "permission_denied",
      "no_microphone",
      "mic_in_use",
    ]);
  });

  it("stops tracks on late permission after cancel, hidden prompt cancel, unplugged mic, and 2 s onstop timeout", async () => {
    // 1. Late permission granted after cancel -> tracks stopped immediately, never records.
    const { stream: sLate, track: tLate } = makeFakeStream();
    let resolveGUM!: (s: MediaStream) => void;
    const rLate = makeFakeRecorderCtor({});
    const recLate = createVoiceRecorder(
      {},
      {
        isSecureContext: true,
        MediaRecorderCtor: rLate.Ctor,
        getUserMedia: () => new Promise<MediaStream>((res) => { resolveGUM = res; }),
      },
    );
    const startP = recLate.start();
    recLate.cancel();
    resolveGUM(sLate);
    await startP;
    expect(tLate.stop).toHaveBeenCalledTimes(1);
    expect(recLate.getState()).toBe("idle");

    // 2. Page hidden while permission prompt is open -> cancels request and stops tracks.
    const { stream: sHide, track: tHide } = makeFakeStream();
    let resolveHideGUM!: (s: MediaStream) => void;
    const docListeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      visibilityState: "visible",
      addEventListener: (ev: string, fn: () => void) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        docListeners.get(ev)?.delete(fn);
      },
    };
    const recHide = createVoiceRecorder(
      {},
      {
        isSecureContext: true,
        MediaRecorderCtor: rLate.Ctor,
        doc: fakeDoc as unknown as Document,
        getUserMedia: () => new Promise<MediaStream>((res) => { resolveHideGUM = res; }),
      },
    );
    const pHide = recHide.start();
    fakeDoc.visibilityState = "hidden";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    resolveHideGUM(sHide);
    await pHide;
    expect(tHide.stop).toHaveBeenCalledTimes(1);
    expect(recHide.getState()).toBe("idle");

    // 3. Unplugged mic while recording stops & keeps audio.
    const { stream: sUnplug, track: tUnplug } = makeFakeStream();
    const rUnplug = makeFakeRecorderCtor({ autoEmitChunk: new Blob([FAKE_WEBM], { type: "audio/webm" }) });
    let nowMs = 0;
    let unpluggedResult: RecordedVoice | null = null;
    const recUnplug = createVoiceRecorder(
      { onComplete: (v) => { unpluggedResult = v; } },
      { isSecureContext: true, MediaRecorderCtor: rUnplug.Ctor, getUserMedia: async () => sUnplug, now: () => nowMs },
    );
    await recUnplug.start();
    nowMs = 2_000;
    tUnplug.emitEnded();
    await vi.waitFor(() => expect(unpluggedResult).not.toBeNull());
    expect(unpluggedResult!.durationMs).toBe(2_000);

    // 4. onstop never fires within 2 s -> emits error and leaves recording state.
    const { stream: sHung } = makeFakeStream();
    const rHung = makeFakeRecorderCtor({ skipOnStop: true });
    const timeoutHolder: { cb: (() => void) | null } = { cb: null };
    const errHolder: { err: VoiceRecorderError | null } = { err: null };
    const recHung = createVoiceRecorder(
      { onError: (e) => { errHolder.err = e; } },
      {
        isSecureContext: true,
        MediaRecorderCtor: rHung.Ctor,
        getUserMedia: async () => sHung,
        setTimeout: (cb, ms) => {
          if (ms === ONSTOP_TIMEOUT_MS) timeoutHolder.cb = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      },
    );
    await recHung.start();
    recHung.stop();
    expect(timeoutHolder.cb).not.toBeNull();
    timeoutHolder.cb?.();
    expect(errHolder.err?.code).toBe("failed");
    expect(recHung.getState()).toBe("idle");
  });

  it("P6.8 review: keeps recording when recorder is already inactive on track ended, and errors after 2 s if onstop never arrives", async () => {
    // Case A: browser already moved recorder.state to "inactive" before track "ended" fires.
    const { stream: s1, track: t1 } = makeFakeStream();
    const r1 = makeFakeRecorderCtor({ skipOnStop: true });
    let nowMs = 100;
    let saved: RecordedVoice | null = null;
    const stopSpy = vi.fn();
    const timers: Array<{ cb: () => void; ms: number }> = [];

    const rec1 = createVoiceRecorder(
      { onComplete: (v) => { saved = v; } },
      {
        isSecureContext: true,
        MediaRecorderCtor: r1.Ctor,
        getUserMedia: async () => s1,
        now: () => nowMs,
        setTimeout: (cb, ms) => {
          timers.push({ cb, ms });
          return timers.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      },
    );

    await rec1.start();
    const inst1 = r1.getLast()!;
    inst1.stop = stopSpy;
    // Simulate browser auto-stopping the recorder on unplug: state is already "inactive", chunk emitted, onstop pending.
    Object.defineProperty(inst1, "state", { configurable: true, get: () => "inactive" });
    inst1.ondataavailable?.({ data: new Blob([FAKE_WEBM], { type: "audio/webm" }) });

    nowMs = 2_600;
    t1.emitEnded();

    // Must NOT call recorder.stop() again, must stop tracks, and must stay in "stopping".
    expect(stopSpy).not.toHaveBeenCalled();
    expect(t1.stop).toHaveBeenCalledTimes(1);
    expect(rec1.getState()).toBe("stopping");

    // When the pending onstop fires, the recording is kept!
    inst1.onstop?.();
    await vi.waitFor(() => expect(saved).not.toBeNull());
    expect(saved!.durationMs).toBe(2_500);
    expect(rec1.getState()).toBe("idle");

    // Case B: already inactive AND onstop never comes -> emits error after 2 s timeout.
    const { stream: s2, track: t2 } = makeFakeStream();
    const r2 = makeFakeRecorderCtor({ skipOnStop: true });
    const timeoutHolder: { cb: (() => void) | null } = { cb: null };
    const errHolder: { err: VoiceRecorderError | null } = { err: null };
    const rec2 = createVoiceRecorder(
      { onError: (e) => { errHolder.err = e; } },
      {
        isSecureContext: true,
        MediaRecorderCtor: r2.Ctor,
        getUserMedia: async () => s2,
        now: () => nowMs,
        setTimeout: (cb, ms) => {
          if (ms === ONSTOP_TIMEOUT_MS) timeoutHolder.cb = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      },
    );

    await rec2.start();
    const inst2 = r2.getLast()!;
    Object.defineProperty(inst2, "state", { configurable: true, get: () => "inactive" });
    t2.emitEnded();

    expect(t2.stop).toHaveBeenCalledTimes(1);
    expect(rec2.getState()).toBe("stopping");
    expect(timeoutHolder.cb).not.toBeNull();
    timeoutHolder.cb?.();
    expect(errHolder.err?.code).toBe("failed");
    expect(rec2.getState()).toBe("idle");
  });
});
