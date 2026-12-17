// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import QRCode from "qrcode";
import { QrCodeView } from "./QrCodeView";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,FAKEQR"),
  },
}));

const SIXTY_DIGITS = "111112222233333444445555566666777778888899999000001234567890";

describe("QrCodeView", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders a QR image with error correction level M and all 12 groups of 5 digits", async () => {
    render(<QrCodeView digits={SIXTY_DIGITS} />);

    expect(QRCode.toDataURL).toHaveBeenCalledWith(`NSV1:${SIXTY_DIGITS}`, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 224,
    });

    const img = await waitFor(() => screen.getByRole("img", { name: /safety number qr code/i }));
    expect(img).toHaveAttribute("src", "data:image/png;base64,FAKEQR");

    const expectedGroups = [
      "11111",
      "22222",
      "33333",
      "44444",
      "55555",
      "66666",
      "77777",
      "88888",
      "99999",
      "00000",
      "12345",
      "67890",
    ];
    for (const group of expectedGroups) {
      expect(screen.getByText(group)).toBeInTheDocument();
    }
  });
});
