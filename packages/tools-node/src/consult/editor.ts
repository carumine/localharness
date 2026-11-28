/**
 * consult_expert through the editor: the Claude Code extension of the same
 * VS Code window is the consultant.
 *
 * The two extensions share no API for "ask and get an answer back", so the
 * exchange goes through two files under ~/.localharness/consult/<id>/:
 *
 * 1. the host writes `request.md`, the same dossier the other consultants get;
 * 2. the VS Code host opens a Claude Code tab (a new conversation, or the
 *    session the profile names) with a short request PREFILLED in its input:
 *    Claude Code does not send it by itself, the user reads it and presses
 *    Enter — nothing leaves the machine without them;
 * 3. Claude Code reads the dossier and the repository with its own tools and
 *    writes its advice to `answer.md`;
 * 4. this tool waits for that file (bounded by `consult.timeoutMs`, cancelled
 *    with the turn) and hands its text to the local model as advice.
 *
 * The files live outside the workspace, beside the transcripts: they never
 * enter `git diff`, the mutation checks, or the next consultation's dossier.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface EditorConsultRequest {
  /** The text prefilled in Claude Code's input: the user reads it and sends it. */
  prompt: string;
  /** The Claude Code session to continue; absent, a new conversation. */
  session?: string;
  /** The dossier, and the file the answer must be written to (for the host's notice). */
  requestPath: string;
  answerPath: string;
}

/**
 * Opens the request in the editor's consultant. Supplied by the VS Code host;
 * throws when the extension is missing or the tab cannot be opened.
 */
export type EditorConsultant = (request: EditorConsultRequest) => Promise<void>;

/** ~/.localharness/consult: one folder per consultation, kept for audit. */
export function defaultConsultDirectory(): string {
  return join(homedir(), ".localharness", "consult");
}

export interface EditorExchange {
  id: string;
  requestPath: string;
  answerPath: string;
}

/**
 * Create the consultation folder and write the dossier; `dossier` receives
 * the answer path so the dossier can name it.
 */
export async function writeEditorRequest(
  directory: string,
  dossier: (answerPath: string) => string,
  now = new Date(),
): Promise<EditorExchange> {
  const stamp = now.toISOString().replace(/[-:]/gu, "").replace("T", "-").slice(0, 15);
  const id = `${stamp}-${randomBytes(2).toString("hex")}`;
  const folder = join(directory, id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const requestPath = join(folder, "request.md");
  const answerPath = join(folder, "answer.md");
  await writeFile(requestPath, dossier(answerPath), { encoding: "utf8", mode: 0o600 });
  return { id, requestPath, answerPath };
}

/**
 * Delete one consultation folder (dossier and answer). Used when the chat is
 * not recorded: the exchange is kept for audit only when the chat itself is.
 */
export async function removeEditorExchange(exchange: EditorExchange): Promise<void> {
  await rm(dirname(exchange.requestPath), { recursive: true, force: true });
}

/** The short text prefilled in Claude Code's input. */
export function editorPrompt(exchange: EditorExchange, workspaceRoot: string): string {
  return (
    `LocalHarness asks for advice (consultation ${exchange.id}). ` +
    `Read ${exchange.requestPath} (the local model's question, the files it points to and its current diff, ` +
    `for the repository ${workspaceRoot}), then write your advice, and only that, to ${exchange.answerPath}. ` +
    `Change nothing else: LocalHarness is waiting for that file.`
  );
}

export type AnswerWait =
  | { status: "answered"; text: string }
  | { status: "timeout" }
  | { status: "cancelled" };

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Wait until the answer file exists, is not empty and has stopped growing
 * (same size and mtime on two polls in a row), then read it.
 */
export async function waitForAnswer(
  answerPath: string,
  options: { timeoutMs: number; pollMs?: number; signal?: AbortSignal },
): Promise<AnswerWait> {
  const pollMs = options.pollMs ?? 1_000;
  const deadline = Date.now() + options.timeoutMs;
  let last: { size: number; mtimeMs: number } | undefined;
  for (;;) {
    if (options.signal?.aborted) return { status: "cancelled" };
    const seen = await stat(answerPath).then(
      (s) => ({ size: s.size, mtimeMs: s.mtimeMs }),
      () => undefined,
    );
    if (seen && seen.size > 0) {
      if (last && last.size === seen.size && last.mtimeMs === seen.mtimeMs) {
        const text = await readFile(answerPath, "utf8");
        if (text.trim() !== "") return { status: "answered", text };
      }
      last = seen;
    }
    if (Date.now() >= deadline) return { status: "timeout" };
    await pause(Math.min(pollMs, Math.max(0, deadline - Date.now())), options.signal);
  }
}
