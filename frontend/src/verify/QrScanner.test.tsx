// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jsQR from "jsqr";
import { QrScanner } from "./QrScanner";

vi.mock("jsqr", () => ({
  default: vi.fn(),
}));

const VALID_PAYLOAD = "NSV1:123456789012345678901234567890123456789012345678901234567890";

function createFakeStream() {
  const track = { stop: vi.fn() };
  const stream = {
    getTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

describe("QrScanner", () => {
  let rafCallbacks: FrameRequestCallback[] = [];
  let originalMediaDevices: MediaDevices | undefined;
  let originalIsSecureContext: boolean;

  beforeEach(() => {
    rafCallbacks = [];
    originalMediaDevices = navigator.mediaDevices;
    originalIsSecureContext = window.isSecureContext;

    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });

    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({
        data: new Uint8ClampedArray(4),
        width: 1,
        height: 1,
      })),
    } as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: originalMediaDevices,
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: originalIsSecureContext,
    });
  });

  it("stops all camera tracks on unmount, including StrictMode double mount", async () => {
    const { stream: stream1, track: track1 } = createFakeStream();
    const { stream: stream2, track: track2 } = createFakeStream();
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(stream1)
      .mockResolvedValueOnce(stream2);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    const { unmount } = render(
      <React.StrictMode>
        <QrScanner onScan={vi.fn()} onCancel={vi.fn()} onManualEntry={vi.fn()} />
      </React.StrictMode>,
    );

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(track1.stop).toHaveBeenCalled();
    });

    unmount();
    expect(track2.stop).toHaveBeenCalled();
  });

  it("stops tracks and fires onScan exactly once when jsQR decodes a payload", async () => {
    const { stream, track } = createFakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    vi.mocked(jsQR).mockReturnValue({
      data: VALID_PAYLOAD,
    } as ReturnType<typeof jsQR>);

    const onScan = vi.fn();
    render(<QrScanner onScan={onScan} onCancel={vi.fn()} onManualEntry={vi.fn()} />);

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledWith({
        video: { facingMode: { ideal: "environment" } },
      });
    });

    const video = screen.getByLabelText("QR code camera preview") as HTMLVideoElement;
    Object.defineProperty(video, "videoWidth", { configurable: true, value: 320 });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: 240 });

    await act(async () => {
      const cb = rafCallbacks.shift();
      cb?.(0);
    });

    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(VALID_PAYLOAD);
    expect(track.stop).toHaveBeenCalledTimes(1);

    // Extra queued animation frames must not fire onScan again
    await act(async () => {
      for (const cb of rafCallbacks) {
        cb(16);
      }
    });
    expect(onScan).toHaveBeenCalledTimes(1);
  });

  it("shows the manual entry box and HTTPS hint when camera permission is denied", async () => {
    const err = new Error("Permission denied");
    err.name = "NotAllowedError";
    const getUserMedia = vi.fn().mockRejectedValue(err);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    render(<QrScanner onScan={vi.fn()} onCancel={vi.fn()} onManualEntry={vi.fn()} />);

    const manualBox = await waitFor(() =>
      screen.getByLabelText(/enter their 60-digit safety number/i),
    );
    expect(manualBox).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/permission was denied/i);
    expect(screen.getAllByText(/localhost or https/i).length).toBeGreaterThan(0);
  });

  it("shows the localhost/HTTPS hint and manual entry box in an insecure context", async () => {
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: false,
    });
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    render(<QrScanner onScan={vi.fn()} onCancel={vi.fn()} onManualEntry={vi.fn()} />);

    expect(
      await screen.findByLabelText(/enter their 60-digit safety number/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/localhost or https/i);
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
