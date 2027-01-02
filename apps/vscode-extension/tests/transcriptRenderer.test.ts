// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { webviewHtml } from "../src/view/webviewHtml.js";

let renderer: InstanceType<typeof import("../src/webview/transcriptRenderer.js").TranscriptRenderer>;
let Renderer: typeof import("../src/webview/transcriptRenderer.js").TranscriptRenderer;

beforeAll(async () => {
  const parsed = new DOMParser().parseFromString(
    webviewHtml("test-nonce", "/workspace", "ask", "webview.js"),
    "text/html",
  );
  for (const script of parsed.querySelectorAll("script")) script.remove();
  document.head.replaceChildren(...[...parsed.head.childNodes].map((node) => document.importNode(node, true)));
  document.body.replaceChildren(...[...parsed.body.childNodes].map((node) => document.importNode(node, true)));
  vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage: vi.fn() }));
  ({ TranscriptRenderer: Renderer } = await import("../src/webview/transcriptRenderer.js"));
});

beforeEach(() => {
  document.getElementById("log")!.replaceChildren();
  renderer = new Renderer();
  renderer.reset();
});

function proposed(callId = "c1", name = "run_command", args: Record<string, unknown> = { command: "npm test" }): Record<string, unknown> {
  return { type: "tool_call_proposed", request: { callId, name, arguments: args } };
}

function finished(callId: string, outcome: Record<string, unknown>): Record<string, unknown> {
  return { type: "tool_call_finished", callId, outcome };
}

function chip(): HTMLElement {
  const value = document.querySelector<HTMLElement>("#log .chip");
  if (!value) throw new Error("tool chip was not rendered");
  return value;
}

function details(): HTMLDetailsElement {
  return chip().querySelector<HTMLDetailsElement>("details.command-details")!;
}

function summary(): HTMLElement {
  return details().querySelector("summary")!;
}

function title(): string {
  return chip().querySelector(".chip-label")!.textContent ?? "";
}

describe("tool action disclosures", () => {
  it("keeps a successful action to its title and puts the request, audit and output in the body", () => {
    renderer.onEvent(proposed());
    const initialTitle = title();
    expect(details().open).toBe(false);
    expect(summary().textContent).toBe(initialTitle);

    renderer.onToolProgress({ type: "process_output", id: "p1", stream: "stdout", text: "working" });
    expect(summary().textContent).toBe(initialTitle);
    expect(details().textContent).toContain("working");

    renderer.onEvent(finished("c1", {
      status: "succeeded",
      verification: { status: "success", details: "exit 0 observed", evidence: "raw evidence" },
      observations: [{ source: "stdout", message: "12 passed" }],
      changedPaths: [],
    }));
    expect(summary().textContent).toBe(initialTitle);
    expect(details().open).toBe(false);
    expect(details().textContent).toContain("npm test");
    expect(details().textContent).toContain("exit 0 observed");
    expect(details().textContent).toContain("raw evidence");
    expect(details().textContent).toContain("12 passed");

    summary().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(details().open).toBe(true);
    summary().dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(details().open).toBe(false);
  });

  it("marks a failure in words without putting the full error in the closed title", () => {
    renderer.onEvent(proposed("c2", "edit_file", { path: "src/a.ts", old_string: "a", new_string: "b" }));
    const initialTitle = title();
    renderer.onEvent(finished("c2", {
      status: "failed",
      error: { code: "EXIT_NONZERO", message: "first line\nsecond line", details: { exitCode: 2 } },
      observations: [{ source: "stderr", message: "full output" }],
      changedPaths: [],
    }));
    expect(summary().textContent).toBe(`${initialTitle} · failed`);
    expect(summary().textContent).not.toContain("second line");
    expect(details().open).toBe(false);
    expect(details().textContent).toContain("first line\nsecond line");
    expect(details().textContent).toContain("full output");
    expect(details().textContent).toContain("exitCode");
  });

  it("keeps a policy denial distinct from an ordinary failure", () => {
    renderer.onEvent(proposed());
    const initialTitle = title();
    renderer.onEvent({ type: "tool_call_policy", callId: "c1", decision: { ruling: "denied", reason: "not allowed" } });
    renderer.onEvent(finished("c1", {
      status: "failed",
      error: { code: "POLICY_DENIED", message: "not allowed" },
      observations: [],
      changedPaths: [],
    }));
    expect(summary().textContent).toBe(`${initialTitle} · denied`);
    expect(chip().classList.contains("denied")).toBe(true);
    expect(details().textContent).toContain("not allowed");
  });

  it("uses undone and cancelled words for the two cancellation outcomes", () => {
    renderer.onEvent(proposed("c3", "edit_file", { path: "a.ts" }));
    const firstTitle = title();
    renderer.onEvent(finished("c3", { status: "cancelled", error: { code: "USER_UNDONE", message: "undone" }, observations: [], changedPaths: [] }));
    expect(summary().textContent).toBe(`${firstTitle} · undone`);

    renderer.onEvent(proposed("c4", "edit_file", { path: "b.ts" }));
    const cards = document.querySelectorAll("#log .chip");
    const second = cards.item(1) as HTMLElement;
    const secondTitle = second.querySelector(".chip-label")!.textContent ?? "";
    renderer.onEvent(finished("c4", { status: "cancelled", error: { code: "CANCELLED", message: "stopped" }, observations: [], changedPaths: [] }));
    expect(second.querySelector("summary")?.textContent).toBe(`${secondTitle} · cancelled`);
  });

  it("puts an unasked warning in a real detail row and leaves approval cards outside it", () => {
    renderer.onEvent(proposed());
    renderer.onApprovalRequested({ approvalId: "c1", callId: "c1", tool: "run_command", detail: "Command: npm test" });
    const approval = chip().querySelector(".review");
    expect(approval).not.toBeNull();
    expect(details().contains(approval)).toBe(false);

    renderer.onEvent({
      type: "tool_call_policy",
      callId: "c1",
      decision: { ruling: "allowed", reason: 'approved by "Approve for me" in this chat, not asked' },
    });
    expect(details().querySelector(".io-text.unasked")?.textContent).toBe("ran without asking — Allow");
    expect(details().open).toBe(false);
  });

  it("associates clean and failed LSP results with the last modification", () => {
    renderer.onEvent(proposed("edit-1", "edit_file", { path: "src/a.ts" }));
    renderer.onEvent(finished("edit-1", { status: "succeeded", verification: { status: "success", details: "written" }, observations: [], changedPaths: [{ path: "src/a.ts" }] }));
    renderer.onEvent({
      type: "change_diagnostics",
      callId: "edit-1",
      status: "clean",
      detail: "no new error diagnostics in 1 file(s)",
      diagnostics: [],
      files: ["src/a.ts"],
      maxAttempts: 2,
    });
    expect(details().textContent).toContain("LSP: no new error diagnostics in 1 file(s)");
    expect(document.querySelector("#log .note")?.textContent ?? "").not.toContain("no new error diagnostics");

    renderer.onEvent({
      type: "change_diagnostics",
      callId: "edit-1",
      status: "errors",
      detail: "new errors",
      diagnostics: [{ file: "src/a.ts", message: "broken", severity: "error", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }],
      files: ["src/a.ts"],
      attempt: 1,
      maxAttempts: 2,
    });
    expect(details().textContent).toContain("src/a.ts:1:1 broken");
    expect(document.querySelector("#log .banner")?.textContent).toContain("LSP found 1 new error(s)");
  });

  it("keeps the old diagnostics note when there is no modification", () => {
    renderer.onEvent({
      type: "change_diagnostics",
      callId: "unknown",
      status: "skipped",
      detail: "not run",
      diagnostics: [],
      files: [],
      maxAttempts: 1,
    });
    expect(document.querySelector("#log .note")?.textContent).toContain("LSP not run: not run");
  });

  it("draws a reopened chat with every action closed, even after the old view was open", () => {
    const events = [
      proposed(),
      finished("c1", { status: "succeeded", verification: { status: "success", details: "exit 0" }, observations: [], changedPaths: [] }),
    ];
    for (const event of events) renderer.onEvent(event);
    details().open = true;
    renderer.reset();
    for (const event of events) renderer.onEvent(event);
    expect(details().open).toBe(false);
    expect(summary().textContent).toBe(title());
  });
});
