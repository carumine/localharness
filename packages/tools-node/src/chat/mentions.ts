/**
 * @file mentions (M4): tokens like `@src/main.ts` in a user message are
 * expanded into fenced attachments appended to the message, so the model
 * sees real file content instead of guessing. The original token is kept
 * in place as the reference.
 *
 * Bounded like every tool result: at most MAX_MENTIONS files per message,
 * each at most MAX_MENTION_FILE_BYTES — an oversized file lands in
 * `skipped`, visibly, instead of silently flooding the model context.
 */

import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { readUtf8FileBounded, resolveRealWithinWorkspace, statKind } from "../common.js";

/** One workspace image attached by mention, ready for a multimodal turn. */
export interface MentionImage {
  /** Workspace-relative path as the user typed it. */
  path: string;
  /** Self-contained `data:image/...;base64,` URL. */
  dataUrl: string;
}

export interface MentionExpansion {
  /** Message text with attachments appended. */
  text: string;
  /** Workspace-relative paths that were attached. */
  attached: string[];
  /** Mentioned paths that could not be read (missing, dir, outside root, too large). */
  skipped: string[];
  /**
   * Image files ride separately from the prose: hosts forward them as
   * multimodal content parts when the server has a vision projector, or
   * report them as skipped when it is text-only.
   */
  images: MentionImage[];
}

/** Most files one message may attach; later mentions are skipped, not hidden. */
const MAX_MENTIONS = 16;
/** Per-file byte cap; a larger file is skipped (visible in `skipped`). */
const MAX_MENTION_FILE_BYTES = 256 * 1024;
/** Most images one message may attach (each costs many vision tokens). */
const MAX_IMAGE_MENTIONS = 16;
/**
 * Per-image binary cap: 4 MiB grows to ~5.6 MiB as a base64 data URL,
 * staying under the extension's 6 MiB per-image transcript guard.
 */
export const MAX_IMAGE_MENTION_BYTES = 4 * 1024 * 1024;

/**
 * Formats llama.cpp's multimodal loader actually decodes (stb_image).
 * WebP is deliberately absent — attaching it would fail server-side later.
 */
export const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

/** Match `@path` or the picker-friendly `@{path with spaces}` form. */
const MENTION_PATTERN = /(?:^|\s)@(?:\{([^}\r\n]+)\}|([^\s@]+))/g;

/** Trailing punctuation is prose, not path: `look at @README.md.` */
function stripTrailingPunctuation(candidate: string): string {
  return candidate.replace(/[.,;:!?)"'\]]+$/, "");
}

/**
 * Fence one attachment with more backticks than any run inside it, so file
 * content containing ``` can never terminate its own block and leak into the
 * surrounding message as apparent prose.
 *
 * Exported because an uploaded document needs exactly the same guarantee as a
 * mentioned file: the two must not drift into different fencing rules.
 */
export function fencedBlock(label: string, content: string): string {
  const longestRun = (content.match(/`+/g) ?? []).reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `[${label}]\n${fence}\n${content}\n${fence}`;
}

/**
 * Expand each distinct @path at most once and append successful reads after the
 * user's original prose. Failures remain visible in `skipped` but do not abort
 * the whole message, which lets the host explain missing context without
 * silently replacing the user's request.
 */
export async function expandFileMentions(
  text: string,
  workspaceRoot: string,
): Promise<MentionExpansion> {
  const attached: string[] = [];
  const skipped: string[] = [];
  const blocks: string[] = [];
  const images: MentionImage[] = [];
  const seen = new Set<string>();

  for (const match of text.matchAll(MENTION_PATTERN)) {
    const braced = match[1];
    const relPath = braced ?? stripTrailingPunctuation(match[2] ?? "");
    if (relPath === "" || seen.has(relPath)) continue;
    // `@mcp:server:uri` tokens belong to expandMcpMentions, not to the
    // filesystem: reporting them as unreadable paths would be noise.
    if (relPath.startsWith("mcp:")) continue;
    seen.add(relPath);

    if (attached.length >= MAX_MENTIONS) {
      skipped.push(relPath);
      continue;
    }
    try {
      const absolute = await resolveRealWithinWorkspace(workspaceRoot, relPath);
      if ((await statKind(absolute)) !== "file") {
        skipped.push(relPath);
        continue;
      }
      const imageMime = IMAGE_MIME_BY_EXTENSION[extname(relPath).toLowerCase()];
      if (imageMime !== undefined) {
        // Images become multimodal parts, never fenced text: base64 dumped
        // into prose would only burn context without being decodable.
        if (
          images.length >= MAX_IMAGE_MENTIONS ||
          (await stat(absolute)).size > MAX_IMAGE_MENTION_BYTES
        ) {
          skipped.push(relPath);
          continue;
        }
        const bytes = await readFile(absolute);
        images.push({
          path: relPath,
          dataUrl: `data:${imageMime};base64,${bytes.toString("base64")}`,
        });
        attached.push(relPath);
        continue;
      }
      const content = await readUtf8FileBounded(absolute, MAX_MENTION_FILE_BYTES);
      // Binary content (NUL bytes, invalid UTF-8) attached as prose would
      // only feed the model garbage; skip it visibly instead.
      if (content.includes("\0") || content.includes("�")) {
        skipped.push(relPath);
        continue;
      }
      blocks.push(fencedBlock(`file: ${relPath}`, content));
      attached.push(relPath);
    } catch {
      skipped.push(relPath);
    }
  }

  return {
    text: blocks.length ? `${text}\n\n${blocks.join("\n\n")}` : text,
    attached,
    skipped,
    images,
  };
}

/** How hosts hand the MCP runtime's resource reader to the expander. */
export interface McpMentionReader {
  readResource(
    server: string,
    uri: string,
  ): Promise<{ text: string; truncated: boolean }>;
}

export interface McpMentionExpansion {
  /** Fenced attachment blocks, ready to append to the outgoing message. */
  blocks: string[];
  /** `server:uri` labels that were attached. */
  attached: string[];
  /** `server:uri — reason` labels for mentions that could not be read. */
  skipped: string[];
}

/** Most resources one message may attach; later mentions are skipped. */
const MAX_MCP_MENTIONS = 8;

/**
 * Match `@mcp:server:uri` (server names follow the config's identifier
 * discipline; the uri is everything to the next whitespace).
 */
const MCP_MENTION_PATTERN = /(?:^|\s)@mcp:([A-Za-z0-9_][A-Za-z0-9_-]*):(\S+)/g;

/**
 * Expand `@mcp:server:uri` mentions into fenced resource attachments.
 * IMPORTANT: hosts must scan the user's ORIGINAL prose, never text that
 * already carries attachments — a mention smuggled inside attached file
 * content must not trigger an external read the user did not type.
 */
export async function expandMcpMentions(
  text: string,
  reader: McpMentionReader,
): Promise<McpMentionExpansion> {
  const blocks: string[] = [];
  const attached: string[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();

  for (const match of text.matchAll(MCP_MENTION_PATTERN)) {
    const server = match[1] ?? "";
    const uri = stripTrailingPunctuation(match[2] ?? "");
    if (server === "" || uri === "") continue;
    const label = `${server}:${uri}`;
    if (seen.has(label)) continue;
    seen.add(label);

    if (attached.length >= MAX_MCP_MENTIONS) {
      skipped.push(`${label} — mention cap (${MAX_MCP_MENTIONS}) reached`);
      continue;
    }
    try {
      const resource = await reader.readResource(server, uri);
      blocks.push(fencedBlock(`mcp resource ${server}: ${uri}`, resource.text));
      attached.push(label);
    } catch (error) {
      skipped.push(
        `${label} — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { blocks, attached, skipped };
}
