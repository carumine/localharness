import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@localharness/protocol";
import {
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
});
