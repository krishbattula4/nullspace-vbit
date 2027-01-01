// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeMessagePayload } from "../crypto/messagePayload";
import type { VersionRecord } from "../store/messageStore";
import { EditHistoryPopover } from "./EditHistoryPopover";
import { EDIT_UNDISPLAYABLE_VERSION_TEXT, formatEditError } from "./messageEditUtils";

function Harness({
  messageId = "msg-1",
  latestVersionNo = 2,
  isOwn = true,
  getVersions,
  initialOpen = false,
}: {
  messageId?: string;
  latestVersionNo?: number;
  isOwn?: boolean;
  getVersions: (id: string) => Promise<VersionRecord[]>;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <div>
      <button type="button">Outside button</button>
      <EditHistoryPopover
        messageId={messageId}
        latestVersionNo={latestVersionNo}
        isOwn={isOwn}
        isOpen={open}
        onToggle={() => setOpen((v) => !v)}
        onClose={() => setOpen(false)}
        getVersions={getVersions}
        now={() => new Date("2026-12-16T12:00:00.000Z")}
      />
    </div>
  );
}

describe("EditHistoryPopover", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads versions from IndexedDB ONLY when opened, never calls fetch, and never logs message text", async () => {
    const user = userEvent.setup();
    const secret = "TOP_SECRET_HISTORY_TEXT";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const logSpy = vi.spyOn(console, "log");
    const warnSpy = vi.spyOn(console, "warn");
    const errorSpy = vi.spyOn(console, "error");

    const getVersions = vi.fn(async () => [
      {
        messageId: "msg-1",
        versionNo: 1,
        plaintext: encodeMessagePayload({ type: "TEXT", text: `${secret} v1` }),
        action: "CREATE" as const,
        createdAt: "2026-12-16T10:00:00.000Z",
      },
      {
        messageId: "msg-1",
        versionNo: 2,
        plaintext: encodeMessagePayload({ type: "TEXT", text: `${secret} v2` }),
        action: "EDIT" as const,
        createdAt: "2026-12-16T10:05:00.000Z",
      },
    ]);

    render(<Harness latestVersionNo={2} getVersions={getVersions} />);

    expect(screen.getByRole("button", { name: "edited (v2)" })).toBeInTheDocument();
    expect(getVersions).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "edited (v2)" }));

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Edit history" })).toBeInTheDocument();
    });
    expect(getVersions).toHaveBeenCalledTimes(1);
    expect(getVersions).toHaveBeenCalledWith("msg-1");
    expect(fetchSpy).not.toHaveBeenCalled();

    for (const spy of [logSpy, warnSpy, errorSpy]) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
    }

    expect(screen.getByText(`${secret} v2`)).toBeInTheDocument();
    expect(screen.getByText(`${secret} v1`)).toBeInTheDocument();
  });

  it("orders versions strictly newest-first by version_no even when timestamps are out of order, and marks current", async () => {
    const user = userEvent.setup();
    const getVersions = vi.fn(async () => [
      {
        messageId: "msg-1",
        versionNo: 1,
        plaintext: encodeMessagePayload({ type: "TEXT", text: "Original (later clock)" }),
        action: "CREATE" as const,
        createdAt: "2026-12-16T11:50:00.000Z",
      },
      {
        messageId: "msg-1",
        versionNo: 3,
        plaintext: encodeMessagePayload({ type: "TEXT", text: "Newest (earlier clock)" }),
        action: "EDIT" as const,
        createdAt: "2026-12-16T11:10:00.000Z",
      },
      {
        messageId: "msg-1",
        versionNo: 2,
        plaintext: encodeMessagePayload({ type: "TEXT", text: "Middle" }),
        action: "EDIT" as const,
        createdAt: "2026-12-16T11:30:00.000Z",
      },
    ]);

    render(<Harness latestVersionNo={3} isOwn={false} getVersions={getVersions} />);
    await user.click(screen.getByRole("button", { name: "edited (v3)" }));

    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("v3");
    expect(items[0]).toHaveTextContent("Current");
    expect(items[0]).toHaveAttribute("aria-current", "true");
    expect(items[0]).toHaveTextContent("Newest (earlier clock)");

    expect(items[1]).toHaveTextContent("v2");
    expect(items[1]).not.toHaveAttribute("aria-current");
    expect(items[1]).toHaveTextContent("Middle");

    expect(items[2]).toHaveTextContent("v1");
    expect(items[2]).toHaveTextContent("Original (later clock)");
  });

  it("shows placeholder for missing version numbers and undecryptable/empty versions", async () => {
    const user = userEvent.setup();
    const getVersions = vi.fn(async () => [
      {
        messageId: "msg-1",
        versionNo: 1,
        plaintext: "",
        action: "CREATE" as const,
        createdAt: "2026-12-16T10:00:00.000Z",
      },
      // version 2 is intentionally missing
      {
        messageId: "msg-1",
        versionNo: 3,
        plaintext: "not-valid-json{{{",
        action: "EDIT" as const,
        createdAt: "2026-12-16T10:02:00.000Z",
      },
      {
        messageId: "msg-1",
        versionNo: 4,
        plaintext: encodeMessagePayload({ type: "TEXT", text: "Latest ok" }),
        action: "EDIT" as const,
        createdAt: "2026-12-16T10:03:00.000Z",
      },
    ]);

    render(<Harness latestVersionNo={4} getVersions={getVersions} />);
    await user.click(screen.getByRole("button", { name: "edited (v4)" }));

    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("v4");
    expect(items[0]).toHaveTextContent("Latest ok");
    expect(items[1]).toHaveTextContent("v3");
    expect(items[1]).toHaveTextContent(EDIT_UNDISPLAYABLE_VERSION_TEXT);
    expect(items[2]).toHaveTextContent("v2");
    expect(items[2]).toHaveTextContent(EDIT_UNDISPLAYABLE_VERSION_TEXT);
    expect(items[3]).toHaveTextContent("v1");
    expect(items[3]).toHaveTextContent(EDIT_UNDISPLAYABLE_VERSION_TEXT);
  });

  it("renders plain text only without executing or interpreting HTML", async () => {
    const user = userEvent.setup();
    const htmlText = "<script>alert(1)</script><b>bold</b>";
    const getVersions = vi.fn(async () => [
      {
        messageId: "msg-1",
        versionNo: 1,
        plaintext: encodeMessagePayload({ type: "TEXT", text: "safe" }),
        action: "CREATE" as const,
        createdAt: "2026-12-16T10:00:00.000Z",
      },
      {
        messageId: "msg-1",
        versionNo: 2,
        plaintext: encodeMessagePayload({ type: "TEXT", text: htmlText }),
        action: "EDIT" as const,
        createdAt: "2026-12-16T10:01:00.000Z",
      },
    ]);

    render(<Harness latestVersionNo={2} getVersions={getVersions} />);
    await user.click(screen.getByRole("button", { name: "edited (v2)" }));

    const dialog = await screen.findByRole("dialog", { name: "Edit history" });
    expect(dialog).toHaveTextContent(htmlText);
    expect(dialog.querySelector("script")).toBeNull();
    expect(dialog.querySelector("b")).toBeNull();
  });

  it("moves focus to close button on open, returns focus to 'edited' on Esc and close click, and makes long list keyboard-scrollable", async () => {
    const user = userEvent.setup();
    const twelveVersions = Array.from({ length: 12 }, (_, idx) => ({
      messageId: "msg-1",
      versionNo: idx + 1,
      plaintext: encodeMessagePayload({ type: "TEXT", text: `Version number ${idx + 1}` }),
      action: idx === 0 ? ("CREATE" as const) : ("EDIT" as const),
      createdAt: `2026-12-16T10:${String(idx).padStart(2, "0")}:00.000Z`,
    }));
    const getVersions = vi.fn(async () => twelveVersions);

    render(<Harness latestVersionNo={12} getVersions={getVersions} />);
    const trigger = screen.getByRole("button", { name: "edited (v12)" });

    // Open -> focus moves immediately to the close button
    await user.click(trigger);
    expect(await screen.findByRole("dialog", { name: "Edit history" })).toBeInTheDocument();
    const closeBtn = screen.getByRole("button", { name: "Close edit history" });
    expect(closeBtn).toHaveFocus();

    // Long list is keyboard-focusable and scrollable
    const list = await screen.findByRole("list", { name: "Message versions" });
    expect(list).toHaveAttribute("tabindex", "0");
    list.focus();
    expect(list).toHaveFocus();
    list.scrollTop = 120;
    expect(list.scrollTop).toBe(120);

    // Esc closes and returns focus to "edited (v12)"
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Reopen -> close button click closes and returns focus to "edited (v12)"
    await user.click(trigger);
    const closeBtn2 = await screen.findByRole("button", { name: "Close edit history" });
    expect(closeBtn2).toHaveFocus();
    await user.click(closeBtn2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Outside click closes and returns focus to trigger
    await user.click(trigger);
    expect(await screen.findByRole("dialog", { name: "Edit history" })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("provides a friendly sentence for every edit refusal reason", () => {
    const codes = [
      ["rate_limited", undefined],
      ["forbidden", "only the sender may edit"],
      ["forbidden", "cannot edit a deleted message"],
      ["forbidden", "cannot edit a retracted message"],
      ["message_not_found", undefined],
      ["invalid_frame", undefined],
      ["internal_error", undefined],
      ["not_found", undefined],
      ["imported", undefined],
      ["not_sender", undefined],
      ["not_confirmed", undefined],
      ["deleted", undefined],
      ["retracted", undefined],
      ["not_text", undefined],
      ["empty", undefined],
      ["edit_pending", undefined],
      ["not_saved", undefined],
      ["offline", undefined],
      ["identity_changed", undefined],
      ["missing_local_keys", undefined],
      ["invalid_payload", undefined],
      ["already_read", undefined],
      ["not_read", undefined],
      ["send_failed", undefined],
    ] as const;

    for (const [code, detail] of codes) {
      const msg = formatEditError(code, detail);
      expect(msg.length).toBeGreaterThan(10);
      expect(msg).not.toContain("_");
    }
    expect(formatEditError("not_saved")).toBe("This edit wasn't saved. You can try again.");
  });
});
