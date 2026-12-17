import { useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { encodeSafetyPayload, splitSafetyNumberGroups } from "./qr";

export interface QrCodeViewProps {
  digits: string;
}

/**
 * Renders an offline error-correction-M QR code for a 60-digit safety number
 * along with its 12 groups of 5 digits for reading aloud.
 */
export function QrCodeView({ digits }: QrCodeViewProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  const encoded = useMemo(() => {
    try {
      const payload = encodeSafetyPayload(digits);
      const groups = splitSafetyNumberGroups(digits);
      return groups ? { payload, groups } : null;
    } catch {
      return null;
    }
  }, [digits]);

  useEffect(() => {
    if (!encoded) {
      setDataUrl(null);
      setRenderError("Invalid safety number");
      return;
    }

    let cancelled = false;
    setRenderError(null);

    QRCode.toDataURL(encoded.payload, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 224,
    })
      .then((url) => {
        if (!cancelled) {
          setDataUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDataUrl(null);
          setRenderError("Could not render QR code");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [encoded]);

  if (!encoded) {
    return (
      <p className="form-error" role="alert">
        Invalid safety number.
      </p>
    );
  }

  const readableCode = encoded.groups.join(" ");

  return (
    <div className="verify-qr-view">
      <div className="verify-qr-frame">
        {dataUrl ? (
          <img
            src={dataUrl}
            alt={`Safety number QR code: ${readableCode}`}
            className="verify-qr-image"
            width={224}
            height={224}
          />
        ) : renderError ? (
          <p className="form-error" role="alert">
            {renderError}
          </p>
        ) : (
          <div className="verify-qr-placeholder muted" role="status">
            Generating QR code...
          </div>
        )}
      </div>

      <div className="verify-digits-grid" aria-label="Safety number digits">
        {encoded.groups.map((group, index) => (
          <span key={index} className="verify-digit-group">
            {group}
          </span>
        ))}
      </div>
    </div>
  );
}
