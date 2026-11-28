/**
 * One word per concept: "Mirror" is the copy of a chat on a hub, "Remote" is
 * only the host that runs a chat elsewhere, and the permission modes are
 * named Profile, Ask, Allow and Deny on every surface.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { webviewHtml } from "../src/view/webviewHtml.js";

const root = fileURLToPath(new URL("../", import.meta.url));

describe("vocabulary", () => {
  it("shows no retired label in the chat view or the contributed commands", () => {
    const html = webviewHtml("n0nce", "/work", "ask", "webview.js");
    const manifest = readFileSync(join(root, "package.json"), "utf8");
    for (const retired of ["Remote control", "Remote Control", "Approve for me", "Ask for approval", "Switch model", "Loading models"]) {
      expect(html, retired).not.toContain(retired);
      expect(manifest, retired).not.toContain(retired);
    }
    expect(html).toContain("Mirror this chat…");
  });
});
