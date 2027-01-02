/**
 * Inputs chosen to be hostile rather than representative.
 *
 * A tool that behaves well on a repository somebody curated says nothing about
 * a repository somebody attacked, or simply a repository with one enormous
 * generated file in it. The failure to avoid is not the error — it is the
 * unbounded read, the escaped path, or the observation that arrives in the
 * model's context carrying control characters and megabytes.
 */

import { chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readFileTool } from "../src/filesystem/readFile.js";
import { searchTextTool } from "../src/filesystem/searchText.js";
import { resolveShell, runCommandTool } from "../src/execution/runCommand.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-hostile-"));
}

const shell = () => resolveShell(process.platform === "win32" ? "powershell" : "sh");

describe("hostile workspace content", () => {
  it("refuses a file larger than the read bound instead of buffering it", async () => {
    const root = await workspace();
    // Ten megabytes of one repeated line: the shape of a generated bundle or
    // a log somebody committed.
    await writeFile(join(root, "huge.txt"), "x".repeat(10 * 1024 * 1024), "utf8");
    const raw = await readFileTool(root).execute({ path: "huge.txt" });
    const rendered = raw.observations.map((observation) => observation.message).join("");
    // Either bounded or refused; never the whole file in the model's context.
    expect(rendered.length).toBeLessThan(1024 * 1024);
  });

  it("does not follow a link that points outside the workspace", async ({ skip }) => {
    const root = await workspace();
    const outside = await mkdtemp(join(tmpdir(), "localharness-outside-"));
    await writeFile(join(outside, "secret.txt"), "SEGRETO", "utf8");
    try {
      await symlink(outside, join(root, "link"), "junction");
    } catch {
      skip(); // unprivileged Windows: the platform, not the product, decides
      return;
    }
    const raw = await readFileTool(root).execute({ path: "link/secret.txt" });
    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    expect(raw.error?.message).toContain("run_command");
    const search = await searchTextTool(root).execute({ query: "SEGRETO" });
    const rendered = search.observations.map((observation) => observation.message).join("");
    // The query is echoed back, so its presence proves nothing: what must be
    // absent is a MATCH, and a file scanned through the link at all.
    const result = JSON.parse(rendered) as { results: unknown[]; filesScanned: number };
    expect(result.results).toEqual([]);
    expect(result.filesScanned).toBe(0);
  });

  it("reports an unreadable file as an error, not as an empty one", async ({ skip }) => {
    if (process.platform === "win32") {
      skip(); // chmod is advisory here; the equivalent needs an ACL, not a mode
      return;
    }
    const root = await workspace();
    const path = join(root, "locked.txt");
    await writeFile(path, "contenuto", "utf8");
    await chmod(path, 0o000);
    const raw = await readFileTool(root).execute({ path: "locked.txt" });
    // An empty answer would be read by the model as "the file is empty", which
    // is a different and false statement.
    expect(raw.error).toBeDefined();
  });

  it("keeps a deep tree from turning one search into an unbounded scan", async () => {
    const root = await workspace();
    let current = root;
    for (let depth = 0; depth < 40; depth += 1) {
      current = join(current, `livello-${depth}`);
      await mkdir(current, { recursive: true });
      await writeFile(join(current, "file.ts"), "export const ago = 'trovami';\n", "utf8");
    }
    const raw = await searchTextTool(root).execute({ query: "trovami", max_results: 5 });
    expect(raw.error).toBeUndefined();
    const rendered = raw.observations.map((observation) => observation.message).join("");
    // The bound is declared in the result, not enforced by silence.
    expect(rendered.length).toBeLessThan(128 * 1024);
    expect(rendered).toContain("truncated");
  });
});

describe("hostile command output", () => {
  it("bounds a command that floods stdout and says how much it dropped", async () => {
    const root = await workspace();
    const command =
      process.platform === "win32"
        ? "1..20000 | ForEach-Object { 'line ' + $_ }"
        : "for i in $(seq 1 20000); do echo line $i; done";
    const raw = await runCommandTool(root, shell()).execute({ command, timeoutMs: 60_000 });
    const rendered = raw.observations.map((observation) => observation.message).join("");
    expect(rendered.length).toBeLessThan(64 * 1024);
    // Truncation that does not announce itself is indistinguishable from a
    // command that produced less than it did.
    expect(rendered).toContain("truncated");
  }, 90_000);

  it("keeps a non-zero exit non-zero however loud the command was", async () => {
    const root = await workspace();
    const command =
      process.platform === "win32"
        ? "Write-Output 'all good'; exit 3"
        : "echo 'all good'; exit 3";
    const raw = await runCommandTool(root, shell()).execute({ command });
    expect(raw.error?.code).toBe("EXIT_NONZERO");
    expect(raw.verificationHint?.exitCode).toBe(3);
    const verification = await runCommandTool(root, shell()).verify({ command }, raw);
    expect(verification.status).toBe("failure");
  }, 60_000);
});
