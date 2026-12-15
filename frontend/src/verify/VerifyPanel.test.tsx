// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VerifyPanel } from "./VerifyPanel";
import { splitSafetyNumberGroups } from "./qr";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,FAKEQR"),
  },
}));

const MINE = "123456789012345678901234567890123456789012345678901234567890";
const DIFFERENT = "098765432109876543210987654321098765432109876543210987654321";

function makeSafety(digits: string) {
  return {
    digits,
    groups: splitSafetyNumberGroups(digits) ?? [],
  };
}

describe("VerifyPanel", () => {
  let originalIsSecureContext: boolean;

  beforeEach(() => {
    originalIsSecureContext = window.isSecureContext;
    // Force manual entry mode directly when clicking "Scan their code" in unit tests
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: false,
    });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: originalIsSecureContext,
    });
  });

  it("shows only 'Send a message first so you can verify' when safetyNumber is null", () => {
    render(<VerifyPanel safetyNumber={null} peerName="Bob" onVerified={vi.fn()} />);

    expect(screen.getByText("Send a message first so you can verify")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /scan their code/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /mark as verified/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("shows 'Mark as verified' on a matching safety number and calls onVerified once", async () => {
    const user = userEvent.setup();
    const onVerified = vi.fn();
    render(<VerifyPanel safetyNumber={makeSafety(MINE)} peerName="Alice" onVerified={onVerified} />);

    await user.click(screen.getByRole("button", { name: /scan their code/i }));
    const input = await screen.findByLabelText(/enter their 60-digit safety number/i);
    await user.type(input, makeSafety(MINE).groups.join(" "));
    await user.click(screen.getByRole("button", { name: /compare digits/i }));

    expect(screen.getByText("Safety numbers match")).toBeInTheDocument();
    const verifyBtn = screen.getByRole("button", { name: /mark as verified/i });
    await user.click(verifyBtn);
    await user.click(verifyBtn);

    expect(onVerified).toHaveBeenCalledTimes(1);
  });

  it("shows a red warning, hides the verify button, and never calls onVerified on mismatch", async () => {
    const user = userEvent.setup();
    const onVerified = vi.fn();
    render(<VerifyPanel safetyNumber={makeSafety(MINE)} peerName="Bob" onVerified={onVerified} />);

    await user.click(screen.getByRole("button", { name: /scan their code/i }));
    const input = await screen.findByLabelText(/enter their 60-digit safety number/i);
    await user.type(input, DIFFERENT);
    await user.click(screen.getByRole("button", { name: /compare digits/i }));

    expect(
      screen.getByText("Safety numbers do NOT match, do not trust this chat"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /mark as verified/i })).not.toBeInTheDocument();
    expect(onVerified).not.toHaveBeenCalled();
  });

  it("shows an error and never calls onVerified on invalid input", async () => {
    const user = userEvent.setup();
    const onVerified = vi.fn();
    render(<VerifyPanel safetyNumber={makeSafety(MINE)} peerName="Bob" onVerified={onVerified} />);

    await user.click(screen.getByRole("button", { name: /scan their code/i }));
    const input = await screen.findByLabelText(/enter their 60-digit safety number/i);
    await user.type(input, "not-valid-digits");
    await user.click(screen.getByRole("button", { name: /compare digits/i }));

    expect(screen.getByRole("alert")).toHaveTextContent(/invalid safety number/i);
    expect(screen.queryByRole("button", { name: /mark as verified/i })).not.toBeInTheDocument();
    expect(onVerified).not.toHaveBeenCalled();
  });
});
