// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMediaPayload, encryptMedia, type AudioPayload } from "../crypto/media";
import { clearMediaCache, setCachedMediaBlob } from "../lib/mediaCache";
import { claimActiveAudio, stopActiveAudioPlayback } from "../lib/activeAudio";
import { AudioBubble } from "./AudioBubble";

const TINY_WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6]);

describe("AudioBubble", () => {
  let createUrlSpy: ReturnType<typeof vi.spyOn>;
  let revokeUrlSpy: ReturnType<typeof vi.spyOn>;
  let urlCounter = 0;

  beforeEach(() => {
    clearMediaCache();
    stopActiveAudioPlayback();
    urlCounter = 0;
    createUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:audio-${++urlCounter}`);
    revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
        }
        observe() {
          this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        disconnect() {}
      },
    );
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    stopActiveAudioPlayback();
    clearMediaCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function makeAudioPayload(id: string, durationMs = 5_000): Promise<{ payload: AudioPayload; ciphertext: Uint8Array }> {
    const enc = await encryptMedia(TINY_WEBM, "audio/webm");
    return { payload: buildMediaPayload(enc, id, { durationMs }), ciphertext: enc.ciphertext };
  }

  it("uses duration_ms when audio reports Infinity, stays stable across re-renders, and revokes URL on unmount (StrictMode)", async () => {
    const { payload, ciphertext } = await makeAudioPayload("00000000-0000-4000-8000-0000000000c1", 12_000);
    let fetchCalls = 0;
    const authFetch = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(ciphertext, {
        status: 200,
        headers: { "Content-Length": String(ciphertext.byteLength) },
      });
    });

    const { rerender, unmount } = render(
      <StrictMode>
        <AudioBubble mediaPayload={payload} ariaLabel="Voice message" authFetch={authFetch} />
      </StrictMode>,
    );

    const playBtn = await screen.findByRole("button", { name: "Play voice message" });
    const audioEl = document.querySelector("audio") as HTMLAudioElement;
    const initialSrc = audioEl.src;
    expect(screen.getByText("0:00 / 0:12")).toBeInTheDocument();
    expect(fetchCalls).toBe(1);

    fireEvent.click(playBtn);
    expect(await screen.findByRole("button", { name: "Pause voice message" })).toBeInTheDocument();

    // New payload object + callbacks for the same media_id must NOT pause, reload, or change src.
    rerender(
      <StrictMode>
        <AudioBubble
          mediaPayload={{ ...payload }}
          ariaLabel="Voice message"
          authFetch={vi.fn(async () => {
            fetchCalls += 1;
            return new Response(ciphertext, { status: 200 });
          })}
          isMessageStillLive={() => true}
        />
      </StrictMode>,
    );
    expect((document.querySelector("audio") as HTMLAudioElement).src).toBe(initialSrc);
    expect(screen.getByRole("button", { name: "Pause voice message" })).toBeInTheDocument();
    expect(fetchCalls).toBe(1);

    unmount();
    expect(revokeUrlSpy.mock.calls.length).toBeGreaterThanOrEqual(createUrlSpy.mock.calls.length);
  });

  it("preserves playing state & seek position across sender localPreviewUrl -> stored blob swap", async () => {
    const mediaId = "00000000-0000-4000-8000-0000000000c2";
    const { payload } = await makeAudioPayload(mediaId, 10_000);
    setCachedMediaBlob(mediaId, new Blob([TINY_WEBM], { type: "audio/webm" }));

    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const { rerender, unmount } = render(
      <AudioBubble
        localPreviewUrl="blob:local-voice-1"
        durationMs={10_000}
        mediaStage="uploading"
        ariaLabel="Your voice"
        authFetch={vi.fn()}
      />,
    );

    const slider = screen.getByRole("slider", { name: "Voice message progress" });
    fireEvent.change(slider, { target: { value: "4.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Play voice message" }));
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Swap localPreviewUrl -> cached mediaPayload while playing!
    rerender(
      <AudioBubble
        mediaPayload={payload}
        ariaLabel="Your voice"
        authFetch={vi.fn()}
      />,
    );
    const swappedAudio = document.querySelector("audio") as HTMLAudioElement;
    expect(swappedAudio.src).toMatch(/^blob:audio-/);
    Object.defineProperty(swappedAudio, "readyState", { configurable: true, value: 1 });
    Object.defineProperty(swappedAudio, "duration", { configurable: true, value: 10 });
    let appliedTime = 0;
    Object.defineProperty(swappedAudio, "currentTime", {
      configurable: true,
      get: () => appliedTime,
      set: (v: number) => { appliedTime = v; },
    });
    fireEvent.loadedMetadata(swappedAudio);
    expect(appliedTime).toBeCloseTo(4.5, 1);
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Pause voice message" })).toBeInTheDocument();
    unmount();

    // Paused seek position also survives swap!
    const mediaId2 = "00000000-0000-4000-8000-0000000000c3";
    const { payload: p2 } = await makeAudioPayload(mediaId2, 10_000);
    setCachedMediaBlob(mediaId2, new Blob([TINY_WEBM], { type: "audio/webm" }));
    playSpy.mockClear();

    const r2 = render(
      <AudioBubble localPreviewUrl="blob:local-voice-2" durationMs={10_000} ariaLabel="Paused voice" authFetch={vi.fn()} />,
    );
    fireEvent.change(screen.getByRole("slider", { name: "Voice message progress" }), { target: { value: "6" } });
    r2.rerender(<AudioBubble mediaPayload={p2} ariaLabel="Paused voice" authFetch={vi.fn()} />);
    const el2 = document.querySelector("audio") as HTMLAudioElement;
    let time2 = 0;
    Object.defineProperty(el2, "duration", { configurable: true, value: 10 });
    Object.defineProperty(el2, "currentTime", { configurable: true, get: () => time2, set: (v: number) => { time2 = v; } });
    fireEvent.loadedMetadata(el2);
    expect(time2).toBeCloseTo(6, 1);
    expect(playSpy).not.toHaveBeenCalled();
  });

  it("enforces one audio playing at a time, stops on delete, handles play() rejection, and shows undecodable message without Try again", async () => {
    const { payload: p1 } = await makeAudioPayload("00000000-0000-4000-8000-0000000000c4", 5_000);
    const { payload: p2 } = await makeAudioPayload("00000000-0000-4000-8000-0000000000c5", 5_000);
    setCachedMediaBlob(p1.media_id, new Blob([TINY_WEBM], { type: "audio/webm" }));
    setCachedMediaBlob(p2.media_id, new Blob([TINY_WEBM], { type: "audio/webm" }));

    const { rerender } = render(
      <div>
        <AudioBubble mediaPayload={p1} ariaLabel="Voice 1" authFetch={vi.fn()} />
        <AudioBubble mediaPayload={p2} ariaLabel="Voice 2" authFetch={vi.fn()} />
      </div>,
    );

    const playButtons = await screen.findAllByRole("button", { name: "Play voice message" });
    fireEvent.click(playButtons[0]);
    expect(screen.getAllByRole("button", { name: "Pause voice message" })).toHaveLength(1);
    fireEvent.click(playButtons[1]);
    // Starting #2 pauses #1 automatically!
    expect(screen.getAllByRole("button", { name: "Pause voice message" })).toHaveLength(1);

    // play() rejection reverts quietly to Play button (no error banner)
    vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValueOnce(new Error("Autoplay blocked"));
    fireEvent.click(screen.getAllByRole("button", { name: "Play voice message" })[0]);
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    // Undecodable audio shows exact message with NO Try again button (never integrity failure)
    const el1 = document.querySelector("audio") as HTMLAudioElement;
    fireEvent.error(el1);
    expect(await screen.findByText("This voice message can't be played in this browser")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

    // Delete stops active playback
    act(() => {
      rerender(
        <div>
          <AudioBubble mediaPayload={p1} ariaLabel="Voice 1" authFetch={vi.fn()} isDeleted />
          <AudioBubble mediaPayload={p2} ariaLabel="Voice 2" authFetch={vi.fn()} isDeleted />
        </div>,
      );
    });
    expect(screen.queryByRole("button", { name: "Pause voice message" })).not.toBeInTheDocument();
  });

  it("shows exact voice error messages for 404, 403, integrity failure, and 500", async () => {
    const { payload: p404 } = await makeAudioPayload("00000000-0000-4000-8000-0000000000c6");
    const u1 = render(<AudioBubble mediaPayload={p404} ariaLabel="v404" authFetch={async () => new Response(null, { status: 404 })} />);
    expect(await screen.findByText("Voice message no longer available")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    u1.unmount();

    const { payload: pBad, ciphertext } = await makeAudioPayload("00000000-0000-4000-8000-0000000000c7");
    const tampered = new Uint8Array(ciphertext);
    tampered[0] ^= 1;
    const u2 = render(
      <AudioBubble
        mediaPayload={pBad}
        ariaLabel="vBad"
        authFetch={async () => new Response(tampered, { status: 200, headers: { "Content-Length": String(tampered.byteLength) } })}
      />,
    );
    expect(await screen.findByText("Voice message failed its integrity check")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    u2.unmount();

    const { payload: p500 } = await makeAudioPayload("00000000-0000-4000-8000-0000000000c8");
    render(<AudioBubble mediaPayload={p500} ariaLabel="v500" authFetch={async () => new Response(null, { status: 500 })} />);
    expect(await screen.findByText("Couldn't load voice message")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("P6.8 review: outside pause and outside play keep AudioBubble button and active-audio rule in sync", async () => {
    const { payload: p1 } = await makeAudioPayload("00000000-0000-4000-8000-0000000000d1", 5_000);
    const { payload: p2 } = await makeAudioPayload("00000000-0000-4000-8000-0000000000d2", 5_000);
    setCachedMediaBlob(p1.media_id, new Blob([TINY_WEBM], { type: "audio/webm" }));
    setCachedMediaBlob(p2.media_id, new Blob([TINY_WEBM], { type: "audio/webm" }));

    render(
      <div>
        <AudioBubble mediaPayload={p1} ariaLabel="Voice A" authFetch={vi.fn()} />
        <AudioBubble mediaPayload={p2} ariaLabel="Voice B" authFetch={vi.fn()} />
      </div>,
    );

    const audios = document.querySelectorAll("audio");
    const audio1 = audios[0] as HTMLAudioElement;
    const audio2 = audios[1] as HTMLAudioElement;
    const [play1] = await screen.findAllByRole("button", { name: "Play voice message" });

    fireEvent.click(play1);
    expect(screen.getAllByRole("button", { name: "Pause voice message" })).toHaveLength(1);

    // Outside pause (e.g. phone call / headset button) updates button back to Play and releases active audio.
    const otherStopper = vi.fn();
    Object.defineProperty(audio1, "paused", { configurable: true, get: () => true });
    Object.defineProperty(audio1, "ended", { configurable: true, get: () => false });
    fireEvent.pause(audio1);
    expect(screen.getAllByRole("button", { name: "Play voice message" })).toHaveLength(2);

    // Claiming active audio elsewhere does not call anything unexpected on released audio1.
    claimActiveAudio(otherStopper);
    // Outside play (e.g. media key resume) on audio2 sets Pause AND stops otherStopper.
    fireEvent.play(audio2);
    expect(otherStopper).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("button", { name: "Pause voice message" })).toHaveLength(1);

    // Outside play on audio1 takes over from audio2.
    fireEvent.play(audio1);
    expect(screen.getAllByRole("button", { name: "Pause voice message" })).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Pause voice message" }).closest(".audio-bubble-frame")?.getAttribute("aria-label"),
    ).toBe("Voice A");
  });

  it("P6.8 review: src swap while play() is pending ignores old AbortError and resumes on new src", async () => {
    const mediaId = "00000000-0000-4000-8000-0000000000d3";
    const { payload } = await makeAudioPayload(mediaId, 10_000);
    setCachedMediaBlob(mediaId, new Blob([TINY_WEBM], { type: "audio/webm" }));

    let rejectFirstPlay!: (err: Error) => void;
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirstPlay = reject;
          }),
      )
      .mockResolvedValue(undefined);

    const { rerender } = render(
      <AudioBubble
        localPreviewUrl="blob:local-pending-swap"
        durationMs={10_000}
        mediaStage="uploading"
        ariaLabel="Pending voice"
        authFetch={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Play voice message" }));
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Pause voice message" })).toBeInTheDocument();

    // Swap src while play() promise #1 is still pending.
    rerender(<AudioBubble mediaPayload={payload} ariaLabel="Pending voice" authFetch={vi.fn()} />);
    const swappedAudio = document.querySelector("audio") as HTMLAudioElement;
    expect(swappedAudio.src).toMatch(/^blob:audio-/);

    // Reject the OLD play() promise with AbortError before loadedMetadata fires.
    await act(async () => {
      rejectFirstPlay(new DOMException("The play() request was interrupted.", "AbortError"));
      await Promise.resolve();
    });

    // Old rejection must NOT flip the button back to Play or cancel pending resume!
    expect(screen.getByRole("button", { name: "Pause voice message" })).toBeInTheDocument();

    // Once new src metadata arrives, playback resumes on the new src.
    fireEvent.loadedMetadata(swappedAudio);
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Pause voice message" })).toBeInTheDocument();
  });
});
