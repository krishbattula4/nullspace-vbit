// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { Lightbox } from "./Lightbox";

function LightboxHarness() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      {open && (
        <Lightbox
          src="blob:test-photo"
          alt="Photo from Ann, 14:05"
          onClose={() => setOpen(false)}
          returnFocusRef={triggerRef}
        />
      )}
    </div>
  );
}

describe("Lightbox", () => {
  afterEach(cleanup);

  it("opens with alt text, traps focus, closes on Esc / close / backdrop, and restores focus", async () => {
    const user = userEvent.setup();
    render(<LightboxHarness />);

    const openBtn = screen.getByRole("button", { name: "Open" });
    openBtn.focus();
    await user.click(openBtn);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(screen.getByAltText("Photo from Ann, 14:05")).toBeInTheDocument();

    const closeBtn = screen.getByRole("button", { name: "Close photo" });
    expect(closeBtn).toHaveFocus();

    // Tab stays trapped inside the dialog
    await user.tab();
    expect(closeBtn).toHaveFocus();
    await user.tab({ shift: true });
    expect(closeBtn).toHaveFocus();

    // Esc closes and restores focus to trigger
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(openBtn).toHaveFocus();

    // Backdrop click closes and restores focus
    await user.click(openBtn);
    fireEvent.click(document.querySelector(".lightbox-backdrop")!);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(openBtn).toHaveFocus();

    // Close button closes and restores focus
    await user.click(openBtn);
    await user.click(screen.getByRole("button", { name: "Close photo" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(openBtn).toHaveFocus();
  });
});
