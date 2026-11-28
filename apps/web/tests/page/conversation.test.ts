// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPage, settle, snapshot, stubHost } from "./harness.js";

/**
 * The conversation log in a real DOM, driven the way the host drives it: by
 * bootstrap snapshots and stream messages. Each of these was a defect first,
 * and each used to be pinned by searching the page's source for a line of
 * code; these run the code instead.
 */

let host: typeof import("../../src/page/conversation/hostEvents.js");
let dom: typeof import("../../src/page/core/dom.js");

beforeAll(async () => {
  loadPage();
  host = await import("../../src/page/conversation/hostEvents.js");
  dom = await import("../../src/page/core/dom.js");
});

beforeEach(() => {
  stubHost({ "GET /api/chats": { body: { chats: [], currentId: "current.jsonl" } } });
  host.renderBootstrapFromSnapshot(snapshot());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const turns = (role: "user" | "assistant") => dom.log.querySelectorAll(`.turn.${role}`);
const userMessage = (text: string) => ({ type: "user_message", text, seq: 1, timestamp: "2026-09-26T10:00:00Z" });

describe("the welcome panel", () => {
  it("is shown exactly when the log holds no conversation", () => {
    expect(dom.welcome.hidden).toBe(false);
    host.renderBootstrapFromSnapshot(snapshot({ events: [userMessage("hello")] }));
    expect(dom.welcome.hidden).toBe(true);
    // A new chat after a conversation used to open onto an empty column that
    // only a reload could fix.
    host.renderBootstrapFromSnapshot(snapshot());
    expect(dom.welcome.hidden).toBe(false);
  });

  it("stays the same element in the log, so its suggestions keep their listeners", () => {
    const panel = dom.welcome;
    host.handleHostMessage({ type: "event", event: userMessage("hi") });
    expect(dom.welcome.hidden).toBe(true);
    expect(panel.isConnected).toBe(true);
    host.renderBootstrapFromSnapshot(snapshot());
    expect(dom.log.firstElementChild).toBe(panel);
  });
});

describe("one rendering path", () => {
  it("draws a conversation once, however many bootstraps restate it", () => {
    const state = snapshot({ events: [userMessage("one"), { type: "assistant_text", text: "two" }] });
    host.renderBootstrapFromSnapshot(state);
    host.renderBootstrapFromSnapshot(state);
    expect(turns("user")).toHaveLength(1);
    expect(turns("assistant")).toHaveLength(1);
    expect(dom.log.querySelector(".turn.assistant .markdown")?.textContent).toBe("two");
  });
});

describe("a turn as it streams", () => {
  it("keeps the live metric row under the answer it measures", async () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "generation_started", contextSize: 32_768 });
    host.handleHostMessage({ type: "delta", text: "Hello **there**" });
    await settle();
    const body = dom.log.querySelector(".turn.assistant .turn-body")!;
    const children = [...body.children].map((child) => child.className);
    const answer = children.indexOf("message-content markdown");
    const metrics = children.indexOf("metric-row");
    expect(answer).toBeGreaterThan(-1);
    expect(metrics).toBeGreaterThan(answer);
    expect(children.at(-1)).toBe("message-actions");
    expect(body.querySelector("strong")?.textContent).toBe("there");
  });

  it("shows the answer's actions only once the turn is whole", async () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "delta", text: "Partial" });
    await settle();
    const actions = dom.log.querySelector<HTMLElement>(".turn.assistant .message-actions")!;
    expect(actions.hidden).toBe(true);
    host.handleHostMessage({ type: "turn_done" });
    expect(actions.hidden).toBe(false);
  });

  it("folds the reasoning away with how long it took", async () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "reasoning_delta", text: "thinking…" });
    await settle();
    const thought = dom.log.querySelector<HTMLDetailsElement>("details.thought")!;
    expect(thought.classList.contains("live")).toBe(true);
    host.handleHostMessage({ type: "delta", text: "Answer" });
    expect(thought.classList.contains("live")).toBe(false);
    expect(thought.querySelector(".thought-label")?.textContent).toMatch(/\d/);
  });
});

describe("recorded reasoning", () => {
  const reasoning = (text: string) => ({ type: "assistant_reasoning", generation: 1, text, originalBytes: text.length, truncated: false, redactions: 0 });

  it("is drawn closed in a reopened chat, where nothing streamed", () => {
    host.renderBootstrapFromSnapshot(snapshot({
      events: [userMessage("why?"), reasoning("Because the test says so."), { type: "assistant_text", text: "Because." }],
    }));
    const thought = dom.log.querySelector<HTMLDetailsElement>(".turn.assistant details.thought")!;
    expect(thought.open).toBe(false);
    expect(thought.querySelector(".thought-label")!.textContent).toBe("Reasoning");
    expect(thought.querySelector("div")!.textContent).toBe("Because the test says so.");
  });

  it("is not drawn a second time after it streamed live", async () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "generation_started", contextSize: 32_768 });
    host.handleHostMessage({ type: "reasoning_delta", text: "Because the test says so." });
    await settle();
    host.handleHostMessage({ type: "event", event: reasoning("Because the test says so.") });
    host.handleHostMessage({ type: "event", event: { type: "assistant_text", text: "Because." } });
    expect(dom.log.querySelectorAll("details.thought")).toHaveLength(1);
    // The next generation that did not stream still shows its record.
    host.handleHostMessage({ type: "generation_started", contextSize: 32_768 });
    host.handleHostMessage({ type: "event", event: reasoning("Second thought.") });
    expect(dom.log.querySelectorAll("details.thought")).toHaveLength(2);
  });
});

describe("tool cards and live output", () => {
  const request = { callId: "c1", name: "run_command", arguments: { command: "npm test" } };

  it("renders the host's tickers on the running call and drops them when it ends", () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "event", event: { type: "tool_call_proposed", request } });
    host.handleHostMessage({ type: "event", event: { type: "tool_call_started", callId: "c1" } });
    host.handleHostMessage({ type: "process_output", stream: "stdout", text: "12 passed" });
    const card = dom.log.querySelector(".tool-card")!;
    expect(card.classList.contains("running")).toBe(true);
    expect(card.querySelector(".tool-ticker")?.textContent).toBe("stdout · 12 passed");

    host.handleHostMessage({ type: "mcp_progress", server: "docs", tool: "index", progress: 3, total: 9 });
    expect(card.querySelector(".tool-ticker")?.textContent).toBe("docs · index · 3/9");

    host.handleHostMessage({
      type: "event",
      event: { type: "tool_call_finished", callId: "c1", outcome: { status: "succeeded", verification: { details: "exit 0" } } },
    });
    expect(card.querySelector(".tool-ticker")).toBeNull();
    expect(card.classList.contains("success")).toBe(true);
    expect(card.querySelector("pre")?.textContent).toContain("exit 0");
  });

  it("colours a card only by the host's own outcome", () => {
    host.handleHostMessage({ type: "event", event: { type: "tool_call_proposed", request } });
    host.handleHostMessage({ type: "event", event: { type: "tool_call_policy", callId: "c1", decision: { ruling: "denied" } } });
    const card = dom.log.querySelector(".tool-card")!;
    expect(card.classList.contains("denied")).toBe(true);
    expect(card.classList.contains("success")).toBe(false);
    host.handleHostMessage({
      type: "event",
      event: { type: "tool_call_finished", callId: "c1", outcome: { status: "failed", error: { code: "POLICY_DENIED", message: "no" } } },
    });
    expect(card.classList.contains("failed")).toBe(true);
    expect(card.classList.contains("success")).toBe(false);
  });

  it("offers a verified file for download, and nothing a model merely named", () => {
    host.handleHostMessage({ type: "event", event: { type: "tool_call_proposed", request: { callId: "c2", name: "edit_file", arguments: {} } } });
    host.handleHostMessage({
      type: "event",
      event: {
        type: "tool_call_finished",
        callId: "c2",
        outcome: {
          status: "succeeded",
          changedPaths: [
            { path: "report.md", expectedKind: "file", operation: "add" },
            { path: "gone.md", expectedKind: "file", operation: "delete" },
          ],
        },
      },
    });
    const links = [...dom.log.querySelectorAll<HTMLAnchorElement>(".artifact-links a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/api/artifacts/report.md"]);
  });

  it("sends an approval as a message and leaves the decision to the host", async () => {
    const fake = stubHost({ "POST /api/decisions/d1": { body: { resolved: true } } });
    host.handleHostMessage({ type: "event", event: { type: "tool_call_proposed", request } });
    host.handleHostMessage({ type: "decision_requested", decision: { id: "d1", kind: "tool", tool: "run_command", callId: "c1" } });
    const card = dom.log.querySelector(".tool-card .decision-card")!;
    const buttons = [...card.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons).toHaveLength(3);
    buttons[1]!.click();
    await settle();
    expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/decisions/d1", body: { decision: "allow_once" } });
    // The card stays until the host says the decision is resolved.
    expect(card.isConnected).toBe(true);
    host.handleHostMessage({ type: "decision_resolved", id: "d1" });
    expect(card.isConnected).toBe(false);
  });

  it("shows a consultation preview in full, with send-once and no consent for the chat", async () => {
    const fake = stubHost({ "POST /api/decisions/p1": { body: { resolved: true } } });
    const detail = `Recipient: Anthropic\n${"x".repeat(5_000)}\nEND-OF-BODY`;
    host.handleHostMessage({
      type: "decision_requested",
      decision: { id: "p1", kind: "consult", detail, sha256: "ab".repeat(32), bytes: 5_123 },
    });
    const card = dom.log.querySelector(".decision-card.consult-preview")!;
    expect(card.querySelector("strong")!.textContent).toContain("ab".repeat(32));
    expect(card.querySelector("strong")!.textContent).toContain("5123");
    // Nothing shortened: the whole preview is in the card.
    expect(card.querySelector("pre")!.textContent).toBe(detail);
    const buttons = [...card.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons).toHaveLength(2);
    buttons[1]!.click();
    await settle();
    expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/decisions/p1", body: { decision: "allow_once" } });
  });
});

describe("compaction and handoff", () => {
  const handoff = (fields: Record<string, unknown>) => ({
    type: "context_handoff",
    seq: 2,
    timestamp: "2026-09-26T10:01:00Z",
    usedTokens: 6000,
    contextSize: 8192,
    removedMessages: 12,
    ...fields,
  });

  it("leaves a line in the conversation, after a reload too", () => {
    host.renderBootstrapFromSnapshot(
      snapshot({
        events: [
          userMessage("one"),
          handoff({ reason: "manual", style: "compact", keptMessages: [{}, {}], restoredFiles: ["a.ts"] }),
        ],
      }),
    );
    const lines = dom.log.querySelectorAll(".event-note.context-handoff");
    expect(lines).toHaveLength(1);
    const text = lines[0]!.textContent ?? "";
    expect(text.startsWith("Conversation compacted on request at ")).toBe(true);
    expect(text).toContain("12 messages summarized, 2 kept, 1 files reloaded");
    expect(text).not.toContain("fresh context");
  });

  it("says a handoff started a fresh context, and when the model left no note", () => {
    host.handleHostMessage({ type: "event", event: handoff({ reason: "context_pressure", style: "handoff", noteSource: "host" }) });
    const text = dom.log.querySelector(".event-note.context-handoff")?.textContent ?? "";
    expect(text.startsWith("Context handed off at ")).toBe(true);
    expect(text).toContain(", fresh context started (no note from the model, host facts only)");
  });
});

describe("no configuration file", () => {
  it("says so on the welcome panel, with the path, and only then", () => {
    host.renderBootstrapFromSnapshot(snapshot({ missingConfig: "/home/u/.localharness/config.yaml" }));
    expect(dom.welcomeConfig.hidden).toBe(false);
    expect(dom.welcomeConfig.textContent).toContain("/home/u/.localharness/config.yaml");
    host.renderBootstrapFromSnapshot(snapshot());
    expect(dom.welcomeConfig.hidden).toBe(true);
  });
});
