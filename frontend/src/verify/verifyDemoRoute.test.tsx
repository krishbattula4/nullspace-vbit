// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routes } from "../router";
import { VerifyDemoPage } from "./VerifyDemoPage";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,FAKEQR"),
  },
}));

describe("/verify-demo dev-only route", () => {
  afterEach(() => {
    cleanup();
  });

  it("is registered under routes when running in DEV mode", () => {
    const shellChildren = routes.flatMap((r) => r.children ?? []);
    const demoRoute = shellChildren.find((r) => r.path === "/verify-demo");
    expect(import.meta.env.DEV).toBe(true);
    expect(demoRoute).toBeDefined();
  });

  it("renders matching and mismatched sample peers on VerifyDemoPage", () => {
    render(<VerifyDemoPage />);
    expect(screen.getByRole("heading", { name: /Alice \(Matching Pair\)/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Bob \(Mismatched Pair\)/i })).toBeInTheDocument();
  });
});
