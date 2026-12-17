// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Avatar } from "./Avatar";

describe("Avatar", () => {
  afterEach(() => {
    cleanup();
  });

  it("derives initials from multi-word, single-word, username fallback, and empty names", () => {
    const { rerender } = render(<Avatar seed="u1" displayName="Alice Demo" />);
    expect(screen.getByRole("img", { name: "Alice Demo avatar" })).toHaveTextContent("AD");

    rerender(<Avatar seed="u2" displayName="Mary Jane Watson" />);
    expect(screen.getByRole("img", { name: "Mary Jane Watson avatar" })).toHaveTextContent("MW");

    rerender(<Avatar seed="u3" displayName="bob" />);
    expect(screen.getByRole("img", { name: "bob avatar" })).toHaveTextContent("BO");

    rerender(<Avatar seed="u4" displayName="  " username="carol" />);
    expect(screen.getByRole("img", { name: "carol avatar" })).toHaveTextContent("CA");

    rerender(<Avatar seed="u5" displayName="   " />);
    expect(screen.getByRole("img", { name: "User avatar" })).toHaveTextContent("?");
  });

  it("assigns deterministic colours for the same seed", () => {
    render(
      <>
        <Avatar seed="user-123" displayName="Alice" />
        <Avatar seed="user-123" displayName="Alice Renamed" />
      </>,
    );

    const first = screen.getByRole("img", { name: "Alice avatar" });
    const second = screen.getByRole("img", { name: "Alice Renamed avatar" });

    expect(first.style.backgroundColor).toBeTruthy();
    expect(first.style.backgroundColor).toBe(second.style.backgroundColor);
    expect(first.style.color).toBe(second.style.color);
  });

  it("supports sm, md, lg sizes and decorative mode", () => {
    const { rerender } = render(
      <Avatar seed="user-alice" displayName="Alice Demo" size="lg" />,
    );

    const img = screen.getByRole("img", { name: "Alice Demo avatar" });
    expect(img).toHaveClass("avatar", "avatar-lg");

    rerender(<Avatar seed="user-alice" displayName="Alice Demo" size="sm" />);
    expect(screen.getByRole("img", { name: "Alice Demo avatar" })).toHaveClass("avatar-sm");

    rerender(<Avatar seed="user-alice" displayName="Alice Demo" size="md" decorative />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });
});
