// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StickerBubble } from "./StickerBubble";

describe("StickerBubble", () => {
  afterEach(() => cleanup());

  it("renders known stickers as fixed 128x128 img with own/peer accessible labels", () => {
    const { rerender } = render(
      <StickerBubble stickerId="s01" isOwn peerDisplayName="Ben" timeLabel="10:43 PM" />,
    );
    const ownImg = screen.getByRole("img", { name: "Your sticker: Hello, 10:43 PM" });
    expect(ownImg).toHaveAttribute("width", "128");
    expect(ownImg).toHaveAttribute("height", "128");

    rerender(
      <StickerBubble stickerId="s12" isOwn={false} peerDisplayName="Ben" timeLabel="10:44 PM" />,
    );
    expect(
      screen.getByRole("img", { name: "Sticker from Ben: Secret, 10:44 PM" }),
    ).toBeInTheDocument();
  });

  it("shows 'Sticker not available' for unknown well-formed ids and prototype keys", () => {
    const { rerender } = render(
      <StickerBubble stickerId="s99" isOwn={false} peerDisplayName="Ben" />,
    );
    expect(screen.getByRole("img", { name: "Sticker not available" })).toHaveTextContent(
      "Sticker not available",
    );

    rerender(<StickerBubble stickerId="constructor" isOwn peerDisplayName="Ben" />);
    expect(screen.getByRole("img", { name: "Sticker not available" })).toHaveTextContent(
      "Sticker not available",
    );
  });
});
