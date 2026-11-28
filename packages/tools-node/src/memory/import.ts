/**
 * Import memories written as Markdown files with a front matter — the format
 * Claude Code keeps its memory in — into a memory backend:
 *
 *     ---
 *     name: workstation
 *     description: one line, used to decide relevance
 *     metadata:
 *       type: user | feedback | project | reference
 *     ---
 *     the memory itself
 *
 * Saving under an existing name replaces it, so an import can be repeated to
 * bring the store up to date. An index file (MEMORY.md) and files without a
 * front matter are skipped and reported, never guessed.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryBackend } from "./backend.js";
import {
  MAX_MEMORY_BODY_CHARS,
  MAX_MEMORY_DESCRIPTION_CHARS,
  memoryName,
  type MemoryInput,
  type MemoryKind,
} from "./store.js";

const IMPORT_KINDS: readonly MemoryKind[] = ["user", "feedback", "project", "reference"];

export interface ParsedMemoryFile {
  input: Omit<MemoryInput, "workspace">;
  /** A file the import leaves out, and why. */
  skipped?: string;
}

/** Parse one Markdown memory; `skipped` instead of an input when it is not one. */
export function parseMemoryMarkdown(fileName: string, text: string, defaultKind: MemoryKind = "project"): ParsedMemoryFile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(text);
  if (!match) return { input: empty(), skipped: `${fileName}: no front matter` };
  const front = match[1]!;
  const body = match[2]!.trim();
  const field = (key: string): string | undefined => {
    const line = new RegExp(`^\\s*${key}:\\s*(.+)$`, "mu").exec(front)?.[1]?.trim();
    return line === undefined ? undefined : line.replace(/^["']|["']$/gu, "");
  };
  const name = field("name") ?? fileName.replace(/\.md$/u, "");
  const description = field("description");
  const typeField = field("type");
  const kind = typeField && (IMPORT_KINDS as readonly string[]).includes(typeField) ? (typeField as MemoryKind) : defaultKind;
  if (!description) return { input: empty(), skipped: `${fileName}: no description in the front matter` };
  if (body === "") return { input: empty(), skipped: `${fileName}: empty body` };
  return {
    input: {
      name: memoryName(name),
      kind,
      description: description.replace(/\s+/gu, " ").slice(0, MAX_MEMORY_DESCRIPTION_CHARS),
      body: body.length > MAX_MEMORY_BODY_CHARS ? `${body.slice(0, MAX_MEMORY_BODY_CHARS - 1)}…` : body,
    },
  };
}

function empty(): Omit<MemoryInput, "workspace"> {
  return { name: "", kind: "project", description: "", body: "" };
}

export interface ImportReport {
  saved: string[];
  updated: string[];
  skipped: string[];
}

/** Import every `.md` of a directory; `workspace` undefined saves them as global. */
export async function importMemoryDirectory(
  backend: MemoryBackend,
  directory: string,
  options: { workspace?: string; defaultKind?: MemoryKind } = {},
): Promise<ImportReport> {
  const report: ImportReport = { saved: [], updated: [], skipped: [] };
  const names = (await readdir(directory)).filter((n) => n.endsWith(".md")).sort();
  for (const fileName of names) {
    if (fileName.toUpperCase() === "MEMORY.MD") {
      report.skipped.push(`${fileName}: index file`);
      continue;
    }
    const text = await readFile(join(directory, fileName), "utf8");
    const parsed = parseMemoryMarkdown(fileName, text, options.defaultKind);
    if (parsed.skipped) {
      report.skipped.push(parsed.skipped);
      continue;
    }
    const result = await backend.save({ ...parsed.input, ...(options.workspace ? { workspace: options.workspace } : {}) });
    (result.created ? report.saved : report.updated).push(parsed.input.name);
  }
  return report;
}
