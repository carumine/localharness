import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@localharness/protocol";
import {
  DEFAULT_TAIL_REMINDER,
  REMINDER_REFRESH_GENERATIONS,
  placeReminder,
  withPlacedReminders,
  type PlacedReminder,
} from "../src/tailReminder.js";

describe("placed reminders", () => {
  const envelope = (text: string): ChatMessage => ({
    role: "user",
    content: `<host-policy-reminder>\n${text}\n</host-policy-reminder>`,
  });

  it("sends a new reminder at the tail without mutating canonical history", () => {
    const history: ChatMessage[] = [{ role: "user", content: "do the work" }];
    const placed: PlacedReminder[] = [];
    placeReminder(placed, "verify real outcomes", history.length, 1);
    const outbound = withPlacedReminders(history, placed);

    expect(history).toEqual([{ role: "user", content: "do the work" }]);
    expect(outbound.messages).toEqual([
      history[0],
      envelope("verify real outcomes"),
    ]);
    expect(outbound.reminders).toEqual([envelope("verify real outcomes")]);
  });

  it("returns an unmodified copy when the reminder is disabled", () => {
    const history: ChatMessage[] = [{ role: "system", content: "policy" }];
    const placed: PlacedReminder[] = [];
    placeReminder(placed, undefined, history.length, 1);
    const outbound = withPlacedReminders(history, placed);

    expect(outbound.messages).toEqual(history);
    expect(outbound.messages).not.toBe(history);
    expect(outbound.reminders).toEqual([]);
  });

  it("keeps each request a prefix of the next while the text is unchanged", () => {
    const history: ChatMessage[] = [{ role: "user", content: "go" }];
    const placed: PlacedReminder[] = [];
    placeReminder(placed, "plan", history.length, 1);
    const first = withPlacedReminders(history, placed).messages;

    history.push(
      { role: "assistant", content: "step" },
      { role: "user", content: "result" },
    );
    placeReminder(placed, "plan", history.length, 2);
    const second = withPlacedReminders(history, placed).messages;

    expect(second.slice(0, first.length)).toEqual(first);
    expect(second).toHaveLength(first.length + 2);
    expect(placed).toHaveLength(1);
  });

  it("issues a changed reminder at the tail and leaves the old one in place", () => {
    const history: ChatMessage[] = [{ role: "user", content: "go" }];
    const placed: PlacedReminder[] = [];
    placeReminder(placed, "revision 1", history.length, 1);
    const first = withPlacedReminders(history, placed).messages;

    history.push({ role: "assistant", content: "step" });
    placeReminder(placed, "revision 2", history.length, 2);
    const second = withPlacedReminders(history, placed).messages;

    expect(second.slice(0, first.length)).toEqual(first);
    expect(second.at(-1)).toEqual(envelope("revision 2"));
  });

  it("repeats an unchanged reminder once it gets old", () => {
    const placed: PlacedReminder[] = [];
    placeReminder(placed, "plan", 1, 1);
    placeReminder(placed, "plan", 2, REMINDER_REFRESH_GENERATIONS);
    expect(placed).toHaveLength(1);
    placeReminder(placed, "plan", 3, 1 + REMINDER_REFRESH_GENERATIONS);
    expect(placed.map((entry) => entry.index)).toEqual([1, 3]);
  });

  it("skips a reminder past the end of a temporarily shortened history", () => {
    const history: ChatMessage[] = [{ role: "user", content: "go" }];
    const outbound = withPlacedReminders(history, [
      { index: 5, text: "later", generation: 1 },
    ]);

    expect(outbound.messages).toEqual(history);
    expect(outbound.reminders).toEqual([]);
  });

  it("forbids future-action-only responses, and no longer talks about itself", () => {
    // "Do not acknowledge, summarize, or reply to this reminder" was removed:
    // a rule whose only subject is the rule itself spends
    // context teaching the model about host plumbing.
    expect(DEFAULT_TAIL_REMINDER).not.toContain("Do not acknowledge");
    expect(DEFAULT_TAIL_REMINDER).toContain("in that SAME response");
    expect(DEFAULT_TAIL_REMINDER).toContain("original task is complete");
    expect(DEFAULT_TAIL_REMINDER).toContain("never resubmit unchanged items");
    expect(DEFAULT_TAIL_REMINDER).toContain(
      "requested implementation already exists",
    );
    expect(DEFAULT_TAIL_REMINDER).toContain(
      "instead of printing or rehearsing the change",
    );
  });

  it("names the three file tools and leaves the choice to the model", () => {
    for (const tool of ["write_file", "edit_file", "delete_file"]) {
      expect(DEFAULT_TAIL_REMINDER).toContain(tool);
    }
    expect(DEFAULT_TAIL_REMINDER).toContain("whichever fits");
    expect(DEFAULT_TAIL_REMINDER).toContain("MUST go through a file tool");
  });

  it("does not name the tool the default catalog no longer offers", () => {
    expect(DEFAULT_TAIL_REMINDER).not.toContain("apply_patch");
    expect(DEFAULT_TAIL_REMINDER).toContain("independently valid edits");
    expect(DEFAULT_TAIL_REMINDER).not.toContain("*** Begin Patch");
    expect(DEFAULT_TAIL_REMINDER).not.toContain("*** End Patch");
  });
});
