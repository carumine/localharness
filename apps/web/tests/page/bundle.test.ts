// @vitest-environment happy-dom
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPage, settle, snapshot, stubHost } from "./harness.js";

/**
 * The bundle the browser actually runs, booted against the page's own markup.
 *
 * The module tests import the page's modules one by one; this runs the single
 * file esbuild made of them, in the order `main.ts` wires them, so a module
 * that reached for another before it was initialised — or a wiring step that
 * threw — fails here before it fails in a browser.
 */
// A path rather than a URL: under happy-dom the global URL is the DOM's, not Node's.
const bundlePath = join(__dirname, "..", "..", "dist", "client.js");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the page bundle", () => {
  it("boots, opens the event stream and draws what the host sends", async () => {
    if (!existsSync(bundlePath)) {
      throw new Error("dist/client.js is missing: run `npm run bundle -w @localharness/web` first");
    }
    loadPage();
    const streams: Array<{ url: string; listeners: Map<string, (event: { data?: string }) => void> }> = [];
    vi.stubGlobal(
      "EventSource",
      class {
        readonly listeners = new Map<string, (event: { data?: string }) => void>();
        constructor(readonly url: string) {
          streams.push(this);
        }
        addEventListener(type: string, listener: (event: { data?: string }) => void): void {
          this.listeners.set(type, listener);
        }
        close(): void {}
      },
    );
    stubHost({ "GET /api/chats": { body: { chats: [] } } });

    new Function(readFileSync(bundlePath, "utf8"))();

    // The stream carries the page's presence: its own random id and whether it is on screen.
    expect(streams.map((stream) => stream.url)).toEqual([
      expect.stringMatching(/^\/api\/events\?client=[0-9a-f]{24}&visible=[01]$/u),
    ]);
    expect(document.documentElement.dataset.theme).toMatch(/^(dark|light)$/);
    expect(document.querySelector("#composerHint")?.textContent).not.toBe("");
    expect(document.querySelector('#themeControl button[aria-pressed="true"]')).not.toBeNull();

    const stream = streams[0]!;
    stream.listeners.get("open")?.({});
    // Every (re)connection restates the presence, since a reconnect reuses the first URL.
    await settle();
    const presence = vi.mocked(fetch).mock.calls.find(([path]) => String(path) === "/api/presence");
    expect(JSON.parse(String(presence?.[1]?.body))).toMatchObject({ visible: expect.any(Boolean) });
    stream.listeners.get("message")?.({
      data: JSON.stringify({
        type: "bootstrap",
        state: snapshot({
          events: [
            { type: "user_message", text: "Ciao" },
            { type: "assistant_text", text: "**Salve!**" },
          ],
        }),
      }),
    });
    await settle();
    expect(document.querySelector(".turn.user .bubble")?.textContent).toBe("Ciao");
    expect(document.querySelector(".turn.assistant .markdown strong")?.textContent).toBe("Salve!");
    expect(document.querySelector<HTMLElement>("#welcome")?.hidden).toBe(true);
    expect(document.querySelector("#toasts")?.childElementCount).toBe(0);
  });
});
