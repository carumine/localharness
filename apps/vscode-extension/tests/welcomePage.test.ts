/**
 * The starting page says when no configuration file was found, so a first
 * run against the built-in defaults is not only "server not reachable".
 */
import { describe, expect, it } from "vitest";
import { webviewHtml } from "../src/view/webviewHtml.js";

describe("starting page", () => {
  it("keeps the narrow top bar to a truncated model name", () => {
    const html = webviewHtml("n0nce", "/work", "ask", "webview.js");
    expect(html).toContain("@media (max-width: 480px)");
    expect(html).toContain("#statusArea .pill.profile, #statusArea .pill.context { display: none; }");
    expect(html).toContain("overflow: hidden; text-overflow: ellipsis; white-space: nowrap;");
  });

  it("shows the missing-configuration notice, escaped, only when there is one", () => {
    const plain = webviewHtml("n0nce", "/work", "ask", "webview.js");
    expect(plain).not.toContain("welcome-config\" role");
    const notice = webviewHtml("n0nce", "/work", "ask", "webview.js", "No configuration file at <home>/config.yaml");
    expect(notice).toContain('<p class="welcome-config" role="note">No configuration file at &lt;home&gt;/config.yaml</p>');
  });
});
