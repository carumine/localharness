/**
 * consult_expert through the editor (`consult.editor: claude-code`): the
 * dossier goes to a file, the request is handed to a fake Claude Code bridge,
 * and the answer comes back from the file the bridge's "user" writes.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { waitForAnswer, writeEditorRequest, type EditorConsultRequest } from "../src/consult/editor.js";
import { consultExpertTool } from "../src/consult/tool.js";

const SESSION = "0b6f2a4e-8c1d-4e55-9a3b-7d2f61c0e8a4";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "consult-ed-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "t@t.test");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "init");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\nconst token = 'sk-very-secret';\n");
  return dir;
}

const config = (extra: Record<string, unknown> = {}) => ({
  editor: "claude-code" as const,
  maxCalls: 2,
  timeoutMs: 5_000,
  maxDiffChars: 10_000,
  ...extra,
});

describe("consult_expert through the editor", () => {
  it("writes the dossier, opens the request and returns the answer file as advice", async () => {
    const workspace = repo();
    const consultDirectory = mkdtempSync(join(tmpdir(), "consult-dir-"));
    const opened: EditorConsultRequest[] = [];
    const tool = consultExpertTool(workspace, config({ session: SESSION }), {
      consultDirectory,
      pollMs: 10,
      editor: async (request) => {
        opened.push(request);
        // The user sends the request; Claude Code writes its advice a moment later.
        setTimeout(() => writeFileSync(request.answerPath, "Extract the parser first, then test it.\n"), 30);
      },
    });
    const raw = await tool.execute({ question: "How should I split the module?", paths: ["a.ts"] });

    expect(raw.error).toBeUndefined();
    expect(opened).toHaveLength(1);
    const request = opened[0]!;
    expect(request.session).toBe(SESSION);
    expect(request.requestPath.startsWith(consultDirectory)).toBe(true);
    expect(request.prompt).toContain(request.requestPath);
    expect(request.prompt).toContain(request.answerPath);
    expect(request.prompt).toContain(workspace);

    const dossier = readFileSync(request.requestPath, "utf8");
    expect(dossier).toContain("How should I split the module?");
    expect(dossier).toContain("- a.ts");
    expect(dossier).toContain(`Write your advice, and only that, to ${request.answerPath}`);
    expect(dossier).toContain("export const a = 2;");
    expect(dossier).not.toContain("sk-very-secret");

    const text = raw.observations.map((o) => o.message).join("\n");
    expect(text).toContain("ADVICE from Claude Code in the editor (session 0b6f2a4e");
    expect(text).toContain("Extract the parser first");
    expect((await tool.verify({}, raw)).status).toBe("success");
  });

  it("deletes the exchange folder once answered when the chat is not recorded", async () => {
    const consultDirectory = mkdtempSync(join(tmpdir(), "consult-dir-"));
    let requestPath = "";
    let recording = false;
    const tool = consultExpertTool(repo(), config(), {
      consultDirectory,
      pollMs: 10,
      keepExchange: () => recording,
      editor: async (request) => {
        requestPath = request.requestPath;
        setTimeout(() => writeFileSync(request.answerPath, "Advice.\n"), 30);
      },
    });
    const raw = await tool.execute({ question: "Unrecorded?" });
    expect(raw.error).toBeUndefined();
    expect(raw.observations.map((o) => o.message).join("\n")).toContain("Advice.");
    expect(existsSync(requestPath)).toBe(false);
    expect(readdirSync(consultDirectory)).toEqual([]);

    // Recorded again: the folder is kept for audit, as before.
    recording = true;
    await tool.execute({ question: "Recorded?" });
    expect(readdirSync(consultDirectory)).toHaveLength(1);
  });

  it("gives up after the budget when nobody sends the request", async () => {
    const tool = consultExpertTool(repo(), config({ timeoutMs: 100 }), {
      consultDirectory: mkdtempSync(join(tmpdir(), "consult-dir-")),
      pollMs: 10,
      editor: async () => undefined,
    });
    const raw = await tool.execute({ question: "Anyone there?" });
    expect(raw.error?.code).toBe("CONSULT_TIMEOUT");
  });

  it("reports a bridge that cannot open Claude Code, and a host without a bridge", async () => {
    const consultDirectory = mkdtempSync(join(tmpdir(), "consult-dir-"));
    const failing = consultExpertTool(repo(), config(), {
      consultDirectory,
      editor: async () => {
        throw new Error("the Claude Code extension is not installed");
      },
    });
    const raw = await failing.execute({ question: "Q?" });
    expect(raw.error?.code).toBe("CONSULT_FAILED");
    expect(raw.error?.message).toContain("not installed");

    const none = consultExpertTool(repo(), config(), { consultDirectory });
    expect((await none.execute({ question: "Q?" })).error?.code).toBe("CONSULT_NO_EDITOR");
  });

  it("stops waiting when the turn is cancelled", async () => {
    const controller = new AbortController();
    const tool = consultExpertTool(repo(), config(), {
      consultDirectory: mkdtempSync(join(tmpdir(), "consult-dir-")),
      pollMs: 10,
      editor: async () => {
        setTimeout(() => controller.abort(), 30);
      },
    });
    const raw = await tool.execute({ question: "Q?" }, { signal: controller.signal });
    expect(raw.error?.code).toBe("CANCELLED");
  });
});

describe("answer file", () => {
  it("is read only once it has stopped growing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "consult-dir-"));
    const exchange = await writeEditorRequest(directory, (answerPath) => `answer to ${answerPath}`);
    expect(readFileSync(exchange.requestPath, "utf8")).toBe(`answer to ${exchange.answerPath}`);
    writeFileSync(exchange.answerPath, "first half");
    setTimeout(() => writeFileSync(exchange.answerPath, "first half, second half"), 15);
    const waited = await waitForAnswer(exchange.answerPath, { timeoutMs: 2_000, pollMs: 25 });
    expect(waited).toEqual({ status: "answered", text: "first half, second half" });
  });
});
