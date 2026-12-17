import { describe, expect, it } from "vitest";
import {
  SAFETY_PAYLOAD_PREFIX,
  compareSafetyNumbers,
  decodeSafetyPayload,
  encodeSafetyPayload,
} from "./qr";

const VALID_DIGITS = "123456789012345678901234567890123456789012345678901234567890";
const OTHER_DIGITS = "098765432109876543210987654321098765432109876543210987654321";

describe("verify/qr", () => {
  it("round-trips a 60-digit safety number with the NSV1: prefix", () => {
    const payload = encodeSafetyPayload(VALID_DIGITS);
    expect(payload).toBe(`${SAFETY_PAYLOAD_PREFIX}${VALID_DIGITS}`);
    expect(decodeSafetyPayload(payload)).toBe(VALID_DIGITS);
  });

  it("accepts spaces and line breaks when encoding and comparing typed input", () => {
    const formatted =
      "12345 67890 12345 67890\n12345 67890 12345 67890\r\n12345 67890 12345 67890";
    expect(encodeSafetyPayload(formatted)).toBe(`NSV1:${VALID_DIGITS}`);
    expect(compareSafetyNumbers(VALID_DIGITS, formatted)).toBe("match");
    expect(compareSafetyNumbers(formatted, `NSV1:${VALID_DIGITS}`)).toBe("match");
  });

  it("requires the exact NSV1: prefix in decodeSafetyPayload", () => {
    expect(decodeSafetyPayload(VALID_DIGITS)).toBeNull();
    expect(decodeSafetyPayload(`nsv1:${VALID_DIGITS}`)).toBeNull();
    expect(decodeSafetyPayload(`NSV2:${VALID_DIGITS}`)).toBeNull();
    expect(decodeSafetyPayload(` NSV1:${VALID_DIGITS}`)).toBeNull();
  });

  it("rejects 59 and 61 digits in encode, decode, and compare", () => {
    const digits59 = VALID_DIGITS.slice(0, 59);
    const digits61 = `${VALID_DIGITS}1`;

    expect(() => encodeSafetyPayload(digits59)).toThrow();
    expect(() => encodeSafetyPayload(digits61)).toThrow();

    expect(decodeSafetyPayload(`NSV1:${digits59}`)).toBeNull();
    expect(decodeSafetyPayload(`NSV1:${digits61}`)).toBeNull();

    expect(compareSafetyNumbers(VALID_DIGITS, digits59)).toBe("invalid");
    expect(compareSafetyNumbers(VALID_DIGITS, digits61)).toBe("invalid");
    expect(compareSafetyNumbers(VALID_DIGITS, `NSV1:${digits59}`)).toBe("invalid");
    expect(compareSafetyNumbers(VALID_DIGITS, `NSV1:${digits61}`)).toBe("invalid");
  });

  it("rejects letters and extra trailing text", () => {
    const withLetter = `${VALID_DIGITS.slice(0, 59)}a`;
    expect(() => encodeSafetyPayload(withLetter)).toThrow();
    expect(decodeSafetyPayload(`NSV1:${withLetter}`)).toBeNull();
    expect(decodeSafetyPayload(`NSV1:${VALID_DIGITS} extra`)).toBeNull();
    expect(decodeSafetyPayload(`NSV1:${VALID_DIGITS}\n`)).toBeNull();

    expect(compareSafetyNumbers(VALID_DIGITS, withLetter)).toBe("invalid");
    expect(compareSafetyNumbers(VALID_DIGITS, `NSV1:${VALID_DIGITS} extra`)).toBe("invalid");
    expect(compareSafetyNumbers(VALID_DIGITS, "https://example.com")).toBe("invalid");
  });

  it("returns mismatch for valid non-matching 60-digit numbers and invalid for malformed mine", () => {
    expect(compareSafetyNumbers(VALID_DIGITS, OTHER_DIGITS)).toBe("mismatch");
    expect(compareSafetyNumbers(VALID_DIGITS, `NSV1:${OTHER_DIGITS}`)).toBe("mismatch");
    expect(compareSafetyNumbers("12345", VALID_DIGITS)).toBe("invalid");
  });
});
