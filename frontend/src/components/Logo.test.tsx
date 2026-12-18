// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Logo } from "./Logo";

const EXPECTED_PATH =
  "M50 6a44 44 0 1 0 0 88a44 44 0 1 0 0-88ZM35 75L65 75L58 47A10 10 0 1 0 42 47Z";

describe("Logo", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders the keyhole SVG mark with exact viewBox, currentColor, evenodd path, and accessible name", () => {
    const { container } = render(<Logo size={64} />);
    const svg = screen.getByRole("img", { name: "Nullspace" });
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg).toHaveAttribute("viewBox", "0 0 100 100");
    expect(svg).toHaveAttribute("fill", "currentColor");
    expect(svg).toHaveAttribute("width", "64");
    expect(svg).toHaveAttribute("height", "64");

    const paths = container.querySelectorAll("path");
    expect(paths).toHaveLength(1);
    expect(paths[0]).toHaveAttribute("fill-rule", "evenodd");
    expect(paths[0]).toHaveAttribute("d", EXPECTED_PATH);
    expect(screen.queryByText("nullspace")).not.toBeInTheDocument();
  });

  it("renders the lowercase wordmark when showWordmark is true", () => {
    render(<Logo size={24} showWordmark />);
    expect(screen.getByRole("img", { name: "Nullspace" })).toBeInTheDocument();
    expect(screen.getByText("nullspace")).toBeInTheDocument();
  });
});
