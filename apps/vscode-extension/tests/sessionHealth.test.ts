import { describe, expect, it, vi } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { SessionHealthReporter } from "../src/chat/sessionHealth.js";

function event(value: Partial<TranscriptEvent>): TranscriptEvent {
  return {
    type: "turn_stopped",
    reason: "completed",
    detail: "done",
    seq: 7,
    timestamp: "2026-08-20T12:00:00.000Z",
    ...value,
  } as TranscriptEvent;
}

describe("SessionHealthReporter", () => {
  it("records only operational transcript metadata", () => {
    const lines: string[] = [];
    const reporter = new SessionHealthReporter(
      { appendLine: (line) => lines.push(line) },
      vi.fn(),
    );

    reporter.transcriptEvent(event({ detail: "SECRET PROMPT" }), "C:/chat.jsonl");

    expect(lines).toEqual([
      "[transcript] seq=7 type=turn_stopped reason=completed path=C:/chat.jsonl",
    ]);
    expect(lines.join("\n")).not.toContain("SECRET PROMPT");
  });

  it("reports persistence and delivery failures once per transcript", () => {
    const lines: string[] = [];
    const notify = vi.fn();
    const reporter = new SessionHealthReporter(
      { appendLine: (line) => lines.push(line) },
      notify,
    );

    reporter.persistenceFailure(new Error("disk full"), "C:/chat.jsonl");
    reporter.persistenceFailure(new Error("disk full again"), "C:/chat.jsonl");
    reporter.deliveryFailure("closed", "C:/chat.jsonl");
    reporter.deliveryFailure("closed again", "C:/chat.jsonl");

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("disk full");
    expect(lines[1]).toContain("message delivery failed");
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
