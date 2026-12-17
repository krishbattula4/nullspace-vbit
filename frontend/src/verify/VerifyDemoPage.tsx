import { useState } from "react";
import { VerifyPanel } from "./VerifyPanel";
import { splitSafetyNumberGroups } from "./qr";

const MATCHING_DIGITS = "102938475610293847561029384756102938475610293847561029384756";
const MISMATCHING_LOCAL_DIGITS = "998877665544332211009988776655443322110099887766554433221100";
const MISMATCHING_PEER_DIGITS = "111112222233333444445555566666777778888899999000001234567890";

function makeFakeSafetyNumber(digits: string) {
  return {
    digits,
    groups: splitSafetyNumberGroups(digits) ?? [],
  };
}

/**
 * Development-only verification demo page showing a matching and non-matching
 * fake peer pair for visual inspection and screenshots.
 */
export function VerifyDemoPage() {
  const [verifiedPeers, setVerifiedPeers] = useState<string[]>([]);

  const matchingSafety = makeFakeSafetyNumber(MATCHING_DIGITS);
  const mismatchingSafety = makeFakeSafetyNumber(MISMATCHING_LOCAL_DIGITS);

  return (
    <div className="verify-demo-grid">
      <section className="card">
        <h1>QR Verification Demo (Dev Only)</h1>
        <p className="muted">
          Use the sample peer numbers below with &ldquo;Scan their code&rdquo; &rarr; &ldquo;Enter code
          manually&rdquo; to preview both matching and mismatched outcomes.
        </p>
        <p className="muted">
          <strong>Alice (matching peer digits):</strong>{" "}
          <code>{matchingSafety.groups.join(" ")}</code>
        </p>
        <p className="muted">
          <strong>Bob (non-matching peer digits):</strong>{" "}
          <code>{(splitSafetyNumberGroups(MISMATCHING_PEER_DIGITS) ?? []).join(" ")}</code>
        </p>
        {verifiedPeers.length > 0 && (
          <p className="verify-result-title">Marked verified: {verifiedPeers.join(", ")}</p>
        )}
      </section>

      <VerifyPanel
        safetyNumber={matchingSafety}
        peerName="Alice (Matching Pair)"
        onVerified={() => setVerifiedPeers((prev) => [...prev, "Alice"])}
      />

      <VerifyPanel
        safetyNumber={mismatchingSafety}
        peerName="Bob (Mismatched Pair)"
        onVerified={() => setVerifiedPeers((prev) => [...prev, "Bob"])}
      />
    </div>
  );
}
