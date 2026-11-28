// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPage, snapshot, stubHost } from "./harness.js";

/**
 * The sidebar's Artifacts list, driven the way the host drives the page:
 * bootstrap snapshots and stream events, nothing else.
 */

let host: typeof import("../../src/page/conversation/hostEvents.js");

beforeAll(async () => {
  loadPage();
  host = await import("../../src/page/conversation/hostEvents.js");
});

beforeEach(() => {
  stubHost({ "GET /api/chats": { body: { chats: [], currentId: "current.jsonl" } } });
  host.renderBootstrapFromSnapshot(snapshot());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const panel = () => document.getElementById("artifactsPanel")!;
const rows = () => [...document.querySelectorAll<HTMLElement>("#artifactsList .artifact-link")];

function publish(callId: string, version: number, id: string, extra: Record<string, unknown> = {}, tool = "artifact_publish") {
  const timestamp = `2026-11-20T10:0${version}:00.000Z`;
  const artifact = {
    id,
    name: "artifacts-bench",
    title: "Bench GPU",
    kind: "html",
    version,
    file: `2026-11-20/bench-gpu-${id}.html`,
    publishedAt: timestamp,
    sizeBytes: 10,
    ...extra,
  };
  return [
    { type: "tool_call_proposed", seq: 1, timestamp, request: { callId, name: tool, arguments: {} } },
    {
      type: "tool_call_finished",
      seq: 2,
      timestamp,
      callId,
      outcome: {
        status: "succeeded",
        changedPaths: [],
        verification: { status: "success", details: "ok" },
        observations: [{ timestamp, source: "system", message: `artifact_published ${JSON.stringify(artifact)}` }],
      },
    },
  ];
}

describe("the Artifacts list", () => {
  it("stays hidden until an artifact_publish succeeds, and ignores other tools", () => {
    expect(panel().hidden).toBe(true);
    for (const event of publish("c0", 1, "aaaaaaaaaaaa", {}, "run_command")) host.handleHostMessage({ type: "event", event });
    expect(panel().hidden).toBe(true);
  });

  it("lists the latest version from a bootstrap and opens it in a new tab", () => {
    host.renderBootstrapFromSnapshot(
      snapshot({
        events: [
          ...publish("c1", 1, "bbbbbbbbbbbb", { url: "http://100.64.0.7:8087/2026-11-20/bench-gpu-bbbbbbbbbbbb.html" }),
          ...publish("c2", 2, "cccccccccccc", { url: "http://100.64.0.7:8087/2026-11-20/bench-gpu-cccccccccccc.html" }),
        ],
      }),
    );
    expect(panel().hidden).toBe(false);
    expect(rows()).toHaveLength(1);
    const link = rows()[0] as HTMLAnchorElement;
    expect(link.tagName).toBe("A");
    expect(link.href).toBe("http://100.64.0.7:8087/2026-11-20/bench-gpu-cccccccccccc.html");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    expect(link.textContent).toContain("Bench GPU");
    expect(link.textContent).toContain("v2 · html");
  });

  it("adds a streamed publish, says why one without address cannot open, and empties with the chat", () => {
    for (const event of publish("c3", 1, "dddddddddddd", { name: "notes", title: "Notes", kind: "markdown", file: "2026-11-20/notes-dddddddddddd.md" })) {
      host.handleHostMessage({ type: "event", event });
    }
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.tagName).toBe("DIV");
    expect(rows()[0]!.classList.contains("unavailable")).toBe(true);
    expect(rows()[0]!.title).toMatch(/artifacts\.serverHost/);
    host.renderBootstrapFromSnapshot(snapshot());
    expect(panel().hidden).toBe(true);
    expect(rows()).toHaveLength(0);
  });
});
