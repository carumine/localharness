import { describe, expect, it } from "vitest";
import {
  continuationLabel,
  mentionLine,
  ModelReasoningPanel,
  renderDiff,
  renderEvent,
  renderGenerationMetrics,
  renderSessionBanner,
  renderToolOutcome,
  renderTurnFooter,
} from "../src/terminal/renderer.js";
import { artifactObservationMessage, type GenerationMetrics, type ToolOutcome, type TranscriptEvent } from "@localharness/protocol";

function sink(): { lines: string[]; write(text: string): void } {
  const lines: string[] = [];
  return {
    write(text: string) {
      lines.push(text);
    },
    lines,
  };
}

describe("continuationLabel", () => {
  it("malformed_tool_call", () => {
    expect(continuationLabel("malformed_tool_call")).toBe("invalid tool call, retrying");
  });
  it("degenerate_output", () => {
    expect(continuationLabel("degenerate_output")).toBe("repetitive generation discarded, retrying");
  });
  it("inspection_progress", () => {
    expect(continuationLabel("inspection_progress")).toBe(
      "verifying the changes",
    );
  });
  it("post_edit_review", () => {
    expect(continuationLabel("post_edit_review")).toBe("final review of the changes");
  });
  it("unknown reason falls back to generic label", () => {
    expect(continuationLabel("some_reason")).toBe("turn resumed (some_reason)");
  });
});

describe("mentionLine", () => {
  it("attached mcp resource", () => {
    expect(mentionLine({ kind: "mcp", label: "server:res" }, true)).toBe(
      "  + Context  MCP server:res\n",
    );
  });
  it("attached image", () => {
    expect(mentionLine({ kind: "image", label: "photo.jpg" }, true)).toBe(
      "  + Context  image photo.jpg\n",
    );
  });
  it("attached file", () => {
    expect(mentionLine({ kind: "file", label: "src/a.ts" }, true)).toBe(
      "  + Context  src/a.ts\n",
    );
  });
  it("skipped with reason", () => {
    expect(mentionLine({ kind: "file", label: "src/b.ts", reason: "not found" }, false)).toBe(
      "  ! Skipped  src/b.ts · not found\n",
    );
  });
  it("skipped without reason", () => {
    expect(mentionLine({ kind: "file", label: "src/c.ts" }, false)).toBe(
      "  ! Skipped  src/c.ts\n",
    );
  });
});

describe("renderToolOutcome succeeded", () => {
  it("stays silent in compact mode and keeps the old line in verbose mode", () => {
    const out = sink();
    const outcome: ToolOutcome = {
      status: "succeeded",
      observations: [{ timestamp: "2026-01-01T00:00:00.000Z", message: "ok", source: "stdout" }],
      changedPaths: [],
      verification: { status: "success", details: "file written" },
    };
    renderToolOutcome(outcome, out);
    expect(out.lines).toEqual([]);

    const verbose = sink();
    renderToolOutcome(outcome, verbose, { verbose: true });
    expect(verbose.lines[0]).toContain("✓");
    expect(verbose.lines[0]).toContain("file written");
  });

  it("includes byte cost only in verbose mode", () => {
    const out = sink();
    const outcome: ToolOutcome = {
      status: "succeeded",
      observations: [{ timestamp: "2026-01-01T00:00:00.000Z", message: "x".repeat(2000), source: "stdout" }],
      changedPaths: [],
      verification: { status: "success", details: "ok" },
    };
    renderToolOutcome(outcome, out);
    expect(out.lines).toEqual([]);

    const verbose = sink();
    renderToolOutcome(outcome, verbose, { verbose: true });
    expect(verbose.lines[0]).toContain("· 2,0 KB");
  });

  it("hides raw observations in compact mode", () => {
    const out = sink();
    const outcome: ToolOutcome = {
      status: "succeeded",
      observations: [
        { timestamp: "2026-01-01T00:00:00.000Z", message: "private file body", source: "stdout" },
      ],
      changedPaths: [],
      verification: { status: "success", details: "ok" },
    };
    renderToolOutcome(outcome, out);
    expect(out.lines.join("")).not.toContain("private file body");
  });

  it("excludes system observations from output excerpt", () => {
    const out = sink();
    const outcome: ToolOutcome = {
      status: "succeeded",
      observations: [
        { timestamp: "2026-01-01T00:00:00.000Z", message: "user output", source: "stdout" },
        { timestamp: "2026-01-01T00:00:00.000Z", message: "system note", source: "system" },
      ],
      changedPaths: [],
      verification: { status: "success", details: "ok" },
    };
    renderToolOutcome(outcome, out, { verbose: true });
    const excerpt = out.lines[1]!;
    expect(excerpt).toContain("user output");
    expect(excerpt).not.toContain("system note");
  });
});

describe("renderToolOutcome failed/cancelled", () => {
  it("prints status red with error code and message", () => {
    const out = sink();
    const outcome: ToolOutcome = {
      status: "failed",
      observations: [],
      changedPaths: [],
      error: { code: "ENOENT", message: "file not found" },
    };
    renderToolOutcome(outcome, out);
    const line = out.lines[0]!;
    expect(line).toContain("✕");
    expect(line).toContain("ENOENT: file not found");
  });

  it("cancelled outcome uses red colour", () => {
    const out = sink();
    const outcome: ToolOutcome = {
      status: "cancelled",
      observations: [],
      changedPaths: [],
      error: { code: "CANCELLED", message: "user stopped" },
    };
    renderToolOutcome(outcome, out);
    const line = out.lines[0]!;
    expect(line).toContain("■");
  });
});

describe("renderGenerationMetrics", () => {
  it("prints ctx tokens with context size percentage", () => {
    const out = sink();
    const metrics: GenerationMetrics = { promptTokens: 1000, contextSize: 32768 };
    renderGenerationMetrics(metrics, out);
    expect(out.lines[0]).toContain("ctx 1000/32768 (3%)");
  });

  it("prints tokens per second", () => {
    const out = sink();
    const metrics: GenerationMetrics = { tokensPerSecond: 45.5 };
    renderGenerationMetrics(metrics, out);
    expect(out.lines[0]).toContain("45.5 tok/s");
  });

  it("prints prompt and completion token counts", () => {
    const out = sink();
    const metrics: GenerationMetrics = { promptTokens: 1000, completionTokens: 500 };
    renderGenerationMetrics(metrics, out);
    expect(out.lines[0]).toContain("1000→500 tok");
  });

  it("prints elapsed time", () => {
    const out = sink();
    const metrics: GenerationMetrics = { elapsedMs: 2500 };
    renderGenerationMetrics(metrics, out);
    expect(out.lines[0]).toContain("2.5s");
  });

  it("prints all parts joined with em dash", () => {
    const out = sink();
    const metrics: GenerationMetrics = {
      promptTokens: 1000,
      completionTokens: 500,
      tokensPerSecond: 50,
      elapsedMs: 1000,
    };
    renderGenerationMetrics(metrics, out);
    expect(out.lines[0]).toContain("ctx 1000");
    expect(out.lines[0]).toContain("50.0 tok/s");
    expect(out.lines[0]).toContain("1000→500 tok");
    expect(out.lines[0]).toContain("1.0s");
  });

  it("prints nothing when all fields are undefined", () => {
    const out = sink();
    const metrics: GenerationMetrics = {};
    renderGenerationMetrics(metrics, out);
    expect(out.lines.length).toBe(0);
  });
});

describe("renderEvent", () => {
  it("renders tool_call_proposed with tool name and summary", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "tool_call_proposed",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      request: { name: "read_file", arguments: { path: "src/a.ts" } },
    };
    renderEvent(event, out);
    expect(out.lines[0]).toContain("›");
    expect(out.lines[0]).toContain("read_file");
  });

  it("renders turn_continuation with label and attempt", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "turn_continuation",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      reason: "post_edit_review",
      attempt: 3,
      message: "continue",
    };
    renderEvent(event, out);
    expect(out.lines[0]).toContain("↻ final review of the changes · attempt 3");
  });

  it("hides generation_metrics in compact mode", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "generation_metrics",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      metrics: { promptTokens: 100, completionTokens: 50 },
    };
    renderEvent(event, out);
    expect(out.lines).toEqual([]);
  });

  it("renders generation_metrics in verbose mode", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "generation_metrics",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      metrics: { promptTokens: 100, completionTokens: 50 },
    };
    renderEvent(event, out, { verbose: true });
    expect(out.lines[0]).toContain("100→50 tok");
  });

  it("keeps a successful finish silent unless verbose is requested", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "tool_call_finished",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      callId: "call_1",
      outcome: {
        status: "succeeded",
        observations: [],
        changedPaths: [],
        verification: { status: "success", details: "ok" },
      },
    };
    renderEvent(event, out);
    expect(out.lines).toEqual([]);

    const verbose = sink();
    renderEvent(event, verbose, { verbose: true });
    expect(verbose.lines[0]).toContain("✓ ok");
  });

  it("does not render turn_stopped when reason is completed", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "turn_stopped",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      reason: "completed",
      detail: "done",
    };
    renderEvent(event, out);
    expect(out.lines.length).toBe(0);
  });

  it("renders turn_stopped when reason is not completed", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "turn_stopped",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      reason: "cancelled",
      detail: "user stop",
    };
    renderEvent(event, out);
    expect(out.lines[0]).toContain("turn stopped (cancelled) · user stop");
  });

  it("still renders a legacy budget_cost stop", () => {
    const out = sink();
    const event: TranscriptEvent = {
      type: "turn_stopped",
      seq: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      reason: "budget_cost",
      detail: "legacy transcript",
    };
    renderEvent(event, out);
    expect(out.lines[0]).toContain("turn stopped (budget_cost) · legacy transcript");
  });

  it("renders the result of a workspace undo", () => {
    const out = sink();
    renderEvent(
      {
        type: "workspace_undo",
        seq: 1,
        timestamp: "2026-01-01T00:00:00.000Z",
        status: "restored",
        commit: "0123456789abcdef",
        paths: ["src/a.ts"],
        detail: "annullata modifica 0123456 · src/a.ts",
      },
      out,
    );
    expect(out.lines.join("")).toContain("annullata modifica 0123456");
  });

  it("renders the history entries a chat wrote", () => {
    const out = sink();
    renderEvent(
      {
        type: "history_entries",
        seq: 1,
        timestamp: "2026-01-01T00:00:00.000Z",
        trigger: "close",
        source: "model",
        destination: "local",
        entries: [
          { uid: "c:close:0", type: "session", title: "Change tried", text: "41.2 ops/s", category: "area/project", date: "2026-01-01T00:00:00.000Z" },
          { uid: "c:close:1", type: "measurement", title: "41.2 ops/s", text: "error 0.013", date: "2026-01-01T00:00:00.000Z" },
        ],
      },
      out,
    );
    const line = out.lines.join("");
    expect(line).toContain("history · 2 entries from the model · kept in this transcript · area/project · Change tried");
  });
});

describe("change_diagnostics presentation", () => {
  const event = (status: "clean" | "errors" | "skipped"): TranscriptEvent => ({
    type: "change_diagnostics",
    seq: 1,
    timestamp: "2026-01-01T00:00:00.000Z",
    callId: "call_1",
    status,
    files: ["src/a.ts"],
    diagnostics: status === "errors"
      ? [{ file: "src/a.ts", message: "broken", severity: "error", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]
      : [],
    detail: status === "clean" ? "no new error diagnostics in 1 file(s)" : "not run",
    attempt: 1,
    maxAttempts: 2,
  });

  it("shows only new errors in compact mode", () => {
    const clean = sink();
    renderEvent(event("clean"), clean);
    expect(clean.lines).toEqual([]);

    const errors = sink();
    renderEvent(event("errors"), errors);
    expect(errors.lines.join("")).toContain("not run");
  });

  it("keeps clean and skipped results in verbose mode", () => {
    const out = sink();
    renderEvent(event("clean"), out, { verbose: true });
    expect(out.lines.join("")).toContain("no new error diagnostics");
  });
});

describe("renderDiff", () => {
  it("renders every diff line and keeps the content intact without colours", () => {
    const out = sink();
    renderDiff("--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new", out);
    expect(out.lines.join("")).toContain("-old\n+new\n");
  });
});

describe("ModelReasoningPanel", () => {
  it("streams reasoning inside a distinct bounded panel", () => {
    const out = sink();
    const panel = new ModelReasoningPanel(out);

    panel.write("I check the files");
    panel.write(" first.\nThen I verify the tests.");
    panel.close();

    expect(out.lines.join("")).toBe(
      "\n╭─ Model reasoning\n│ I check the files first.\n│ Then I verify the tests.\n╰─\n",
    );
  });

  it("does not render a placeholder without provider reasoning", () => {
    const out = sink();
    const panel = new ModelReasoningPanel(out);

    panel.close();

    expect(out.lines).toEqual([]);
  });
});

describe("compact layout", () => {
  it("renders a bounded startup card and a single warning summary", () => {
    const out = sink();
    renderSessionBanner(
      {
        workspace: "demo",
        profile: "local",
        location: "local",
        model: "qwen",
        contextSize: 32768,
        access: "file ask · shell ask",
        chats: 3,
        storage: "1.2 MB",
        connected: true,
        unavailableServices: 1,
        details: ["C:/very/long/private/path"],
      },
      out,
    );
    const rendered = out.lines.join("");
    expect(rendered).toContain("LocalHarness");
    expect(rendered).toContain("Workspace");
    expect(rendered).toContain("AI-generated");
    expect(rendered).toContain("1 service unavailable");
    expect(rendered).not.toContain("private/path");
  });

  it("shows startup notices without verbose and only once in verbose", () => {
    const base = {
      workspace: "demo",
      profile: "local",
      location: "local",
      access: "file ask",
      chats: 0,
      storage: "0.0 MB",
      connected: true,
    };
    const notice = "Configuration: retired settings are ignored";
    const without = sink();
    renderSessionBanner(base, without);
    expect(without.lines.join("")).not.toContain(notice);

    const plain = sink();
    renderSessionBanner({ ...base, notices: [notice] }, plain);
    expect(plain.lines.join("")).toContain(notice);

    const verbose = sink();
    renderSessionBanner(
      { ...base, notices: [notice], details: ["config C:/config.yaml"] },
      verbose,
      { verbose: true },
    );
    const rendered = verbose.lines.join("");
    expect(rendered).toContain("config C:/config.yaml");
    expect(rendered.split(notice)).toHaveLength(2);
  });

  it("shows startup details only in verbose mode", () => {
    const out = sink();
    renderSessionBanner(
      {
        workspace: "demo",
        profile: "local",
        location: "local",
        access: "file ask",
        chats: 0,
        storage: "0.0 MB",
        connected: true,
        details: ["config C:/config.yaml"],
      },
      out,
      { verbose: true },
    );
    expect(out.lines.join("")).toContain("config C:/config.yaml");
  });

  it("renders the session cost once as a footer", () => {
    const out = sink();
    renderTurnFooter("session · 100 ctx · 1 turn", out);
    expect(out.lines.join("")).toContain("Session · 100 ctx · 1 turn");
  });
});

describe("renderEvent artifact line", () => {
  const artifact = {
    id: "0123456789ab",
    name: "bench",
    title: "Bench",
    kind: "svg" as const,
    version: 3,
    file: "2026-11-20/bench-0123456789ab.svg",
    publishedAt: "2026-11-20T10:00:00.000Z",
    sizeBytes: 10,
  };
  const finished = (message: string): TranscriptEvent => ({
    seq: 1,
    timestamp: "2026-11-20T10:00:00.000Z",
    type: "tool_call_finished",
    callId: "c1",
    outcome: {
      status: "succeeded",
      observations: [{ timestamp: "2026-11-20T10:00:00.000Z", source: "system", message }],
      changedPaths: [],
      verification: { status: "success", details: "ok" },
    },
  });

  it("prints one line with the version and where to open it", () => {
    const out = sink();
    renderEvent(finished(artifactObservationMessage(artifact)), out, {
      artifactLocation: () => "/home/user/.localharness/artifacts/2026-11-20/bench-0123456789ab.svg",
    });
    expect(out.lines.join("")).toContain(
      'artifact "Bench" v3 · svg → /home/user/.localharness/artifacts/2026-11-20/bench-0123456789ab.svg',
    );
  });

  it("falls back to the URL and prints nothing for other system lines", () => {
    const out = sink();
    renderEvent(finished(artifactObservationMessage({ ...artifact, url: "http://127.0.0.1:8087/a.svg" })), out);
    expect(out.lines.join("")).toContain("→ http://127.0.0.1:8087/a.svg");
    const quiet = sink();
    renderEvent(finished("anchor 1234"), quiet);
    expect(quiet.lines.join("")).not.toContain("artifact");
  });
});
