// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPage, settle, snapshot, stubHost, toastTexts } from "./harness.js";

/**
 * The composer in a real DOM: what a turn locks, when the caret moves, what
 * leaves on send and what comes back when the host refuses it, and where a
 * transcript goes.
 */

let composer: typeof import("../../src/page/composer/composer.js");
let host: typeof import("../../src/page/conversation/hostEvents.js");
let topbar: typeof import("../../src/page/chrome/topbar.js");
let dom: typeof import("../../src/page/core/dom.js");
let state: typeof import("../../src/page/core/state.js");

beforeAll(async () => {
  loadPage();
  composer = await import("../../src/page/composer/composer.js");
  host = await import("../../src/page/conversation/hostEvents.js");
  topbar = await import("../../src/page/chrome/topbar.js");
  dom = await import("../../src/page/core/dom.js");
  state = await import("../../src/page/core/state.js");
  composer.wireComposer();
});

beforeEach(() => {
  stubHost({ "GET /api/chats": { body: { chats: [] } } });
  host.renderBootstrapFromSnapshot(snapshot());
  dom.prompt.value = "";
  state.conversation.composerFromVoice = false;
  composer.refreshSend();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a turn in flight", () => {
  it("locks what would change it and leaves the textarea writable", () => {
    topbar.setBusy(true);
    expect(dom.prompt.disabled).toBe(false);
    expect(dom.sendButton.hidden).toBe(true);
    expect(dom.stopButton.hidden).toBe(false);
    expect(dom.attachButton.disabled).toBe(true);
    expect(dom.permissionSelect.disabled).toBe(true);
    expect(dom.sshSelect.disabled).toBe(true);
    expect(dom.newChatButton.disabled).toBe(true);
    topbar.setBusy(false);
    expect(dom.sendButton.hidden).toBe(false);
    expect(dom.stopButton.hidden).toBe(true);
    expect(dom.attachButton.disabled).toBe(false);
  });

  it("moves the caret on a transition, not on every restatement of the same state", () => {
    const other = document.createElement("input");
    document.body.appendChild(other);
    topbar.setBusy(true);
    topbar.setBusy(false);
    expect(document.activeElement).toBe(dom.prompt);
    other.focus();
    topbar.applyState(snapshot());
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("is stopped by the page, which remembers it asked", async () => {
    const fake = stubHost({ "POST /api/stop": { status: 202, body: { accepted: true } } });
    host.handleHostMessage({ type: "turn_started" });
    dom.stopButton.click();
    await settle();
    expect(dom.stopButton.disabled).toBe(true);
    expect(state.conversation.turnStopped).toBe(true);
    expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/stop" });
  });
});

describe("sending", () => {
  it("sends the text with images and documents as their own fields, and clears the box", async () => {
    const fake = stubHost({ "POST /api/messages": { status: 202, body: { accepted: true } } });
    dom.prompt.value = "  what is in here?  ";
    dom.prompt.dispatchEvent(new Event("input"));
    expect(dom.sendButton.disabled).toBe(false);
    await composer.submit();
    expect(fake.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/api/messages",
      body: { text: "what is in here?", images: [], documents: [] },
    });
    expect(dom.prompt.value).toBe("");
    expect(dom.sendButton.disabled).toBe(true);
  });

  it("puts back everything a refused message carried", async () => {
    stubHost({ "POST /api/messages": { status: 409, body: { error: "the session is busy or the message is empty" } } });
    dom.prompt.value = "keep me";
    state.conversation.composerFromVoice = true;
    await composer.submit();
    expect(dom.prompt.value).toBe("keep me");
    expect(state.conversation.composerFromVoice).toBe(true);
    expect(toastTexts().at(-1)).toContain("busy");
  });

  it("names the model and the fix when the host refuses a photo", async () => {
    stubHost({ "POST /api/messages": { status: 409, body: { error: "cannot see", code: "vision_unavailable" } } });
    topbar.applyState(snapshot({ servedModel: "qwen-text" }));
    dom.prompt.value = "look";
    await composer.submit();
    expect(toastTexts().at(-1)).toContain("qwen-text");
  });

  it("queues a chat message during a turn and shows the host counter", async () => {
    const fake = stubHost({ "POST /api/messages": { status: 202, body: { accepted: true, queued: true } } });
    topbar.applyState(snapshot({ busy: true, queuesMessages: true, queued: 0 }));
    dom.prompt.value = "next message";
    dom.prompt.dispatchEvent(new Event("input"));
    expect(dom.sendButton.hidden).toBe(false);
    expect(dom.sendButton.disabled).toBe(false);
    expect(dom.stopButton.hidden).toBe(false);
    expect(dom.attachButton.disabled).toBe(false);
    await composer.submit();
    expect(fake.calls.at(-1)).toMatchObject({
      path: "/api/messages",
      body: { text: "next message", images: [], documents: [] },
    });
    host.handleHostMessage({ type: "queue_state", count: 1 });
    expect(dom.queueStatus.hidden).toBe(false);
    expect(dom.queueStatus.textContent).toBe("1 queued");
    host.handleHostMessage({ type: "queue_state", count: 0 });
    expect(dom.queueStatus.hidden).toBe(true);
    topbar.setBusy(false);
  });

  it("sends with Enter, or only with Ctrl+Enter when the reader chose it", async () => {
    const fake = stubHost({ "POST /api/messages": { status: 202, body: { accepted: true } } });
    const press = (init: KeyboardEventInit) => dom.prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ...init }));
    dom.prompt.value = "first";
    press({ shiftKey: true });
    await settle();
    expect(fake.calls.filter((call) => call.path === "/api/messages")).toHaveLength(0);
    press({});
    await settle();
    expect(fake.calls.filter((call) => call.path === "/api/messages")).toHaveLength(1);
  });
});

describe("a transcript", () => {
  it("lands in the composer after what was typed, and is never sent on its own", async () => {
    const fake = stubHost();
    dom.prompt.value = "Ask Dana ";
    composer.insertDictation("about the build");
    await settle();
    expect(dom.prompt.value).toBe("Ask Dana about the build");
    expect(state.conversation.composerFromVoice).toBe(true);
    expect(fake.calls.filter((call) => call.path === "/api/messages")).toHaveLength(0);
  });

  it("stops counting as dictated once the box is emptied by hand", () => {
    composer.insertDictation("hello");
    dom.prompt.value = "";
    dom.prompt.dispatchEvent(new Event("input"));
    expect(state.conversation.composerFromVoice).toBe(false);
  });

  it("makes the answer worth reading aloud only when the message had words", async () => {
    stubHost({ "POST /api/messages": { status: 202, body: { accepted: true } } });
    composer.insertDictation("read this back");
    await composer.submit();
    expect(state.conversation.replyAloud).toBe(true);
    dom.prompt.value = "typed";
    await composer.submit();
    expect(state.conversation.replyAloud).toBe(false);
  });
});
