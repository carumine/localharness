// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPage, settle, snapshot, stubHost, toastTexts } from "./harness.js";

/**
 * Image mode in a real DOM: a control that exists only where the profile
 * declares the service, a composer that says which service it is addressed to,
 * and a conversation that draws the request and its picture from the two
 * transcript events alone.
 */

let attachments: typeof import("../../src/page/composer/attachments.js");
let composer: typeof import("../../src/page/composer/composer.js");
let imageMode: typeof import("../../src/page/composer/imageMode.js");
let host: typeof import("../../src/page/conversation/hostEvents.js");
let topbar: typeof import("../../src/page/chrome/topbar.js");
let dom: typeof import("../../src/page/core/dom.js");

/** A snapshot of a profile that declares the image service. */
const withImages = (overrides: Record<string, unknown> = {}) => snapshot({ images: { available: true }, ...overrides });

beforeAll(async () => {
  loadPage();
  attachments = await import("../../src/page/composer/attachments.js");
  composer = await import("../../src/page/composer/composer.js");
  imageMode = await import("../../src/page/composer/imageMode.js");
  host = await import("../../src/page/conversation/hostEvents.js");
  topbar = await import("../../src/page/chrome/topbar.js");
  dom = await import("../../src/page/core/dom.js");
  composer.wireComposer();
});

beforeEach(() => {
  stubHost({ "GET /api/chats": { body: { chats: [] } } });
  host.renderBootstrapFromSnapshot(withImages());
  imageMode.setImageMode(false);
  attachments.takeAttachments();
  dom.prompt.value = "";
  composer.refreshSend();
  document.querySelector("#toasts")!.replaceChildren();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the image control", () => {
  it("is absent until a profile offers the service", () => {
    topbar.applyState(snapshot());
    expect(dom.imageModeButton.hidden).toBe(true);
    topbar.applyState(withImages());
    expect(dom.imageModeButton.hidden).toBe(false);
    expect(dom.imageModeButton.getAttribute("aria-pressed")).toBe("false");
  });

  it("says which service the composer is addressed to for as long as it holds", () => {
    const ordinary = dom.prompt.placeholder;
    dom.imageModeButton.click();
    expect(dom.imageModeButton.getAttribute("aria-pressed")).toBe("true");
    expect(dom.prompt.placeholder).not.toBe(ordinary);
    expect(dom.prompt.closest(".composer")?.classList.contains("image-mode")).toBe(true);
    // A snapshot restates the chrome every half minute: the mode survives it.
    topbar.applyState(withImages());
    expect(dom.imageModeButton.getAttribute("aria-pressed")).toBe("true");
    expect(dom.prompt.placeholder).not.toBe(ordinary);
    dom.imageModeButton.click();
    expect(dom.imageModeButton.getAttribute("aria-pressed")).toBe("false");
    expect(dom.prompt.placeholder).toBe(ordinary);
  });

  it("goes when a profile switch takes the service away", () => {
    dom.imageModeButton.click();
    topbar.applyState(snapshot());
    expect(imageMode.imageModeOn()).toBe(false);
    expect(dom.imageModeButton.hidden).toBe(true);
    expect(dom.prompt.closest(".composer")?.classList.contains("image-mode")).toBe(false);
  });

  it("is locked during a turn, like everything that would change one", () => {
    topbar.setBusy(true);
    expect(dom.imageModeButton.disabled).toBe(true);
    topbar.setBusy(false);
    expect(dom.imageModeButton.disabled).toBe(false);
  });

  it("warns before anyone waits for a picture that is not coming", () => {
    topbar.applyState(withImages({ images: { available: false } }));
    expect(dom.imageModeButton.classList.contains("unavailable")).toBe(true);
    expect([...dom.statusPills.querySelectorAll(".chip.warn")].map((chip) => chip.textContent)).toContain("Images offline");
    topbar.applyState(withImages());
    expect([...dom.statusPills.querySelectorAll(".chip")].map((chip) => chip.textContent)).toContain("Images");
  });
});

/**
 * One GPU, one open port: the image server and the chat model take turns at
 * the same address. That used to be a trap — with the image server
 * running, a photograph was refused until the wand was pressed, the refusal
 * said to start a vision model, and the panel then refused that model because
 * the port was taken. Here the mode follows whichever engine is running.
 */
describe("an image service that shares the chat model's address", () => {
  const shared = (available: boolean) => withImages({ images: { available, shared: true } });

  it("addresses the composer to it by itself while it is the one running", () => {
    topbar.applyState(shared(true));
    expect(imageMode.imageModeOn()).toBe(true);
    expect(dom.imageModeButton.getAttribute("aria-pressed")).toBe("true");
  });

  it("takes a photograph without asking for a vision model", async () => {
    const fake = stubHost();
    topbar.applyState(shared(true));
    await attachments.addFiles([new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" })]);
    expect(fake.calls.some((call) => call.path === "/api/probe")).toBe(false);
    expect(toastTexts().some((toast) => toast.includes("cannot see images"))).toBe(false);
  });

  it("notices the image engine was started after the page last looked", async () => {
    // The page still believes a chat model is there; the probe a photo
    // triggers says otherwise, and the photo is then for the image engine.
    stubHost({ "POST /api/probe": { body: { state: shared(true) } } });
    topbar.applyState(shared(false));
    expect(imageMode.imageModeOn()).toBe(false);
    await attachments.addFiles([new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" })]);
    expect(imageMode.imageModeOn()).toBe(true);
    expect(toastTexts().some((toast) => toast.includes("cannot see images"))).toBe(false);
  });

  it("goes back to chat when the chat model is the one running", () => {
    topbar.applyState(shared(true));
    topbar.applyState(shared(false));
    expect(imageMode.imageModeOn()).toBe(false);
  });

  it("answers a press with which engine to start, instead of ignoring it", () => {
    topbar.applyState(shared(true));
    dom.imageModeButton.click();
    expect(imageMode.imageModeOn()).toBe(true);
    expect(toastTexts().at(-1)).toContain("To chat, stop it");
    topbar.applyState(shared(false));
    dom.imageModeButton.click();
    expect(imageMode.imageModeOn()).toBe(false);
    expect(toastTexts().at(-1)).toContain("start FLUX from the panel");
  });

  it("leaves the choice alone until a probe has said which engine is there", () => {
    topbar.applyState(withImages({ images: { shared: true } }));
    dom.imageModeButton.click();
    expect(imageMode.imageModeOn()).toBe(true);
  });
});

describe("sending in image mode", () => {
  it("goes to the image service and not to the model", async () => {
    const fake = stubHost({ "POST /api/images": { status: 202, body: { accepted: true } } });
    dom.imageModeButton.click();
    dom.prompt.value = "un faro al tramonto";
    composer.refreshSend();
    await composer.submit();
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/images"]);
    expect(fake.calls[0]!.body).toEqual({ text: "un faro al tramonto", images: [] });
    expect(dom.prompt.value).toBe("");
    // Left on: the next thing typed is usually what to change in the picture.
    expect(imageMode.imageModeOn()).toBe(true);
  });

  it("needs words: a picture alone says where to start, not where to go", () => {
    dom.imageModeButton.click();
    dom.prompt.value = "   ";
    composer.refreshSend();
    expect(dom.sendButton.disabled).toBe(true);
    dom.prompt.value = "rendila blu";
    composer.refreshSend();
    expect(dom.sendButton.disabled).toBe(false);
  });

  it("puts the request back when the host refuses it, and says why", async () => {
    stubHost({
      "POST /api/images": { status: 409, body: { error: "this profile has no image service", code: "images_unconfigured" } },
    });
    dom.imageModeButton.click();
    dom.prompt.value = "a cat";
    await composer.submit();
    expect(dom.prompt.value).toBe("a cat");
    expect(toastTexts().at(-1)).toBe("This profile has no image service.");
  });

  it("leaves an ordinary message on its ordinary route", async () => {
    const fake = stubHost({ "POST /api/messages": { status: 202, body: { accepted: true } } });
    dom.prompt.value = "hello";
    await composer.submit();
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/messages"]);
  });
});

describe("attaching in image mode", () => {
  it("does not ask whether the chat model can see: the picture is not for it", async () => {
    const fake = stubHost();
    dom.imageModeButton.click();
    await attachments.addFiles([new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" })]);
    expect(fake.calls.some((call) => call.path === "/api/probe")).toBe(false);
    expect(toastTexts().some((toast) => toast.includes("cannot see images"))).toBe(false);
  });

  it("refuses a document by name, because the service cannot read one", async () => {
    dom.imageModeButton.click();
    await attachments.addFiles([new File(["# notes"], "notes.md", { type: "text/markdown" })]);
    expect(dom.attachmentsElement.childElementCount).toBe(0);
    expect(toastTexts().at(-1)).toContain("notes.md");
  });

  it("will not send documents attached before the mode was turned on", async () => {
    const fake = stubHost({ "POST /api/images": { status: 202, body: { accepted: true } } });
    await attachments.addFiles([new File(["alpha"], "a.txt", { type: "text/plain" })]);
    dom.imageModeButton.click();
    dom.prompt.value = "a cat";
    await composer.submit();
    expect(fake.calls).toHaveLength(0);
    expect(dom.prompt.value).toBe("a cat");
    expect(dom.attachmentsElement.childElementCount).toBe(1);
  });
});

describe("the picture in the conversation", () => {
  const request = { type: "image_request", seq: 1, timestamp: "t", requestId: "r1", prompt: "make the bicycle green" };
  const succeeded = {
    type: "image_result",
    seq: 2,
    timestamp: "t",
    requestId: "r1",
    status: "succeeded",
    path: "images/2026-10-05-r1.png",
    width: 1024,
    height: 768,
    elapsedMs: 31_400,
  };

  it("draws the request as a message and holds a place for its answer", () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "event", event: request });
    expect(dom.log.querySelector(".turn.user .bubble")?.textContent).toBe("make the bicycle green");
    expect(dom.log.querySelector(".turn.assistant .picture-pending")).not.toBeNull();
    expect(dom.welcome.hidden).toBe(true);
  });

  it("replaces the place with the picture, fetched through this host and shown from a blob", async () => {
    const fake = stubHost({ "GET /api/artifacts/images%2F2026-10-05-r1.png": { body: {} } });
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "event", event: request });
    host.handleHostMessage({ type: "event", event: succeeded });
    host.handleHostMessage({ type: "turn_done" });
    await settle();
    await settle();
    expect(dom.log.querySelector(".picture-pending")).toBeNull();
    const image = dom.log.querySelector<HTMLImageElement>(".picture img")!;
    // Never an origin, not even this one: the page's CSP allows data: and blob: only.
    expect(image.src.startsWith("blob:")).toBe(true);
    expect(fake.calls.some((call) => call.path === "/api/artifacts/images%2F2026-10-05-r1.png")).toBe(true);
    const download = dom.log.querySelector<HTMLAnchorElement>(".picture-actions a")!;
    expect(download.getAttribute("href")).toBe("/api/artifacts/images%2F2026-10-05-r1.png");
    expect(download.download).toBe("2026-10-05-r1.png");
    expect(dom.log.querySelector<HTMLButtonElement>(".picture-actions button")!.disabled).toBe(false);
    expect(dom.log.querySelector(".picture-meta")?.textContent).toContain("1024 × 768");
    // EU AI Act, Article 50: the picture says it was made by a model where people see it.
    expect(dom.log.querySelector(".picture-ai")?.textContent).toBeTruthy();
    expect(image.alt).toMatch(/AI|IA/);
  });

  it("says a failure in the turn, with the host's own words", () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "event", event: request });
    host.handleHostMessage({
      type: "event",
      event: { ...succeeded, status: "failed", path: undefined, detail: "the image service did not answer with a picture" },
    });
    expect(dom.log.querySelector(".picture-pending")).toBeNull();
    expect(dom.log.querySelector(".picture")).toBeNull();
    expect(dom.log.querySelector(".turn.assistant .event-note.warning")?.textContent).toContain(
      "the image service did not answer with a picture",
    );
  });

  it("says a stop as a stop", () => {
    host.handleHostMessage({ type: "turn_started" });
    host.handleHostMessage({ type: "event", event: request });
    host.handleHostMessage({ type: "event", event: { ...succeeded, status: "cancelled", path: undefined } });
    expect(dom.log.querySelector(".turn.assistant .event-note.warning")?.textContent).toBe(
      "Stopped before the image arrived.",
    );
  });

  it("redraws a finished exchange from the transcript alone", async () => {
    stubHost({
      "GET /api/chats": { body: { chats: [] } },
      "GET /api/artifacts/images%2F2026-10-05-r1.png": { body: {} },
    });
    host.renderBootstrapFromSnapshot(withImages({ events: [request, succeeded] }));
    await settle();
    await settle();
    expect(dom.log.querySelector(".turn.user .bubble")?.textContent).toBe("make the bicycle green");
    expect(dom.log.querySelector(".picture img")).not.toBeNull();
  });

  it("says so when a request has no result on record, instead of drawing forever", () => {
    host.renderBootstrapFromSnapshot(withImages({ events: [request] }));
    expect(dom.log.querySelector(".picture-pending")).toBeNull();
    expect(dom.log.querySelector(".event-note.warning")?.textContent).toBe(
      "No result was recorded for this request.",
    );
  });

  it("says so when the file is gone but the transcript remembers it", async () => {
    stubHost({ "GET /api/chats": { body: { chats: [] } } });
    host.renderBootstrapFromSnapshot(withImages({ events: [request, succeeded] }));
    await settle();
    await settle();
    expect(dom.log.querySelector(".picture")).toBeNull();
    expect(dom.log.querySelector(".event-note.warning")?.textContent).toBe("The image file is no longer available.");
  });
});
