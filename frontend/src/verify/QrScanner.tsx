import { useEffect, useRef, useState, type FormEvent } from "react";
import jsQR from "jsqr";

export interface QrScannerProps {
  onScan: (text: string) => void;
  onCancel: () => void;
  onManualEntry: (text: string) => void;
}

const HTTPS_HINT = "Camera scanning requires localhost or HTTPS.";

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function classifyCameraError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return `Camera permission was denied. ${HTTPS_HINT} Enter the 60-digit safety number manually below.`;
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return `No camera was found on this device. ${HTTPS_HINT} Enter the 60-digit safety number manually below.`;
  }
  return `Unable to start the camera. ${HTTPS_HINT} Enter the 60-digit safety number manually below.`;
}

/**
 * In-browser QR scanner using getUserMedia and jsQR, with automatic fallback to
 * manual 60-digit entry when the camera is unavailable or the context is insecure.
 */
export function QrScanner({ onScan, onCancel, onManualEntry }: QrScannerProps) {
  const [mode, setMode] = useState<"camera" | "manual">("camera");
  const [cameraNotice, setCameraNotice] = useState<string | null>(null);
  const [manualInput, setManualInput] = useState("");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const hasScannedRef = useRef(false);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  const stopCamera = () => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (streamRef.current) {
      stopMediaStream(streamRef.current);
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  };

  useEffect(() => {
    if (mode !== "camera") {
      return;
    }

    if (typeof window !== "undefined" && window.isSecureContext === false) {
      setCameraNotice(
        `This page is not a secure context. ${HTTPS_HINT} Enter the 60-digit safety number manually below.`,
      );
      setMode("manual");
      return;
    }

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setCameraNotice(
        `Camera access is unavailable in this browser. ${HTTPS_HINT} Enter the 60-digit safety number manually below.`,
      );
      setMode("manual");
      return;
    }

    let cancelled = false;
    hasScannedRef.current = false;

    const scanFrame = () => {
      if (cancelled || hasScannedRef.current) {
        return;
      }

      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas && video.videoWidth > 0 && video.videoHeight > 0) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const decoded = jsQR(imageData.data, imageData.width, imageData.height);
          if (decoded && decoded.data) {
            hasScannedRef.current = true;
            stopCamera();
            onScanRef.current(decoded.data);
            return;
          }
        }
      }

      rafIdRef.current = requestAnimationFrame(scanFrame);
    };

    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: "environment" } } })
      .then((stream) => {
        if (cancelled) {
          // Stop tracks immediately if unmount/StrictMode cleanup occurred while awaiting permission.
          stopMediaStream(stream);
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          if (typeof video.play === "function") {
            const playResult = video.play();
            if (playResult && typeof playResult.catch === "function") {
              void playResult.catch(() => {
                // Ignore autoplay rejections in headless/test environments.
              });
            }
          }
        }
        rafIdRef.current = requestAnimationFrame(scanFrame);
      })
      .catch((err: unknown) => {
        if (cancelled) {
          return;
        }
        setCameraNotice(classifyCameraError(err));
        setMode("manual");
      });

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [mode]);

  const handleCancel = () => {
    stopCamera();
    onCancel();
  };

  const handleManualSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onManualEntry(manualInput);
  };

  if (mode === "manual") {
    return (
      <div className="verify-scanner">
        {cameraNotice && (
          <p className="verify-notice" role="status">
            {cameraNotice}
          </p>
        )}
        <p className="muted verify-hint">{HTTPS_HINT}</p>
        <form onSubmit={handleManualSubmit} className="verify-manual-form">
          <div className="form-group">
            <label htmlFor="verify-manual-digits">Enter their 60-digit safety number</label>
            <textarea
              id="verify-manual-digits"
              rows={3}
              value={manualInput}
              onChange={(e) => setManualInput(e.target.value)}
              placeholder="12345 67890 12345 67890 ..."
              className="verify-manual-textarea"
            />
          </div>
          <div className="verify-actions">
            <button type="submit" className="btn-primary verify-action-btn">
              Compare digits
            </button>
            <button type="button" className="btn-secondary verify-action-btn" onClick={handleCancel}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="verify-scanner">
      <p className="muted">Point your camera at their Nullspace QR code.</p>
      <div className="verify-video-frame">
        <video
          ref={videoRef}
          className="verify-video"
          playsInline
          muted
          autoPlay
          aria-label="QR code camera preview"
        />
      </div>
      <canvas ref={canvasRef} hidden aria-hidden="true" />
      <p className="muted verify-hint">{HTTPS_HINT}</p>
      <div className="verify-actions">
        <button
          type="button"
          className="btn-secondary verify-action-btn"
          onClick={() => {
            stopCamera();
            setMode("manual");
          }}
        >
          Enter code manually
        </button>
        <button type="button" className="btn-secondary verify-action-btn" onClick={handleCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
