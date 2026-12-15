import { useEffect, useState } from "react";
import { QrCodeView } from "./QrCodeView";
import { QrScanner } from "./QrScanner";
import { compareSafetyNumbers, type SafetyComparisonResult } from "./qr";

export interface VerifyPanelProps {
  safetyNumber: { digits: string; groups: string[] } | null;
  peerName: string;
  onVerified: () => void;
}

/**
 * Displays the user's safety number QR code and allows scanning or manually
 * entering a peer's safety number before marking the chat verified.
 */
export function VerifyPanel({ safetyNumber, peerName, onVerified }: VerifyPanelProps) {
  const [isScanning, setIsScanning] = useState(false);
  const [comparison, setComparison] = useState<SafetyComparisonResult | null>(null);
  const [hasVerified, setHasVerified] = useState(false);

  const activeDigits = safetyNumber?.digits ?? null;

  useEffect(() => {
    setIsScanning(false);
    setComparison(null);
    setHasVerified(false);
  }, [activeDigits, peerName]);

  if (!safetyNumber) {
    return (
      <section className="card verify-panel">
        <p className="muted">Send a message first so you can verify</p>
      </section>
    );
  }

  const handleCompare = (scannedOrTyped: string) => {
    setIsScanning(false);
    setHasVerified(false);
    setComparison(compareSafetyNumbers(safetyNumber.digits, scannedOrTyped));
  };

  const handleMarkVerified = () => {
    if (hasVerified) {
      return;
    }
    setHasVerified(true);
    onVerified();
  };

  return (
    <section className="card verify-panel">
      <h2 className="verify-heading">Verify safety number with {peerName}</h2>
      <p className="muted">
        Compare this QR code or 60-digit number with {peerName} in person or on another trusted channel.
      </p>

      <QrCodeView digits={safetyNumber.digits} />

      {isScanning ? (
        <QrScanner
          onScan={handleCompare}
          onManualEntry={handleCompare}
          onCancel={() => setIsScanning(false)}
        />
      ) : (
        <div className="verify-actions">
          <button
            type="button"
            className="btn-primary verify-action-btn"
            onClick={() => {
              setComparison(null);
              setHasVerified(false);
              setIsScanning(true);
            }}
          >
            Scan their code
          </button>
        </div>
      )}

      {comparison === "match" && (
        <div className="verify-result verify-result-match" role="status">
          <p className="verify-result-title">Safety numbers match</p>
          <button
            type="button"
            className="btn-primary verify-action-btn"
            onClick={handleMarkVerified}
            disabled={hasVerified}
          >
            {hasVerified ? "Verified" : "Mark as verified"}
          </button>
        </div>
      )}

      {comparison === "mismatch" && (
        <div className="verify-result verify-result-mismatch" role="alert">
          <p className="verify-result-title">Safety numbers do NOT match, do not trust this chat</p>
        </div>
      )}

      {comparison === "invalid" && (
        <div className="verify-result verify-result-mismatch" role="alert">
          <p className="verify-result-title">
            Invalid safety number or QR code. Enter 60 digits or scan a valid NSV1 code.
          </p>
        </div>
      )}
    </section>
  );
}
