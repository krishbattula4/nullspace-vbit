// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isNudgeSnoozed,
  nudgeStorageKey,
  readNudgeSnoozeUntil,
  SNOOZE_1_DAY_MS,
  SNOOZE_7_DAYS_MS,
  snoozeNudge,
} from "./nudgeStore";

describe("nudgeStore", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("builds per-user per-conversation keys under nullspace.nudge.<userId>.<conversationId>", () => {
    expect(nudgeStorageKey("user-1", "conv-a")).toBe("nullspace.nudge.user-1.conv-a");
    expect(nudgeStorageKey("user-2", "conv-a")).toBe("nullspace.nudge.user-2.conv-a");
  });

  it("snoozes for 1 day and expires at exact boundary using injectable clock", () => {
    let nowMs = 1_700_000_000_000;
    const clock = () => nowMs;

    expect(isNudgeSnoozed("u1", "c1", clock)).toBe(false);
    const until = snoozeNudge("u1", "c1", SNOOZE_1_DAY_MS, clock);
    expect(until).toBe(nowMs + SNOOZE_1_DAY_MS);
    expect(localStorage.getItem("nullspace.nudge.u1.c1")).toBe(String(until));

    nowMs += SNOOZE_1_DAY_MS - 1;
    expect(isNudgeSnoozed("u1", "c1", clock)).toBe(true);

    nowMs += 1;
    expect(isNudgeSnoozed("u1", "c1", clock)).toBe(false);
  });

  it("snoozes for 7 days and expires at exact boundary using injectable clock", () => {
    let nowMs = 1_700_000_000_000;
    const clock = () => nowMs;

    const until = snoozeNudge("u1", "c1", SNOOZE_7_DAYS_MS, clock);
    expect(until).toBe(nowMs + SNOOZE_7_DAYS_MS);

    nowMs += SNOOZE_7_DAYS_MS - 1;
    expect(isNudgeSnoozed("u1", "c1", clock)).toBe(true);

    nowMs += 1;
    expect(isNudgeSnoozed("u1", "c1", clock)).toBe(false);
  });

  it("keeps conversations and users strictly independent", () => {
    const clock = () => 1_700_000_000_000;
    snoozeNudge("u1", "c1", SNOOZE_1_DAY_MS, clock);

    expect(isNudgeSnoozed("u1", "c1", clock)).toBe(true);
    expect(isNudgeSnoozed("u1", "c2", clock)).toBe(false);
    expect(isNudgeSnoozed("u2", "c1", clock)).toBe(false);
  });

  it("ignores malformed, empty, negative, or non-finite stored values", () => {
    for (const bad of ["", "   ", "not-a-number", "-100", "0", "Infinity", "NaN"]) {
      localStorage.setItem("nullspace.nudge.u1.c1", bad);
      expect(readNudgeSnoozeUntil("u1", "c1")).toBeNull();
      expect(isNudgeSnoozed("u1", "c1", () => 1000)).toBe(false);
    }
  });

  it("does not throw when localStorage getItem or setItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    expect(readNudgeSnoozeUntil("u1", "c1")).toBeNull();
    expect(isNudgeSnoozed("u1", "c1", () => 1000)).toBe(false);
    expect(snoozeNudge("u1", "c1", SNOOZE_1_DAY_MS, () => 1000)).toBeNull();
  });
});
