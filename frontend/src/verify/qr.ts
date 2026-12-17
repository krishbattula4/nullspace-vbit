import { safetyNumbersMatch } from "../crypto/safetyNumber";

export const SAFETY_PAYLOAD_PREFIX = "NSV1:";

export type SafetyComparisonResult = "match" | "mismatch" | "invalid";

const SIXTY_DIGITS_RE = /^[0-9]{60}$/;

/**
 * Strips spaces and line breaks and validates that exactly 60 ASCII digits remain.
 */
export function normalizeSafetyDigits(raw: string): string | null {
  const cleaned = raw.replace(/\s+/g, "");
  return SIXTY_DIGITS_RE.test(cleaned) ? cleaned : null;
}

/**
 * Splits a 60-digit safety number into 12 groups of 5 digits.
 */
export function splitSafetyNumberGroups(digits: string): string[] | null {
  const cleaned = normalizeSafetyDigits(digits);
  if (!cleaned) {
    return null;
  }
  const groups: string[] = [];
  for (let i = 0; i < cleaned.length; i += 5) {
    groups.push(cleaned.slice(i, i + 5));
  }
  return groups;
}

/**
 * Encodes a 60-digit safety number into the "NSV1:<60 digits>" QR payload format.
 */
export function encodeSafetyPayload(digits: string): string {
  const cleaned = normalizeSafetyDigits(digits);
  if (!cleaned) {
    throw new Error("Safety number must be exactly 60 digits");
  }
  return `${SAFETY_PAYLOAD_PREFIX}${cleaned}`;
}

/**
 * Decodes an "NSV1:<60 digits>" QR payload, returning null on any malformed input.
 */
export function decodeSafetyPayload(text: string): string | null {
  if (!text.startsWith(SAFETY_PAYLOAD_PREFIX)) {
    return null;
  }
  const body = text.slice(SAFETY_PAYLOAD_PREFIX.length);
  return SIXTY_DIGITS_RE.test(body) ? body : null;
}

/**
 * Compares the local 60-digit safety number against a scanned NSV1 payload or typed digits.
 */
export function compareSafetyNumbers(mine: string, scannedOrTyped: string): SafetyComparisonResult {
  const cleanMine = normalizeSafetyDigits(mine);
  if (!cleanMine) {
    return "invalid";
  }

  const candidate = scannedOrTyped.startsWith(SAFETY_PAYLOAD_PREFIX)
    ? decodeSafetyPayload(scannedOrTyped)
    : normalizeSafetyDigits(scannedOrTyped);

  if (!candidate) {
    return "invalid";
  }

  return safetyNumbersMatch(cleanMine, candidate) ? "match" : "mismatch";
}
