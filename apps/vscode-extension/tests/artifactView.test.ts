/**
 * The chat's Artifacts actions, without an editor: what the webview may ask
 * for, where the bytes come from, and the sandbox of the preview.
 */

import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateConfig } from "@localharness/core";
import type { PublishedArtifact } from "@localharness/protocol";
import {
  artifactPreviewHtml,
  artifactSaveName,
  HTML_PREVIEW_CSP,
  isLoopbackUrl,
  loadArtifactContent,
  markdownFromWrapper,
  parseArtifactAction,
  remoteArtifactProblem,
  STATIC_PREVIEW_CSP,
} from "../src/chat/artifactView.js";
import { mock, resetMock, resetWindowStub, windowMock } from "../src/test/vscodeStub.js";
import { ArtifactPanels } from "../src/view/artifactPanels.js";

const ARTIFACT: PublishedArtifact = {
  id: "0123456789ab",
  name: "artifacts-bench",
  title: "Bench <GPU>",
  kind: "html",
  version: 2,
  file: "2026-11-20/bench-gpu-0123456789ab.html",
  publishedAt: "2026-11-20T10:00:00.000Z",
  sizeBytes: 10,
};

function store(): { directory: string; config: ReturnType<typeof validateConfig> } {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "artifacts-view-")));
  mkdirSync(join(directory, "2026-11-20"));
  return { directory, config: validateConfig({ artifacts: { enabled: true, directory } }) };
}

describe("parseArtifactAction", () => {
  it("accepts the three actions with an artifact of the store's shape only", () => {
    for (const action of ["preview", "browser", "save"]) {
      expect(parseArtifactAction({ type: "artifact_action", action, artifact: ARTIFACT })?.action).toBe(action);
    }
    expect(parseArtifactAction({ type: "artifact_action", action: "delete", artifact: ARTIFACT })).toBeUndefined();
    expect(parseArtifactAction({ type: "user_message", action: "preview", artifact: ARTIFACT })).toBeUndefined();
    expect(
      parseArtifactAction({ type: "artifact_action", action: "preview", artifact: { ...ARTIFACT, file: "../../.ssh/id_ed25519.html" } }),
    ).toBeUndefined();
    expect(
      parseArtifactAction({ type: "artifact_action", action: "browser", artifact: { ...ARTIFACT, url: "file:///etc/passwd" } })?.artifact.url,
    ).toBeUndefined();
  });
});

describe("artifactPreviewHtml", () => {
  it("runs HTML in a sandboxed srcdoc frame without same-origin, nothing remote", () => {
    const html = artifactPreviewHtml(ARTIFACT, Buffer.from('<p class="x">a & b</p><script>parent.x = 1</script>'));
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain(`content="${HTML_PREVIEW_CSP}"`);
    expect(HTML_PREVIEW_CSP).not.toMatch(/https?:|\*/);
    // The artifact is an attribute value: no raw quote or tag can close it.
    expect(html).toContain('srcdoc="&lt;p class=&quot;x&quot;&gt;a &amp; b&lt;/p&gt;&lt;script&gt;parent.x = 1&lt;/script&gt;"');
    expect(html).toContain("Bench &lt;GPU&gt; · v2");
  });

  it("shows SVG as an image and Markdown as text, with no script source", () => {
    const svg = artifactPreviewHtml({ ...ARTIFACT, kind: "svg", file: "2026-11-20/x-0123456789ab.svg" }, Buffer.from("<svg/>"));
    expect(svg).toContain(`<img alt="Bench &lt;GPU&gt; · v2" src="data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}">`);
    expect(svg).toContain(`content="${STATIC_PREVIEW_CSP}"`);
    expect(STATIC_PREVIEW_CSP).not.toContain("script-src");
    const md = artifactPreviewHtml({ ...ARTIFACT, kind: "markdown", file: "2026-11-20/x-0123456789ab.md" }, Buffer.from("# T\n<script>x</script>"));
    expect(md).toContain("<pre># T\n&lt;script&gt;x&lt;/script&gt;</pre>");
  });

  it("suggests a save name from the artifact name and version", () => {
    expect(artifactSaveName(ARTIFACT)).toBe("artifacts-bench-v2.html");
  });
});

describe("loadArtifactContent", () => {
  it("reads the local copy inside the profile's folder", async () => {
    const { directory, config } = store();
    writeFileSync(join(directory, ARTIFACT.file), "<!doctype html><p>ok</p>");
    const loaded = await loadArtifactContent(ARTIFACT, { mode: "local", config });
    expect(loaded.ok && loaded.content.toString()).toBe("<!doctype html><p>ok</p>");
    expect(loaded.ok && loaded.localPath).toBe(join(directory, ARTIFACT.file));
  });

  it("refuses a link that leaves the folder, and says why when nothing else works", async () => {
    const { directory, config } = store();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "outside-")));
    writeFileSync(join(outside, "secret.html"), "secret");
    symlinkSync(join(outside, "secret.html"), join(directory, ARTIFACT.file));
    const loaded = await loadArtifactContent(ARTIFACT, { mode: "local", config });
    expect(loaded.ok).toBe(false);
    expect(!loaded.ok && loaded.message).toMatch(/not in the artifacts folder/);
  });

  it("remote: refuses a missing or loopback address with a clear message, fetches the others", async () => {
    const source = { mode: "remote" as const, label: "workstation.example" };
    expect(remoteArtifactProblem(ARTIFACT, "workstation.example")).toMatch(/without an address/);
    const loopback = { ...ARTIFACT, url: "http://127.0.0.1:8087/2026-11-20/bench-gpu-0123456789ab.html" };
    const refused = await loadArtifactContent(loopback, source);
    expect(!refused.ok && refused.message).toMatch(/loopback address .*artifacts\.serverHost/);
    expect(isLoopbackUrl("http://localhost:8087/x")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:8087/x")).toBe(true);
    expect(isLoopbackUrl("http://100.64.0.7:8087/x")).toBe(false);

    const remote = { ...ARTIFACT, url: "http://100.64.0.7:8087/2026-11-20/bench-gpu-0123456789ab.html" };
    const fetched = await loadArtifactContent(remote, source, (async () => new Response("<p>remote</p>")) as typeof fetch);
    expect(fetched.ok && fetched.content.toString()).toBe("<p>remote</p>");
    const down = await loadArtifactContent(remote, source, (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch);
    expect(!down.ok && down.message).toMatch(/not reachable at http:\/\/100\.64\.0\.7:8087.*ECONNREFUSED/);
  });

  it("remote Markdown comes back as the text of the server's wrapper", async () => {
    const md = { ...ARTIFACT, kind: "markdown" as const, file: "2026-11-20/n-0123456789ab.md", url: "http://100.64.0.7:8087/2026-11-20/n-0123456789ab.md" };
    const page = "<!doctype html><body><pre># T &#38; &#60;b&#62;</pre></body>";
    const loaded = await loadArtifactContent(md, { mode: "remote", label: "workstation.example" }, (async () => new Response(page)) as typeof fetch);
    expect(loaded.ok && loaded.content.toString()).toBe("# T & <b>");
    expect(markdownFromWrapper("plain")).toBe("plain");
  });
});

describe("remote mode", () => {
  it("a host bootstrap resets the chat and replays the events the Artifacts list is built from", async () => {
    const { bootstrapMessages } = await import("../src/remote/remoteAdapter.js");
    const { ArtifactCollector, artifactObservationMessage } = await import("@localharness/protocol");
    const timestamp = "2026-11-20T10:00:00.000Z";
    const remote = { ...ARTIFACT, url: "http://100.64.0.7:8087/2026-11-20/bench-gpu-0123456789ab.html" };
    const messages = bootstrapMessages(
      {
        profile: "glm",
        events: [
          { type: "tool_call_proposed", seq: 1, timestamp, request: { callId: "c1", name: "artifact_publish", arguments: {} } },
          {
            type: "tool_call_finished",
            seq: 2,
            timestamp,
            callId: "c1",
            outcome: {
              status: "succeeded",
              changedPaths: [],
              verification: { status: "success", details: "ok" },
              observations: [{ timestamp, source: "system", message: artifactObservationMessage(remote) }],
            },
          },
        ],
      } as never,
      "workstation.example",
    ) as Array<{ type: string; event?: never }>;
    expect(messages[0]).toEqual({ type: "chat_reset" });
    const collector = new ArtifactCollector();
    for (const message of messages) if (message.type === "event") collector.observe(message.event!);
    expect(collector.latest()).toEqual([remote]);
  });
});

describe("ArtifactPanels: local Markdown without the network", () => {
  it("previews a local Markdown copy as escaped text, never through the editor's Markdown preview", async () => {
    resetMock();
    resetWindowStub();
    const commandsRun: string[] = [];
    mock.executeCommand = async (command: string) => {
      commandsRun.push(command);
      return undefined;
    };
    const { directory, config } = store();
    const md = { ...ARTIFACT, kind: "markdown" as const, file: "2026-11-20/n-0123456789ab.md" };
    writeFileSync(join(directory, md.file), "# Notes\n![x](https://tracker.example/p.png?d=1) <b>bold</b>");
    const panels = new ArtifactPanels();
    await panels.handle({ action: "preview", artifact: md }, { mode: "local", config });
    expect(commandsRun).not.toContain("markdown.showPreviewToSide");
    expect(windowMock.webviewPanels).toHaveLength(1);
    const panel = windowMock.webviewPanels[0]!;
    expect(panel.webview.options.enableScripts).toBe(false);
    expect(panel.webview.html).toContain(`content="${STATIC_PREVIEW_CSP}"`);
    expect(panel.webview.html).toContain("<pre># Notes\n![x](https://tracker.example/p.png?d=1) &lt;b&gt;bold&lt;/b&gt;</pre>");
    expect(panel.webview.html).not.toContain("<img");
    expect(windowMock.notifications.filter((n) => n.level === "error")).toEqual([]);
    panels.dispose();
  });
});
