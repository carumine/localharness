/**
 * Diagnostics-only LspBridge implementation over one stdio language server.
 *
 * Document truth: the SAVED FILE. Every request (re)opens the document from
 * disk and re-hashes it after the server answers; a file that changed
 * mid-request fails with LSP_SOURCE_CHANGED instead of returning evidence
 * about text that no longer exists.
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  LspBridge,
  LspDiagnostic,
  LspListResult,
  LspOperation,
  LspOperationResult,
  LspRange,
  LspToolArguments,
} from "@localharness/lsp-bridge";
import { DEFAULT_REQUEST_TIMEOUT_MS, type LspStdioClient } from "./client.js";
import { isRecord, LspStdioError } from "./types.js";

const DEFAULT_MAX_RESULTS = 50;
const HARD_MAX_RESULTS = 200;
/** Same ceiling as read_file: a document the host refuses to read whole. */
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
/** Most-recently-used documents kept open on the server. */
const MAX_OPEN_DOCUMENTS = 16;
/** How long the push path waits for the first publishDiagnostics. */
const DIAGNOSTICS_WAIT_MS = 1_500;
const DIAGNOSTICS_POLL_MS = 100;

const DEFAULT_LANGUAGE_IDS: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".md": "markdown",
  ".html": "html",
  ".css": "css",
  ".sh": "shellscript",
  ".lua": "lua",
  ".kt": "kotlin",
  ".swift": "swift",
};

export interface LspStdioBridgeOptions {
  /** Per-request budget; must stay under the adapter's own 10s race. */
  timeoutMs?: number;
  /** Extension (with dot) → languageId overrides for exotic servers. */
  languageIds?: Readonly<Record<string, string>>;
}

interface OpenDocument {
  uri: string;
  version: number;
  sha256: string;
  text: string;
}

export class LspStdioBridge implements LspBridge {
  private readonly open = new Map<string, OpenDocument>();
  private nextVersion = 1;

  constructor(
    private readonly workspaceRoot: string,
    private readonly client: LspStdioClient,
    private readonly options: LspStdioBridgeOptions = {},
  ) {}

  async execute(
    operation: LspOperation,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationResult> {
    try {
      const limit = Math.min(
        Math.max(args.max_results ?? DEFAULT_MAX_RESULTS, 1),
        HARD_MAX_RESULTS,
      );
      const absolute = this.resolveInputFile(args.file);
      const document = await this.ensureOpen(absolute);
      const data = await this.diagnostics(document, limit, signal);
      // The saved file is the truth this answer claims to describe; a
      // concurrent write invalidates it.
      const current = sha256Text(await readBounded(absolute));
      if (current !== document.sha256) {
        return {
          success: false,
          operation,
          error: {
            code: "LSP_SOURCE_CHANGED",
            message: `${args.file} changed on disk while ${operation} was running`,
          },
        };
      }
      data.documentVersion = document.version;
      return { success: true, operation, data };
    } catch (error) {
      return {
        success: false,
        operation,
        error: {
          code: error instanceof LspStdioError ? error.code : "LSP_PROVIDER_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  /** Close every tracked document handle host-side; the client owns the process. */
  reset(): void {
    this.open.clear();
  }

  /**
   * Diagnostics prefer the 3.17 pull model; servers without it publish
   * unsolicited, so the fallback opens the document and waits briefly for
   * the first publishDiagnostics. providerState stays honest: no pull
   * capability and no publish received means "unknown", never "clean file".
   */
  private async diagnostics(
    document: OpenDocument,
    limit: number,
    signal?: AbortSignal,
  ): Promise<LspListResult<LspDiagnostic>> {
    if (this.client.hasCapability("diagnosticProvider")) {
      const raw = await this.client.request(
        "textDocument/diagnostic",
        { textDocument: { uri: document.uri } },
        this.options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        signal,
      );
      const items = isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
      return bounded(items.map(lspDiagnosticOf), limit, 0, "available");
    }
    const deadline = Date.now() + DIAGNOSTICS_WAIT_MS;
    while (
      this.publishedFor(document.uri) === undefined &&
      Date.now() < deadline &&
      signal?.aborted !== true
    ) {
      await sleep(DIAGNOSTICS_POLL_MS);
    }
    const published = this.publishedFor(document.uri);
    if (published === undefined) {
      return {
        items: [],
        total: 0,
        omittedExternal: 0,
        truncated: false,
        providerState: "unknown",
      };
    }
    return bounded(published.map(lspDiagnosticOf), limit, 0, "available");
  }

  /** Published diagnostics for one document, tolerant of URI rewrites. */
  private publishedFor(uri: string): unknown[] | undefined {
    const exact = this.client.publishedDiagnostics.get(uri);
    if (exact !== undefined) return exact;
    const wanted = comparableFsPath(uri);
    if (wanted === undefined) return undefined;
    for (const [key, value] of this.client.publishedDiagnostics) {
      if (comparableFsPath(key) === wanted) return value;
    }
    return undefined;
  }

  /** Drop cached diagnostics for one document, URI rewrites included. */
  private dropPublishedFor(uri: string): void {
    const wanted = comparableFsPath(uri);
    for (const key of [...this.client.publishedDiagnostics.keys()]) {
      if (key === uri || (wanted !== undefined && comparableFsPath(key) === wanted)) {
        this.client.publishedDiagnostics.delete(key);
      }
    }
  }

  /** Open (or refresh) one document on the server from its saved bytes. */
  private async ensureOpen(absolute: string): Promise<OpenDocument> {
    const text = await readBounded(absolute);
    const hash = sha256Text(text);
    const existing = this.open.get(absolute);
    if (existing && existing.sha256 === hash) {
      this.open.delete(absolute);
      this.open.set(absolute, existing);
      return existing;
    }
    const uri = pathToFileURL(absolute).toString();
    if (existing) {
      this.client.notify("textDocument/didClose", {
        textDocument: { uri: existing.uri },
      });
      this.open.delete(absolute);
      this.dropPublishedFor(existing.uri);
    }
    if (this.open.size >= MAX_OPEN_DOCUMENTS) {
      const oldest = this.open.keys().next().value as string | undefined;
      if (oldest) {
        const evicted = this.open.get(oldest)!;
        this.open.delete(oldest);
        this.client.notify("textDocument/didClose", {
          textDocument: { uri: evicted.uri },
        });
      }
    }
    const version = this.nextVersion;
    this.nextVersion += 1;
    this.client.notify("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: this.languageId(absolute),
        version,
        text,
      },
    });
    const opened: OpenDocument = { uri, version, sha256: hash, text };
    this.open.set(absolute, opened);
    return opened;
  }

  private languageId(absolute: string): string {
    const dot = absolute.lastIndexOf(".");
    const extension = dot === -1 ? "" : absolute.slice(dot).toLowerCase();
    return (
      this.options.languageIds?.[extension] ??
      DEFAULT_LANGUAGE_IDS[extension] ??
      (extension === "" ? "plaintext" : extension.slice(1))
    );
  }

  private resolveInputFile(file: string | undefined): string {
    if (!file?.trim()) throw new Error('argument "file" must be a non-empty string');
    const absolute = resolve(this.workspaceRoot, file);
    const rel = relative(resolve(this.workspaceRoot), absolute);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`path escapes the workspace root: ${file}`);
    }
    return absolute;
  }
}

const ZERO_RANGE: LspRange = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 0 },
};

function bounded<T>(
  items: T[],
  limit: number,
  omittedExternal: number,
  providerState: "available" | "unknown",
): LspListResult<T> {
  return {
    items: items.slice(0, limit),
    total: items.length + omittedExternal,
    omittedExternal,
    truncated: items.length > limit,
    providerState,
  };
}

function positionOf(raw: unknown): { line: number; character: number } {
  if (isRecord(raw)) {
    const line = raw.line;
    const character = raw.character;
    if (
      Number.isInteger(line) &&
      (line as number) >= 0 &&
      Number.isInteger(character) &&
      (character as number) >= 0
    ) {
      return { line: line as number, character: character as number };
    }
  }
  return { line: 0, character: 0 };
}

/** Malformed or inverted server ranges collapse to sane zero-width ones. */
function lspRangeOf(raw: Record<string, unknown>): LspRange {
  const start = positionOf(raw.start);
  const end = positionOf(raw.end);
  const ordered =
    start.line < end.line ||
    (start.line === end.line && start.character <= end.character);
  return ordered ? { start, end } : { start, end: start };
}

function lspDiagnosticOf(raw: unknown): LspDiagnostic {
  const record = isRecord(raw) ? raw : {};
  return {
    message: typeof record.message === "string" ? record.message : "(no message)",
    severity: severityName(record.severity),
    range: isRecord(record.range) ? lspRangeOf(record.range) : ZERO_RANGE,
    ...(typeof record.source === "string" && record.source
      ? { source: record.source }
      : {}),
    ...(typeof record.code === "string" ||
    (typeof record.code === "number" && Number.isFinite(record.code))
      ? { code: record.code }
      : {}),
  };
}

function severityName(severity: unknown): LspDiagnostic["severity"] {
  switch (severity) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "information";
    case 4:
      return "hint";
    default:
      return "unknown";
  }
}

/** file: URI → resolved filesystem path for identity comparison. */
function comparableFsPath(uri: string): string | undefined {
  try {
    const fsPath = resolve(fileURLToPath(uri));
    return process.platform === "win32" ? fsPath.toLowerCase() : fsPath;
  } catch {
    return undefined;
  }
}

async function readBounded(absolute: string): Promise<string> {
  const info = await stat(absolute);
  if (!info.isFile()) throw new Error(`not a file: ${absolute}`);
  if (info.size > MAX_DOCUMENT_BYTES) {
    throw new Error(
      `file is ${info.size} bytes; LSP documents are capped at ${MAX_DOCUMENT_BYTES}`,
    );
  }
  return readFile(absolute, "utf8");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
