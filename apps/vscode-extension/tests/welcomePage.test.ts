/**
 * The starting page says when no configuration file was found, so a first
 * run against the built-in defaults is not only "server not reachable".
 */
import { describe, expect, it } from "vitest";
import { webviewHtml } from "../src/view/webviewHtml.js";

describe("starting page", () => {
  it("shows the missing-configuration notice, escaped, only when there is one", () => {
    const plain = webviewHtml("n0nce", "/work", "ask", "webview.js");
    expect(plain).not.toContain("welcome-config\" role");
    const notice = webviewHtml("n0nce", "/work", "ask", "webview.js", "No configuration file at <home>/config.yaml");
    expect(notice).toContain('<p class="welcome-config" role="note">No configuration file at &lt;home&gt;/config.yaml</p>');
  });
});
