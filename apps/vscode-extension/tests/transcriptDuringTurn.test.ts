// @vitest-environment happy-dom

import { beforeAll, describe, expect, it, vi } from "vitest";

const SHELL_IDS = [
  "log", "logWrap", "toBottom", "statusArea", "remoteBanner", "composerInfo",
  "input", "send", "stop", "attachBtn", "fileBtn", "plusBtn", "composerMenu",
  "mentionBtn", "pasteBtn", "fileInput", "thumbs", "dropHint", "chatPanel",
  "welcome", "welcomeChats", "welcomeNewBtn", "welcomeOpenBtn", "chatsBtn",
  "newChatBtn", "transcriptBtn", "planBtn", "planPanel",
];

let TranscriptRenderer: typeof import("../src/webview/transcriptRenderer.js").TranscriptRenderer;
let log: HTMLElement;

beforeAll(async () => {
  document.body.innerHTML = SHELL_IDS.map((id) => `<div id="${id}"></div>`).join("");
  Object.assign(globalThis, {
    acquireVsCodeApi: () => ({ postMessage: () => undefined }),
  });
  ({ TranscriptRenderer } = await import("../src/webview/transcriptRenderer.js"));
  log = document.getElementById("log")!;
});

describe("transcript during-turn rendering", () => {
  it("keeps the active generation visible when a user event arrives", () => {
    const renderer = new TranscriptRenderer();
    const turnDone = vi.spyOn(renderer, "onTurnDone");
    renderer.onDelta("working");

    renderer.onEvent({ type: "user_message", text: "follow up", duringTurn: true });

    expect(turnDone).not.toHaveBeenCalled();
    expect(log.textContent).toContain("working");
    expect(log.textContent).toContain("follow up");
    expect(log.querySelectorAll(".msg.user")).toHaveLength(1);

    renderer.onDelta(" continues");
    expect(log.textContent).toContain("working continues");
  });
});
