// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPage, settle, snapshot, stubHost, toastTexts } from "./harness.js";

/**
 * Attachments in a real DOM: documents for every model, images only for a
 * model that can see — and a refusal said out loud, after looking again —
 * whether the file came from the picker, a paste or a drop.
 */

let attachments: typeof import("../../src/page/composer/attachments.js");
let composer: typeof import("../../src/page/composer/composer.js");
let host: typeof import("../../src/page/conversation/hostEvents.js");
let topbar: typeof import("../../src/page/chrome/topbar.js");
let dom: typeof import("../../src/page/core/dom.js");

beforeAll(async () => {
  loadPage();
  attachments = await import("../../src/page/composer/attachments.js");
  composer = await import("../../src/page/composer/composer.js");
  host = await import("../../src/page/conversation/hostEvents.js");
  topbar = await import("../../src/page/chrome/topbar.js");
  dom = await import("../../src/page/core/dom.js");
  attachments.wireFileDrop();
});

beforeEach(() => {
  stubHost({ "GET /api/chats": { body: { chats: [] } } });
  host.renderBootstrapFromSnapshot(snapshot());
  attachments.takeAttachments();
  composer.refreshSend();
  document.querySelector("#toasts")!.replaceChildren();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const text = (name: string, body = "hello", type = "text/plain") => new File([body], name, { type });

describe("documents", () => {
  it("attach as named chips on a model that cannot see, with the button still reachable", async () => {
    expect(dom.attachButton.disabled).toBe(false);
    await attachments.addFiles([text("notes.md", "# Notes", ""), text("data.csv", "a,b")]);
    const chips = [...dom.attachmentsElement.querySelectorAll(".attachment-doc")];
    expect(chips.map((chip) => chip.querySelector(".attachment-doc-name")?.textContent)).toEqual(["notes.md", "data.csv"]);
    expect(chips[0]!.querySelector(".attachment-doc-icon")?.textContent).toBe("MD");
    expect(dom.sendButton.disabled).toBe(false);
  });

  it("travel as their own field when the message is sent", async () => {
    const fake = stubHost({ "POST /api/messages": { status: 202, body: { accepted: true } } });
    await attachments.addFiles([text("a.txt", "alpha")]);
    await composer.submit();
    expect(fake.calls.at(-1)?.body).toEqual({ text: "", images: [], documents: [{ name: "a.txt", text: "alpha" }] });
    expect(dom.attachmentsElement.childElementCount).toBe(0);
  });

  it("attaches documents while a queueing host is busy", async () => {
    topbar.applyState(snapshot({ busy: true, queuesMessages: true, queued: 0 }));
    expect(dom.attachButton.disabled).toBe(false);
    await attachments.addFiles([text("later.txt", "for the next generation")]);
    expect(dom.attachmentsElement.querySelector(".attachment-doc-name")?.textContent).toBe("later.txt");
    topbar.setBusy(false);
  });

  it("refuses containers it cannot read as text, by name", async () => {
    await attachments.addFiles([new File(["%PDF-1.7"], "contract.pdf", { type: "application/pdf" })]);
    expect(dom.attachmentsElement.childElementCount).toBe(0);
    expect(toastTexts().at(-1)).toContain("contract.pdf");
  });

  it("skips an empty file and says so", async () => {
    await attachments.addFiles([text("empty.txt", "   ")]);
    expect(dom.attachmentsElement.childElementCount).toBe(0);
    expect(toastTexts().at(-1)).toContain("empty.txt");
  });
});

describe("images", () => {
  it("are refused on a text-only model out loud, after the host looked at the model again", async () => {
    const fake = stubHost({ "POST /api/probe": { body: { state: snapshot({ servedModel: "gemma-text" }) } } });
    await attachments.addFiles([new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" })]);
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toContain("POST /api/probe");
    expect(dom.attachmentsElement.childElementCount).toBe(0);
    expect(toastTexts().at(-1)).toContain("gemma-text");
  });
});

describe("dragging files onto the page", () => {
  function drag(type: string, dataTransfer: Partial<DataTransfer>): Event {
    const event = new Event(type, { cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    window.dispatchEvent(event);
    return event;
  }
  const files = (list: File[]) => ({ types: ["Files"], items: [{ kind: "file" }], files: list, dropEffect: "none" }) as unknown as DataTransfer;

  it("shows the drop target, accepts the drop and attaches through the same path", async () => {
    const transfer = files([text("dropped.txt", "dropped text")]);
    const enter = drag("dragenter", transfer);
    expect(enter.defaultPrevented).toBe(true);
    expect(dom.dropHint.hidden).toBe(false);
    drag("dragover", transfer);
    expect(transfer.dropEffect).toBe("copy");
    const drop = drag("drop", transfer);
    await settle();
    expect(drop.defaultPrevented).toBe(true);
    expect(dom.dropHint.hidden).toBe(true);
    expect(dom.attachmentsElement.querySelector(".attachment-doc-name")?.textContent).toBe("dropped.txt");
  });

  it("refuses a drop during a turn, and still keeps the browser from opening the file", async () => {
    topbar.setBusy(true);
    const transfer = files([text("late.txt")]);
    drag("dragenter", transfer);
    expect(dom.dropHint.hidden).toBe(true);
    drag("dragover", transfer);
    expect(transfer.dropEffect).toBe("none");
    const drop = drag("drop", transfer);
    await settle();
    expect(drop.defaultPrevented).toBe(true);
    expect(dom.attachmentsElement.childElementCount).toBe(0);
    topbar.setBusy(false);
  });

  it("ignores drags that carry no files", () => {
    const event = drag("dragenter", { types: ["text/plain"], items: [] } as unknown as DataTransfer);
    expect(event.defaultPrevented).toBe(false);
    expect(dom.dropHint.hidden).toBe(true);
  });
});
