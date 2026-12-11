/**
 * Input sanitation and human-facing summaries for the chat view. Nothing here
 * decides whether an action is allowed or succeeded — it only bounds what may
 * enter the transcript from the renderer, and describes proposals to the user.
 */

import type { ToolCallRequest } from "@localharness/protocol";

/** Most images a single user turn may carry. */
export const MAX_IMAGES_PER_MESSAGE = 16;
/**
 * Per-image byte ceiling for the decoded base64 payload. The webview already
 * downscales screenshots, so this only guards against a compromised renderer
 * posting an oversized data URL into the transcript.
 */
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

export const IMAGE_UNSUPPORTED_TEXT =
  "This server is text-only. Start llama.cpp with the vision64k profile " +
  "(--mmproj) to send images; your draft was kept.";

/**
 * Accept only what a genuine pasted/attached screenshot looks like: a small
 * set of inline `data:image/<type>;base64,` URLs within a byte budget. Anything
 * else (remote URLs, non-image data, oversized payloads, non-strings) is
 * dropped before it can reach the model context or the append-only transcript.
 */
export function sanitizeImages(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const clean: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) continue;
    if (Buffer.byteLength(value, "utf8") > MAX_IMAGE_BYTES) continue;
    clean.push(value);
    if (clean.length >= MAX_IMAGES_PER_MESSAGE) break;
  }
  return clean.length ? clean : undefined;
}

/**
 * Summarize a mutating proposal without dumping arbitrarily large model JSON
 * into a modal. The detail is explanatory only; the complete arguments remain
 * available in the append-only transcript for audit.
 */
export function confirmationDetail(request: ToolCallRequest): string {
  const path = request.arguments.path;
  if (typeof path === "string") {
    const content = request.arguments.content;
    return typeof content === "string"
      ? `Path: ${path}\nContent: ${Buffer.byteLength(content, "utf8")} bytes`
      : `Path: ${path}`;
  }
  const command = request.arguments.command;
  if (typeof command === "string") {
    const compact = command.length > 500 ? `${command.slice(0, 500)}…` : command;
    const cwd = typeof request.arguments.cwd === "string"
      ? request.arguments.cwd
      : ".";
    const timeout = typeof request.arguments.timeout_ms === "number"
      ? `\nTimeout: ${request.arguments.timeout_ms} ms`
      : "";
    return `Command:\n${compact}\nWorking directory: ${cwd}${timeout}`;
  }
  return "This operation changes the workspace and cannot be reviewed as an edit.";
}

/** Render inert escaped HTML for startup failures before the full UI is safe. */
export function simpleMessageHtml(text: string): string {
  return `<!DOCTYPE html><html><body style="font-family: var(--vscode-font-family); padding: 12px;">${text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")}</body></html>`;
}
