/**
 * artifact_publish and the read-only artifacts server: a page is copied out
 * of the workspace to a host-computed path, verified on disk and in the
 * index, and served only as HTML from inside the artifacts folder.
 */

import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArtifactObservation } from "@localharness/protocol";
import {
  ARTIFACT_PAGE_CSP,
  ARTIFACT_STATIC_CSP,
  artifactServerStatus,
  startArtifactServer,
  stopArtifactServer,
} from "../src/artifacts/server.js";
import {
  artifactKindOf,
  artifactName,
  artifactSlug,
  readArtifactIndex,
  resolveWithinArtifacts,
} from "../src/artifacts/store.js";
import { artifactsPromptBlock } from "../src/artifacts/prompt.js";
import { createArtifactTools } from "../src/artifacts/tools.js";
import type { RawExecution } from "@localharness/protocol";

function published(raw: RawExecution) {
  const line = raw.observations.find((o) => o.source === "system")?.message ?? "";
  return parseArtifactObservation(line);
}

const PAGE = "<!doctype html><html><head><title>Bench GPU</title></head><body><p>ok</p></body></html>";

function dirs(): { workspace: string; artifacts: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "artifacts-")));
  const workspace = join(root, "ws");
  const artifacts = join(root, "store");
  mkdirSync(workspace);
  return { workspace, artifacts };
}

function get(
  url: string,
  method = "GET",
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const opened: string[] = [];
afterEach(async () => {
  for (const directory of opened.splice(0)) await stopArtifactServer(directory);
});

describe("artifact_publish", () => {
  it("copies a workspace page to a dated, hashed path and verifies it", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "report.html"), PAGE);
    const [tool] = createArtifactTools({ workspaceRoot: workspace, directory: artifacts });
    expect(tool!.spec.category).toBe("artifacts");
    const raw = await tool!.execute({ path: "report.html", description: "misure" });
    const text = raw.observations.map((o) => o.message).join("\n");
    expect(text).toContain('published "Bench GPU"');
    expect(text).toContain("no artifacts server is reachable");
    expect(raw.changedPaths).toEqual([]);
    expect((await tool!.verify({ path: "report.html" }, raw)).status).toBe("success");
    const index = await readArtifactIndex(artifacts);
    expect(index.artifacts).toHaveLength(1);
    expect(index.artifacts[0]!.file).toMatch(/^\d{4}-\d{2}-\d{2}\/bench-gpu-[0-9a-f]{12}\.html$/);
    expect(index.artifacts[0]!.description).toBe("misure");
  });

  it("refuses files outside the workspace and files that are no artifact", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "notes.txt"), "plain text");
    writeFileSync(join(workspace, "fake.svg"), "not a drawing");
    writeFileSync(join(workspace, "blob.md"), Buffer.from([0x23, 0x00, 0x01]));
    const [tool] = createArtifactTools({ workspaceRoot: workspace, directory: artifacts });
    const outside = await tool!.execute({ path: "../store/x.html" });
    expect(outside.observations.some((o) => o.source === "stderr" || /outside|escape/i.test(o.message))).toBe(true);
    for (const path of ["notes.txt", "fake.svg", "blob.md"]) {
      const refused = await tool!.execute({ path });
      expect(refused.observations.map((o) => o.message).join("\n")).toMatch(/is not an HTML page, a Markdown document/);
      expect(published(refused)).toBeUndefined();
    }
    expect((await readArtifactIndex(artifacts)).artifacts).toEqual([]);
  });

  it("publishes Markdown and SVG with their own extension and kind", async () => {
    const { workspace, artifacts } = dirs();
    mkdirSync(join(workspace, "artifacts"));
    writeFileSync(join(workspace, "artifacts", "Note GPU.md"), "# Note\n\n- one\n");
    writeFileSync(
      join(workspace, "artifacts", "flow.svg"),
      '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    );
    const [tool] = createArtifactTools({ workspaceRoot: workspace, directory: artifacts });
    const md = published(await tool!.execute({ path: "artifacts/Note GPU.md" }));
    const svg = published(await tool!.execute({ path: "artifacts/flow.svg", title: "Flusso" }));
    expect(md).toMatchObject({ kind: "markdown", name: "artifacts-note-gpu", title: "Note GPU.md", version: 1 });
    expect(md!.file).toMatch(/\.md$/);
    expect(svg).toMatchObject({ kind: "svg", name: "artifacts-flow", title: "Flusso", version: 1 });
    expect(svg!.file).toMatch(/^\d{4}-\d{2}-\d{2}\/flusso-[0-9a-f]{12}\.svg$/);
    const index = await readArtifactIndex(artifacts);
    expect(index.artifacts.map((entry) => entry.source)).toEqual(["artifacts/Note GPU.md", "artifacts/flow.svg"]);
  });

  it("publishing the same path again is the next version, and every version stays", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "report.html"), PAGE);
    const [tool] = createArtifactTools({ workspaceRoot: workspace, directory: artifacts });
    const first = await tool!.execute({ path: "report.html" });
    writeFileSync(join(workspace, "report.html"), PAGE.replace("ok", "ok, rivisto"));
    const second = await tool!.execute({ path: "report.html" });
    const one = published(first)!;
    const two = published(second)!;
    expect([one.version, two.version]).toEqual([1, 2]);
    expect(two.name).toBe(one.name);
    expect(two.file).not.toBe(one.file);
    expect(second.observations[0]!.message).toMatch(/version 2 .*edit report\.html and publish the same path again/);
    expect((await tool!.verify({ path: "report.html" }, second)).status).toBe("success");
    expect((await readArtifactIndex(artifacts)).artifacts).toHaveLength(2);
    // Another file is another artifact.
    writeFileSync(join(workspace, "other.html"), PAGE);
    expect(published(await tool!.execute({ path: "other.html" }))!.version).toBe(1);
  });

  it("names and kinds come from the source path", () => {
    expect(artifactName("reports/Bench GPU.html")).toBe("reports-bench-gpu");
    expect(artifactName("a\\b.md")).toBe("a-b");
    const html = Buffer.from("<!doctype html><p>");
    expect(artifactKindOf("x.htm", html)).toBe("html");
    expect(artifactKindOf("x.txt", html)).toBe("html");
    expect(artifactKindOf("x.md", Buffer.from("plain"))).toBe("markdown");
    expect(artifactKindOf("x.svg", Buffer.from("<svg/>"))).toBe("svg");
    expect(artifactKindOf("x.svg", html)).toBeUndefined();
  });

  it("returns the server address when a resolver yields one", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "r.html"), PAGE);
    const [tool] = createArtifactTools({
      workspaceRoot: workspace,
      directory: artifacts,
      serverUrl: async () => "http://127.0.0.1:9/",
    });
    const raw = await tool!.execute({ path: "r.html", title: "Più misure" });
    expect(raw.observations.map((o) => o.message).join("\n")).toMatch(
      /open http:\/\/127\.0\.0\.1:9\/\d{4}-\d{2}-\d{2}\/piu-misure-[0-9a-f]{12}\.html/,
    );
  });

  it("slugs are ASCII and never empty", () => {
    expect(artifactSlug("Città & più")).toBe("citta-piu");
    expect(artifactSlug("!!!")).toBe("artifact");
  });
});

describe("artifacts server", () => {
  it("serves pages, the index and a listing, and nothing else", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "report.html"), PAGE);
    const [tool] = createArtifactTools({ workspaceRoot: workspace, directory: artifacts });
    await tool!.execute({ path: "report.html" });
    const file = (await readArtifactIndex(artifacts)).artifacts[0]!.file;

    const handle = await startArtifactServer({ directory: artifacts, host: "127.0.0.1", port: 0 });
    opened.push(artifacts);
    const status = await artifactServerStatus(artifacts);
    expect(status).toMatchObject({ running: true, own: true, url: handle.url });

    const page = await get(`${handle.url}/${file}`);
    expect(page.status).toBe(200);
    expect(page.body).toBe(PAGE);
    expect(page.headers["content-security-policy"]).toBe(ARTIFACT_PAGE_CSP);
    expect((await get(`${handle.url}/`)).body).toContain("Bench GPU");
    const listed = JSON.parse((await get(`${handle.url}/index.json`)).body).artifacts;
    expect(listed).toHaveLength(1);
    // No absolute path of this machine and no chat id on the network.
    expect(listed[0].workspace).toBeUndefined();
    expect(listed[0].sessionId).toBeUndefined();
    // Each HTML page runs in a sandbox with an opaque origin.
    expect(String(page.headers["content-security-policy"])).toContain("sandbox allow-scripts");
    // DNS rebinding: a foreign Host is refused, localhost on the same port answers.
    expect((await get(`${handle.url}/index.json`, "GET", { host: "evil.example" })).status).toBe(421);
    expect((await get(`${handle.url}/${file}`, "GET", { host: "127.0.0.1" })).status).toBe(421);
    expect((await get(`${handle.url}/index.json`, "GET", { host: `localhost:${handle.port}` })).status).toBe(200);
    // Bookkeeping, traversal and writes stay out.
    expect((await get(`${handle.url}/server.json`)).status).toBe(404);
    expect((await get(`${handle.url}/..%2F..%2Fetc%2Fpasswd.html`)).status).toBe(404);
    expect((await get(`${handle.url}/${file}`, "POST")).status).toBe(405);

    expect(await stopArtifactServer(artifacts)).toBe(true);
    expect((await artifactServerStatus(artifacts)).running).toBe(false);
  });

  it("serves SVG and Markdown without any script source", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "d.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    writeFileSync(join(workspace, "n.md"), "# Titolo\n<script>alert(1)</script>\n");
    const [tool] = createArtifactTools({ workspaceRoot: workspace, directory: artifacts });
    const svg = published(await tool!.execute({ path: "d.svg" }))!;
    const md = published(await tool!.execute({ path: "n.md" }))!;
    const handle = await startArtifactServer({ directory: artifacts, host: "127.0.0.1", port: 0 });
    opened.push(artifacts);
    const svgPage = await get(`${handle.url}/${svg.file}`);
    expect(svgPage.status).toBe(200);
    expect(svgPage.headers["content-type"]).toMatch(/^image\/svg\+xml/);
    expect(svgPage.headers["content-security-policy"]).toBe(ARTIFACT_STATIC_CSP);
    expect(ARTIFACT_STATIC_CSP).not.toMatch(/script-src/);
    const mdPage = await get(`${handle.url}/${md.file}`);
    expect(mdPage.headers["content-type"]).toMatch(/^text\/html/);
    expect(mdPage.headers["content-security-policy"]).toBe(ARTIFACT_STATIC_CSP);
    expect(mdPage.body).toContain("&#60;script&#62;alert(1)&#60;/script&#62;");
    expect(mdPage.body).not.toContain("<script>");
    const listing = (await get(`${handle.url}/`)).body;
    expect(listing).toContain("v1 · svg");
    expect(listing).toContain("v1 · markdown");
  });

  it("confines request paths to the folder, symlinks included", async () => {
    const { workspace, artifacts } = dirs();
    mkdirSync(artifacts);
    await expect(resolveWithinArtifacts(artifacts, "/../x.html")).rejects.toThrow();
    // A link inside the folder that points out of it serves nothing.
    writeFileSync(join(workspace, "secret.html"), "<!doctype html><p>secret</p>");
    symlinkSync(join(workspace, "secret.html"), join(artifacts, "link.html"));
    mkdirSync(join(artifacts, "2026-01-01"));
    symlinkSync(workspace, join(artifacts, "2026-01-01", "out"));
    await expect(resolveWithinArtifacts(artifacts, "/link.html")).rejects.toThrow(/outside/);
    const handle = await startArtifactServer({ directory: artifacts, host: "127.0.0.1", port: 0 });
    opened.push(artifacts);
    for (const path of [
      "/link.html",
      "/2026-01-01/out/secret.html",
      "/%2e%2e/ws/secret.html",
      "/..%5C..%5Cws%5Csecret.html",
      "/2026-01-01/%2e%2e/%2e%2e/ws/secret.html",
    ]) {
      const response = await get(`${handle.url}${path}`);
      expect(response.status, path).toBe(404);
      expect(response.body).not.toContain("secret");
    }
  });
});

describe("artifacts prompt block", () => {
  it("exists only for a profile with artifacts, and says when, how, update and never", () => {
    expect(artifactsPromptBlock(undefined)).toBeUndefined();
    const block = artifactsPromptBlock({ serverPort: 8087 })!;
    expect(block).toMatch(/artifact_publish/);
    expect(block).toMatch(/^When:/m);
    expect(block).toMatch(/same path/);
    expect(block).toMatch(/^Never: external scripts/m);
    // Short enough to pay on every request of a local model.
    expect(Buffer.byteLength(block, "utf8")).toBeLessThan(1_600);
  });
});
