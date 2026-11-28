// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type HostCall, loadPage, settle, stubHost } from "./harness.js";

/**
 * The «Other devices» section: the copies of chats running on other machines,
 * watched from this hub and never steered from it.
 *
 * The host drives it exactly as it drives the live conversation — a list, a
 * snapshot, and batches on the event stream — and the pane is only ever the
 * sum of what it was told.
 */

let mirror: typeof import("../../src/page/chrome/otherDevices.js");
let host: typeof import("../../src/page/conversation/hostEvents.js");

beforeAll(async () => {
  loadPage();
  stubHost({ "GET /api/mirror": { body: { chats: [] } } });
  mirror = await import("../../src/page/chrome/otherDevices.js");
  host = await import("../../src/page/conversation/hostEvents.js");
  mirror.wireOtherDevices();
  await settle();
});

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.getElementById("mirrorDialog")!.close();
});

const panel = () => document.getElementById("mirrorsPanel")!;
const rows = () => [...document.querySelectorAll<HTMLElement>("#mirrorsList .mirror-item")];
const log = () => document.getElementById("mirrorLog")!;
const dialog = () => document.getElementById("mirrorDialog") as HTMLDialogElement;

function chat(id: string, overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id,
    host: "laptop",
    workspace: "/home/user/work/app",
    profile: "local-model",
    title: "Rewrite the module",
    stored: 2,
    bytes: 1200,
    startedAt: "2026-11-23T09:00:00.000Z",
    lastSeenAt: new Date().toISOString(),
    full: false,
    live: true,
    ...overrides,
  };
}

const SNAPSHOT_EVENTS = [
  { type: "user_message", text: "Rewrite the module" },
  { type: "tool_call_proposed", request: { callId: "c1", name: "read_file", arguments: { path: "a.ts" } } },
  { type: "tool_call_finished", callId: "c1", outcome: { status: "succeeded" } },
  { type: "assistant_text", text: "Done, **two** lines." },
];

/** Serve one copy with its snapshot, and return the recorded calls. */
function serveCopies(
  chats: Record<string, any>[],
  events = SNAPSHOT_EVENTS,
  extra: Record<string, any> = {},
): { calls: HostCall[] } {
  const routes: Record<string, any> = { "GET /api/mirror": { body: { chats } } };
  for (const chat of chats) {
    routes[`GET /api/mirror/${chat.id}/events`] = { body: { chat, events } };
  }
  return stubHost({ ...routes, ...extra });
}

async function openFirstRow(): Promise<void> {
  rows()[0]!.click();
  await settle();
}

const sendForm = () => document.getElementById("mirrorSendForm") as HTMLFormElement;
const sendInput = () => document.getElementById("mirrorInput") as HTMLTextAreaElement;
const sendState = () => document.getElementById("mirrorSendState")!;

/** Press Enter in the mailbox, with or without Shift. */
function pressEnter(withShift = false): void {
  sendInput().dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", shiftKey: withShift, bubbles: true, cancelable: true }),
  );
}

describe("the mirrored chats of other machines", () => {
  it("leaves the section away on a hub that mirrors nothing", async () => {
    stubHost(); // no /api/mirror route at all, like a host without --mirror-token-file
    await mirror.refreshMirrors();
    expect(panel().hidden).toBe(true);
    expect(rows()).toHaveLength(0);
  });

  it("lists each copy with the machine it runs on and whether it is still talking", async () => {
    serveCopies([
      chat("laptop-abc"),
      chat("desktop-xyz", { host: "desktop", title: "", live: false, lastSeenAt: "2026-11-22T09:00:00.000Z" }),
    ]);
    await mirror.refreshMirrors();
    expect(panel().hidden).toBe(false);
    expect(rows()).toHaveLength(2);
    const [first, second] = rows();
    expect(first!.querySelector(".mirror-badge")!.textContent).toBe("laptop");
    expect(first!.querySelector(".mirror-title")!.textContent).toBe("Rewrite the module");
    expect(first!.querySelector(".mirror-dot")!.className).toContain("live");
    expect(second!.querySelector(".mirror-badge")!.textContent).toBe("desktop");
    expect(second!.querySelector(".mirror-dot")!.className).not.toContain("live");
    // A copy with no user message yet is titled like one, not by its id.
    expect(second!.querySelector(".mirror-title")!.textContent).toBe("Untitled chat");
    expect(second!.querySelector(".mirror-when")!.textContent).toContain("last heard");
  });

  it("opens a copy read-only: its messages, its answer, and the tool it ran", async () => {
    serveCopies([chat("laptop-abc")]);
    await mirror.refreshMirrors();
    await openFirstRow();
    expect(dialog().open).toBe(true);
    expect(document.getElementById("mirrorDialogTitle")!.textContent).toBe("laptop");
    const meta = document.getElementById("mirrorMeta")!.textContent ?? "";
    expect(meta).toContain("/home/user/work/app");
    expect(meta).toContain("local-model");
    expect(log().querySelector(".mirror-msg.user .mirror-who")!.textContent).toBe("laptop");
    expect(log().querySelector(".mirror-msg.user")!.textContent).toContain("Rewrite the module");
    expect(log().querySelector(".mirror-tool .mirror-tool-name")!.textContent).toBe("read_file");
    expect(log().querySelector(".mirror-tool")!.textContent).toContain("a.ts");
    // The result updates the card it belongs to instead of opening a second one.
    expect(log().querySelectorAll(".mirror-tool")).toHaveLength(1);
    expect(log().querySelector(".mirror-tool")!.textContent).toContain("✓");
    expect(log().querySelector(".mirror-msg:not(.user) .markdown")!.textContent).toContain("Done,");
    expect(log().querySelector(".mirror-msg:not(.user) .markdown strong")!.textContent).toBe("two");
  });

  // The owner recorded the reasoning (`transcripts.reasoning: true`) and
  // the copy showed none of it.
  it("shows the recorded reasoning as a closed block, cut to its start and end", async () => {
    const long = `START ${"a".repeat(9_000)} END`;
    serveCopies([chat("laptop-abc")], [
      { type: "user_message", text: "Rewrite the module" },
      { type: "assistant_reasoning", generation: 1, text: "I should read a.ts first.", originalBytes: 25, truncated: false, redactions: 0 },
      { type: "assistant_reasoning", generation: 2, text: long, originalBytes: 70_000, truncated: true, redactions: 0 },
      { type: "assistant_text", text: "Done." },
    ]);
    await mirror.refreshMirrors();
    await openFirstRow();
    const blocks = [...log().querySelectorAll<HTMLDetailsElement>("details.thought")];
    expect(blocks).toHaveLength(2);
    expect(blocks.every((block) => !block.open)).toBe(true);
    expect(blocks[0]!.querySelector("summary")!.textContent).toBe("Reasoning");
    expect(blocks[0]!.querySelector("div")!.textContent).toBe("I should read a.ts first.");
    const cut = blocks[1]!.querySelector("div")!.textContent ?? "";
    expect(cut.startsWith("START")).toBe(true);
    expect(cut).toContain("END");
    expect(cut).toMatch(/characters not shown/);
    expect(cut).toContain("cut when it was recorded");
    expect(cut.length).toBeLessThan(6_300);
    // Opened on a click, like any details block.
    blocks[0]!.querySelector("summary")!.click();
    expect(blocks[0]!.open).toBe(true);
  });

  it("has nothing in it that could steer the chat it shows", async () => {
    serveCopies([chat("laptop-abc")]); // no acceptsInput: this owner takes no text
    await mirror.refreshMirrors();
    await openFirstRow();
    const box = dialog();
    // The mailbox is there in the markup and shut: the owner is not offering one.
    expect(sendForm().hidden).toBe(true);
    // Nothing else is a control of a chat: not this host's composer, not its stop
    // button, not an approval card. The only buttons are closing and leaving a note.
    expect(box.querySelector("#prompt, #send, #stop, .decision")).toBeNull();
    expect([...box.querySelectorAll("button")].map((button) => button.id).sort()).toEqual([
      "closeMirror",
      "mirrorSend",
    ]);
    box.querySelector("#closeMirror")!.click();
    expect(box.open).toBe(false);
  });

  it("appends a batch that continues the copy, in order", async () => {
    serveCopies([chat("laptop-abc")]);
    await mirror.refreshMirrors();
    await openFirstRow();
    const before = log().childElementCount;
    host.handleHostMessage({
      type: "mirror_batch",
      id: "laptop-abc",
      from: SNAPSHOT_EVENTS.length,
      events: [{ type: "user_message", text: "And now?" }],
    });
    expect(log().childElementCount).toBe(before + 1);
    expect(log().lastElementChild!.textContent).toContain("And now?");
  });

  it("re-reads the whole copy when a batch does not continue it", async () => {
    const { calls } = serveCopies([chat("laptop-abc")]);
    await mirror.refreshMirrors();
    await openFirstRow();
    const readsBefore = calls.filter((call) => call.path === "/api/mirror/laptop-abc/events").length;
    // Only the gap is timed: the snapshot above was read with real timers, so
    // the re-read is the one the debounce has to release.
    vi.useFakeTimers();
    host.handleHostMessage({
      type: "mirror_batch",
      id: "laptop-abc",
      from: 99,
      events: [{ type: "user_message", text: "lost" }],
    });
    // Nothing is patched in at the wrong place, however tempting the text looks.
    expect(log().textContent).not.toContain("lost");
    await vi.advanceTimersByTimeAsync(300);
    expect(calls.filter((call) => call.path === "/api/mirror/laptop-abc/events").length).toBe(readsBefore + 1);
  });

  it("ignores the batches of a copy it is not showing", async () => {
    serveCopies([chat("laptop-abc")]);
    await mirror.refreshMirrors();
    await openFirstRow();
    const before = log().childElementCount;
    host.handleHostMessage({
      type: "mirror_batch",
      id: "another-copy",
      from: 0,
      events: [{ type: "user_message", text: "not mine" }],
    });
    expect(log().childElementCount).toBe(before);
  });

  it("says so when the copy being read stops being on the hub", async () => {
    serveCopies([chat("laptop-abc")]);
    await mirror.refreshMirrors();
    await openFirstRow();
    host.handleHostMessage({ type: "mirror_chats", chats: [] });
    expect(panel().hidden).toBe(true);
    expect(log().querySelector(".mirror-note")!.textContent).toContain("no longer on this hub");
    // And a late batch for it cannot write into the pane any more.
    const before = log().childElementCount;
    host.handleHostMessage({
      type: "mirror_batch",
      id: "laptop-abc",
      from: 2,
      events: [{ type: "user_message", text: "too late" }],
    });
    expect(log().childElementCount).toBe(before);
  });
});

/**
 * The one thing the pane may send: text, into the owner's mailbox.
 *
 * What the tests hold to is that the box is the owner's decision and not the
 * viewer's — it appears only while the owner offers it — and that a message the
 * hub did not take is still the viewer's, word for word.
 */
describe("the mailbox a viewer leaves for the owner", () => {
  const INPUT_ROUTE = "POST /api/mirror/laptop-abc/input";
  const TAKING = { acceptsInput: true };

  it("opens only while the owner is taking text, and keeps the draft when it closes", async () => {
    serveCopies([chat("laptop-abc", TAKING)]);
    await mirror.refreshMirrors();
    await openFirstRow();
    expect(sendForm().hidden).toBe(false);
    sendInput().value = "hold on";
    // The owner turns /remote input off: the box goes away with the offer.
    host.handleHostMessage({ type: "mirror_chats", chats: [chat("laptop-abc", { acceptsInput: false })] });
    expect(sendForm().hidden).toBe(true);
    expect(sendInput().value).toBe("hold on");
  });

  it("leaves the message on Enter and clears the box once the hub has it", async () => {
    const { calls } = serveCopies([chat("laptop-abc", TAKING)], SNAPSHOT_EVENTS, {
      [INPUT_ROUTE]: { status: 202, body: { accepted: true, pending: 1 } },
    });
    await mirror.refreshMirrors();
    await openFirstRow();
    sendInput().value = "stop at function 3";
    pressEnter();
    await settle();
    const post = calls.find((call) => call.method === "POST");
    expect(post?.path).toBe("/api/mirror/laptop-abc/input");
    expect(post?.body).toEqual({ text: "stop at function 3" });
    expect(sendInput().value).toBe("");
    expect(sendState().textContent).toContain("Left on the hub");
    expect(sendState().className).toContain("ok");
    // The line under the title counts it before the hub even restates the list.
    expect(document.getElementById("mirrorMeta")!.textContent).toContain("1 waiting");
  });

  it("writes a newline on Shift+Enter instead of sending", async () => {
    const { calls } = serveCopies([chat("laptop-abc", TAKING)], SNAPSHOT_EVENTS, {
      [INPUT_ROUTE]: { status: 202, body: { accepted: true, pending: 1 } },
    });
    await mirror.refreshMirrors();
    await openFirstRow();
    sendInput().value = "first line";
    pressEnter(true);
    await settle();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
    expect(sendInput().value).toBe("first line");
  });

  it("sends once when the key is hammered, and never an empty box", async () => {
    const { calls } = serveCopies([chat("laptop-abc", TAKING)], SNAPSHOT_EVENTS, {
      [INPUT_ROUTE]: { status: 202, body: { accepted: true, pending: 1 } },
    });
    await mirror.refreshMirrors();
    await openFirstRow();
    pressEnter(); // nothing typed: nothing to leave
    sendInput().value = "only once";
    sendForm().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    pressEnter(); // a second press while the first is still in flight
    await settle();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("says the owner stopped taking text when the hub refuses it, and keeps the words", async () => {
    serveCopies([chat("laptop-abc", TAKING)], SNAPSHOT_EVENTS, {
      [INPUT_ROUTE]: { status: 409, body: { error: "no input", code: "input_refused" } },
    });
    await mirror.refreshMirrors();
    await openFirstRow();
    sendInput().value = "still there?";
    pressEnter();
    await settle();
    expect(sendState().textContent).toContain("/remote input off");
    expect(sendState().className).toContain("error");
    expect(sendInput().value).toBe("still there?");
  });

  it("keeps the message when the owner has not read the ones already waiting", async () => {
    serveCopies([chat("laptop-abc", TAKING)], SNAPSHOT_EVENTS, {
      [INPUT_ROUTE]: { status: 429, body: { error: "full", code: "queue_full" } },
    });
    await mirror.refreshMirrors();
    await openFirstRow();
    sendInput().value = "third";
    pressEnter();
    await settle();
    expect(sendState().textContent).toContain("has not read");
    expect(sendInput().value).toBe("third");
  });

  it("counts on the row and under the title what the owner has not picked up", async () => {
    serveCopies([chat("laptop-abc", { ...TAKING, pending: 2 })]);
    await mirror.refreshMirrors();
    expect(rows()[0]!.querySelector(".mirror-pending")!.textContent).toBe("2 waiting");
    await openFirstRow();
    expect(document.getElementById("mirrorMeta")!.textContent).toContain("2 waiting");
  });

  it("starts from an empty box on another copy, so a note cannot reach the wrong machine", async () => {
    serveCopies(
      [chat("laptop-abc", TAKING), chat("desktop-xyz", { host: "desktop", ...TAKING })],
      SNAPSHOT_EVENTS,
      { [INPUT_ROUTE]: { status: 202, body: { accepted: true, pending: 1 } } },
    );
    await mirror.refreshMirrors();
    await openFirstRow();
    sendInput().value = "for the laptop";
    // The same copy read again — a gap, a reset — is not a new conversation.
    rows()[0]!.click();
    await settle();
    expect(sendInput().value).toBe("for the laptop");
    rows()[1]!.click();
    await settle();
    expect(sendInput().value).toBe("");
    expect(sendForm().hidden).toBe(false);
  });
});

/**
 * The routes the pane actually calls, held against the hub's real ones: the hub
 * serves the list at `/api/mirror` and a copy at `/api/mirror/<id>/events`, and
 * nothing at `/api/mirror/<id>` but the owner's DELETE.
 */
describe("the routes the pane reads", () => {
  it("opens a copy from /events, the only path the hub serves it on", async () => {
    const copy = chat("laptop-abc");
    // A host shaped like the real one: the bare chat path is not a viewer route
    // (405), so a pane that asked there would never open.
    const { calls } = stubHost({
      "GET /api/mirror": { body: { chats: [copy] } },
      "GET /api/mirror/laptop-abc": { status: 405, body: { error: "method not allowed" } },
      "GET /api/mirror/laptop-abc/events": { body: { chat: copy, events: SNAPSHOT_EVENTS } },
    });
    await mirror.refreshMirrors();
    await openFirstRow();
    expect(dialog().open).toBe(true);
    expect(log().querySelector(".mirror-msg.user")!.textContent).toContain("Rewrite the module");
    expect(calls.map((call) => call.path)).not.toContain("/api/mirror/laptop-abc");
    expect(calls.map((call) => call.path)).toContain("/api/mirror/laptop-abc/events");
  });

  it("reads the list again while it shows rows, so a quiet owner stops looking live", async () => {
    const live = chat("laptop-abc");
    const host = stubHost({ "GET /api/mirror": { body: { chats: [live] } } });
    await mirror.refreshMirrors();
    expect(rows()[0]!.querySelector(".mirror-dot")!.className).toContain("live");

    vi.useFakeTimers();
    const stop = mirror.followMirrorLiveness();
    try {
      // The owner went quiet: nothing is pushed for that, only the hub's next
      // answer can say so.
      host.route("GET /api/mirror", {
        body: { chats: [{ ...live, live: false, lastSeenAt: new Date(Date.now() - 5 * 60_000).toISOString() }] },
      });
      const before = host.calls.filter((call) => call.path === "/api/mirror").length;
      await vi.advanceTimersByTimeAsync(mirror.MIRROR_LIST_REFRESH_MS);
      expect(host.calls.filter((call) => call.path === "/api/mirror").length).toBe(before + 1);
      expect(rows()[0]!.querySelector(".mirror-dot")!.className).not.toContain("live");
      expect(rows()[0]!.querySelector(".mirror-when")!.textContent).toContain("last heard");
    } finally {
      stop();
    }
  });

  it("asks nothing more of a hub that has no copies", async () => {
    const host = stubHost({ "GET /api/mirror": { body: { chats: [] } } });
    await mirror.refreshMirrors();
    vi.useFakeTimers();
    const stop = mirror.followMirrorLiveness();
    try {
      const before = host.calls.length;
      await vi.advanceTimersByTimeAsync(mirror.MIRROR_LIST_REFRESH_MS * 3);
      expect(host.calls.length).toBe(before);
    } finally {
      stop();
    }
  });
});
