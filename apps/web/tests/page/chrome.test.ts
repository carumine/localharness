// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "../../src/page/i18n.js";
import { loadPage, settle, snapshot, stubHost, toastTexts } from "./harness.js";

/**
 * The chrome in a real DOM: what the snapshot draws in the top bar, how the
 * session's controls behave when the host refuses them, and the chat history.
 */

let topbar: typeof import("../../src/page/chrome/topbar.js");
let sidebar: typeof import("../../src/page/chrome/sidebar.js");
let settings: typeof import("../../src/page/chrome/settings.js");
let host: typeof import("../../src/page/conversation/hostEvents.js");
let dom: typeof import("../../src/page/core/dom.js");

beforeAll(async () => {
  loadPage();
  topbar = await import("../../src/page/chrome/topbar.js");
  sidebar = await import("../../src/page/chrome/sidebar.js");
  settings = await import("../../src/page/chrome/settings.js");
  host = await import("../../src/page/conversation/hostEvents.js");
  dom = await import("../../src/page/core/dom.js");
  topbar.wireSessionControls();
  sidebar.wireSidebar();
});

beforeEach(() => {
  stubHost({ "GET /api/chats": { body: { chats: [] } } });
  host.renderBootstrapFromSnapshot(snapshot());
  document.querySelector("#toasts")!.replaceChildren();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const en = (key: Parameters<typeof translate>[1]) => translate("en", key);
const chips = () => [...dom.statusPills.querySelectorAll(".chip")].map((chip) => chip.textContent);

describe("the top bar", () => {
  it("shows vision, dictation and where the model runs, from the snapshot alone", () => {
    topbar.applyState(snapshot({ supportsImages: true, transcription: { maxSeconds: 60 }, endpoint: "http://192.168.50.2:8080/v1" }));
    expect(chips()).toEqual([en("capVision"), en("capDictation"), en("capPrivate")]);
    expect(dom.micButton.hidden).toBe(false);
    topbar.applyState(snapshot({ endpoint: "https://api.example.com/v1" }));
    expect(chips()).toEqual([en("capCloud")]);
    expect(dom.micButton.hidden).toBe(true);
  });

  it("shows only the project basename in workspace mode", () => {
    const path = "/home/alice/private/project";
    topbar.applyState(snapshot({ mode: "workspace", workspace: { name: "project", path } }));
    expect(dom.surfaceMode.textContent).toBe(`${en("surfaceWorkspace")} · project`);
    expect(dom.surfaceMode.textContent).not.toContain(path);
    expect(document.querySelector("#welcomeMode")?.textContent).toContain("project");
    expect(document.querySelector("#welcomeMode")?.textContent).not.toContain(path);
    topbar.applyState(snapshot({ mode: "chat" }));
    expect(dom.surfaceMode.textContent).toBe(en("surfaceChat"));
  });

  it("tells a dead transcription service from a missing one", () => {
    topbar.applyState(snapshot({ transcription: { maxSeconds: 60, available: false } }));
    expect(chips()).toContain(en("capDictationDown"));
    expect(dom.micButton.classList.contains("unavailable")).toBe(true);
  });

  it("puts a workstation on the tailnet with the private network, not the cloud", () => {
    expect(topbar.endpointKind("http://127.0.0.1:8080/v1")).toBe("local");
    expect(topbar.endpointKind("http://100.100.20.10:8080/v1")).toBe("private");
    expect(topbar.endpointKind("http://workstation:8080")).toBe("private");
    expect(topbar.endpointKind("https://api.cloud-provider.example/v1")).toBe("cloud");
    expect(topbar.endpointKind("not a url")).toBeUndefined();
  });
});

describe("the session's controls", () => {
  for (const [name, select, route, value] of [
    ["SSH policy", () => dom.sshSelect, "POST /api/ssh", "allow"],
    ["permission mode", () => dom.permissionSelect, "POST /api/permissions", "allow"],
  ] as const) {
    it(`asks the host to change the ${name} and restates it from the host when refused`, async () => {
      const fake = stubHost({
        [route]: { status: 409, body: { error: "cannot change during a turn" } },
        "GET /api/state": { body: { state: snapshot() } },
      });
      select().value = value;
      select().dispatchEvent(new Event("change"));
      await settle();
      expect(fake.calls[0]).toMatchObject({ method: "POST", body: { mode: value } });
      expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toContain("GET /api/state");
      expect(select().value).toBe("profile");
      expect(toastTexts().at(-1)).toContain("cannot change during a turn");
    });
  }

  it("restates the profile from the host when a switch is refused", async () => {
    const fake = stubHost({
      "POST /api/profile": { status: 409, body: { error: "profile is unknown, unchanged, or the session is busy" } },
      "GET /api/state": { body: { state: snapshot() } },
    });
    dom.profileSelect.value = "remote";
    dom.profileSelect.dispatchEvent(new Event("change"));
    await settle();
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/profile", "GET /api/state"]);
    expect(dom.profileSelect.value).toBe("local");
    expect(dom.profileSelect.disabled).toBe(false);
  });

  it("switches profile through the host and applies the state it answers with", async () => {
    const fake = stubHost({ "POST /api/profile": { body: { state: snapshot({ profile: "remote", model: "big-model" }) } } });
    dom.profileSelect.value = "remote";
    dom.profileSelect.dispatchEvent(new Event("change"));
    await settle();
    expect(fake.calls[0]).toMatchObject({ path: "/api/profile", body: { name: "remote" } });
    expect(dom.profileSelect.value).toBe("remote");
    expect(dom.sessionTitle.textContent).toContain("big-model");
  });
});

describe("the chat history", () => {
  const chats = {
    chats: [
      { id: "current.jsonl", title: "Current chat", lastModified: new Date().toISOString() },
      { id: "older.jsonl", title: "## Older chat", lastModified: new Date(Date.now() - 86_400_000).toISOString() },
    ],
    currentId: "current.jsonl",
  };

  it("lists chats by title, without a delete control on the live one", async () => {
    stubHost({ "GET /api/chats": { body: chats } });
    await sidebar.refreshHistory();
    const items = [...dom.historyList.querySelectorAll(".history-item")];
    expect(items.map((item) => item.querySelector(".history-title")?.textContent)).toEqual(["Current chat", "Older chat"]);
    expect(items[0]!.querySelector(".history-delete")).toBeNull();
    expect(items[1]!.querySelector(".history-delete")).not.toBeNull();
  });

  it("reopens a chat through the host, which redraws it from the stream", async () => {
    const fake = stubHost({ "GET /api/chats": { body: chats }, "POST /api/chats/resume": { body: { state: snapshot() } } });
    await sidebar.refreshHistory();
    const before = dom.log.childElementCount;
    dom.historyList.querySelectorAll<HTMLElement>(".history-item")[1]!.click();
    await settle();
    expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/chats/resume", body: { id: "older.jsonl" } });
    // Nothing is drawn from the HTTP answer: the bootstrap on the stream does it.
    expect(dom.log.childElementCount).toBe(before);
  });

  it("deletes only on a second press, so one stray tap cannot cost a conversation", async () => {
    const fake = stubHost({ "GET /api/chats": { body: chats }, "POST /api/chats/delete": { body: { deleted: true } } });
    await sidebar.refreshHistory();
    const remove = dom.historyList.querySelector<HTMLButtonElement>(".history-delete")!;
    remove.click();
    await settle();
    expect(fake.calls.some((call) => call.path === "/api/chats/delete")).toBe(false);
    expect(toastTexts().at(-1)).toContain("Older chat");
    remove.click();
    await settle();
    expect(fake.calls.find((call) => call.path === "/api/chats/delete")?.body).toEqual({ id: "older.jsonl" });
  });

  it("filters the list by what is typed in the search box", async () => {
    stubHost({ "GET /api/chats": { body: chats } });
    await sidebar.refreshHistory();
    dom.historySearch.value = "older";
    dom.historySearch.dispatchEvent(new Event("input"));
    expect([...dom.historyList.querySelectorAll(".history-title")].map((title) => title.textContent)).toEqual(["Older chat"]);
    dom.historySearch.value = "";
    dom.historySearch.dispatchEvent(new Event("input"));
  });
});

describe("the page's language", () => {
  it("rewrites every labelled element and redraws the conversation in the new one", async () => {
    const fake = stubHost({ "GET /api/state": { body: { state: snapshot() } }, "GET /api/chats": { body: { chats: [] } } });
    settings.updateSettings({ locale: "it" });
    await settle();
    expect(document.documentElement.lang).toBe("it");
    expect(dom.newChatButton.title).toContain(translate("it", "newChat"));
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toContain("GET /api/state");
    settings.updateSettings({ locale: "en" });
    await settle();
    expect(document.documentElement.lang).toBe("en");
  });
});
