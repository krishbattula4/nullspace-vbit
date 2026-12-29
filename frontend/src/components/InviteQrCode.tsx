import { useEffect, useState } from "react";
import QRCode from "qrcode";

export interface InviteQrCodeProps {
  url: string;
  username: string;
}

/**
 * Renders a scannable QR code for a user's invite link using the `qrcode` package.
 * Intentionally separate from safety-number verification QR rendering (`verify/QrCodeView.tsx`).
 */
export function InviteQrCode({ url, username }: InviteQrCodeProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setDataUrl(null);
    setRenderError(null);

    if (!url) {
      setRenderError("Could not generate QR code.");
      return;
    }

    QRCode.toDataURL(url, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 200,
    })
      .then((nextUrl) => {
        if (!cancelled) {
          setDataUrl(nextUrl);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDataUrl(null);
          setRenderError("Could not generate QR code.");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [url]);

  return (
    <div className="share-qr-frame">
      {dataUrl ? (
        <img
          src={dataUrl}
          alt={`Invite QR code for @${username}`}
          className="share-qr-image"
          width={200}
          height={200}
        />
      ) : renderError ? (
        <p className="form-error share-qr-error" role="alert">
          {renderError}
        </p>
      ) : (
        <div className="share-qr-placeholder muted" role="status">
          Generating QR code...
        </div>
      )}
    </div>
  );
}
