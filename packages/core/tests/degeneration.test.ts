import { describe, expect, it } from "vitest";
import {
  DEFAULT_DETECTOR_CONFIG,
  DegenerateOutputError,
  RepetitionDetector,
  StreamLoopGuard,
} from "../src/degeneration.js";

/** Feed text in small chunks, as a token stream would, returning the first hit. */
function stream(detector: RepetitionDetector, text: string, chunk = 3) {
  for (let i = 0; i < text.length; i += chunk) {
    const hit = detector.feed(text.slice(i, i + chunk));
    if (hit) return hit;
  }
  return null;
}

// Shaped like a recorded Gemma incident: a long planning block repeated
// verbatim, prefixed by ordinary prose that must not trigger anything.
const LOOP_BLOCK =
  "Wait, I'll also check `src/main/java/com/example/reporting/api/dto/" +
  "InventoryReportDTO.java`. Actually, I'll check `InventoryDataResponseDTO.java`. " +
  "I'll start with `InventoryHeaderDTO.java`.\n\n";

describe("RepetitionDetector", () => {
  it("stays silent on ordinary prose with natural word repetition", () => {
    const detector = new RepetitionDetector();
    const prose =
      "The service reads the detail JSON, maps the header fields, and then " +
      "renders the report. The header contains the contract, the CIG and the " +
      "CUP; the rows contain the amounts. ";
    expect(stream(detector, prose.repeat(3))).toBeNull();
  });

  it("stays silent on a short separator line", () => {
    const detector = new RepetitionDetector();
    expect(stream(detector, `Results\n${"=".repeat(120)}\nDone.`)).toBeNull();
  });

  it("catches a long planning block repeated verbatim", () => {
    const detector = new RepetitionDetector();
    const hit = stream(detector, `Let me look at the DTOs. ${LOOP_BLOCK.repeat(8)}`);
    expect(hit).not.toBeNull();
    expect(hit!.repeats).toBeGreaterThanOrEqual(DEFAULT_DETECTOR_CONFIG.minRepeats);
    expect(LOOP_BLOCK.repeat(2)).toContain(hit!.sample);
  });

  it("catches the loop regardless of how deltas slice the block", () => {
    for (const chunk of [1, 7, 64]) {
      const detector = new RepetitionDetector();
      expect(
        stream(detector, LOOP_BLOCK.repeat(8), chunk),
        `chunk size ${chunk}`,
      ).not.toBeNull();
    }
  });

  it("catches short-period runs only past the span threshold", () => {
    const belowSpan = new RepetitionDetector();
    expect(
      stream(belowSpan, "0, ".repeat(DEFAULT_DETECTOR_CONFIG.minSpanChars / 6)),
    ).toBeNull();

    const overSpan = new RepetitionDetector();
    const hit = stream(overSpan, "0, ".repeat(DEFAULT_DETECTOR_CONFIG.minSpanChars));
    expect(hit).not.toBeNull();
    expect(hit!.span).toBeGreaterThanOrEqual(DEFAULT_DETECTOR_CONFIG.minSpanChars);
  });

  it("still detects a loop that starts after a long healthy prefix", () => {
    const detector = new RepetitionDetector();
    const healthyLine = (i: number) =>
      `line ${i}: mapped field display_name from inventory payload\n`;
    let healthy = "";
    for (let i = 0; healthy.length < DEFAULT_DETECTOR_CONFIG.maxTailChars * 2; i++) {
      healthy += healthyLine(i);
    }
    expect(stream(detector, healthy)).toBeNull();
    expect(stream(detector, LOOP_BLOCK.repeat(8))).not.toBeNull();
  });

  it("does not treat one frequently repeated line as a retry cycle", () => {
    const detector = new RepetitionDetector();
    const log = Array.from(
      { length: 30 },
      (_, index) =>
        `request ${index}: connection remains healthy and this status line is intentionally regular`,
    ).join("\n");
    expect(stream(detector, log)).toBeNull();
  });

  // The corpus the per-channel thresholds must be calibrated on is made of
  // these tails, so the property that matters is not "a tail was stored" but
  // "replaying the tail reproduces the verdict". Without it a sweep over
  // thresholds would be measuring an artefact of the capture.
  it("captures an inspected window that reproduces the verdict on replay", () => {
    const detector = new RepetitionDetector();
    const hit = stream(detector, `${"An honest prefix that repeats nothing. "}${LOOP_BLOCK.repeat(6)}`);
    expect(hit).not.toBeNull();
    expect(hit!.tail.length).toBeLessThanOrEqual(DEFAULT_DETECTOR_CONFIG.maxTailChars);
    expect(hit!.tail).toContain(hit!.sample);

    const replayed = new RepetitionDetector().feed(hit!.tail);
    expect(replayed).toMatchObject({ kind: hit!.kind, period: hit!.period });
  });

  it("rejects thresholds that could not possibly detect anything", () => {
    expect(() => new RepetitionDetector({ minRepeats: 1 })).toThrow();
    expect(() => new RepetitionDetector({ maxTailChars: 100 })).toThrow();
  });
});

describe("DegenerateOutputError", () => {
  it("carries the evidence and a bounded human-readable sample", () => {
    const error = new DegenerateOutputError({
      period: 250,
      repeats: 12,
      span: 3000,
      sample: "x".repeat(250),
      tail: "x".repeat(3000),
    });
    expect(error.name).toBe("DegenerateOutputError");
    expect(error.message).toContain("repeated 12 times");
    expect(error.message.length).toBeLessThan(250);
    // The window is evidence for the archive, not text for a user or a log
    // line: it travels on the hit and must stay out of the message.
    expect(error.message).not.toContain("x".repeat(300));
  });
});

describe("StreamLoopGuard tool arguments", () => {
  it("aborts a tool argument that repeats one large method dozens of times", () => {
    const guard = new StreamLoopGuard();
    const method =
      "public ResponseEntity<Void> deleteInventoryRecord(Integer id) {\n" +
      "  var entity = service.findById(id.longValue());\n" +
      "  service.archiveRecord(entity.getId());\n" +
      "  return new ResponseEntity<>(HttpStatus.NO_CONTENT);\n" +
      "}\n";

    for (const chunk of method.repeat(30).match(/.{1,37}/gs) ?? []) {
      guard.feed("tool_arguments", chunk);
      if (guard.extendSignal().aborted) break;
    }
    expect(guard.extendSignal().aborted).toBe(true);
    expect(guard.unmask(new Error("transport aborted"))).toBeInstanceOf(
      DegenerateOutputError,
    );
  });

  it("keeps a moderately repetitive but valid patch below the conservative threshold", () => {
    const guard = new StreamLoopGuard();
    const row = '+  expect(result.status).toBe("ready");\n';
    guard.feed("tool_arguments", row.repeat(7));
    expect(guard.extendSignal().aborted).toBe(false);
  });
});
