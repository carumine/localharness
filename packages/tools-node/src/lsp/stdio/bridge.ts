/**
 * LspBridge implementation over one stdio language server. Mirrors the
 * VS Code bridge's normalization contract exactly — bounded lists,
 * workspace-relative forward-slash paths, omittedExternal counting,
 * providerState semantics ("unknown" when the server never declared the
 * capability: an empty answer then proves nothing) — so createLspTools and
 * its validators run unchanged on top of either host.
 *
 * Document truth: the SAVED FILE. Every file-anchored operation (re)opens
 * the document from disk and re-hashes it after the server answers; a file
 * that changed mid-request fails with LSP_SOURCE_CHANGED instead of
 * returning evidence about text that no longer exists.
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  LspBridge,
  LspDiagnostic,
  LspHover,
  LspListResult,
  LspLocation,
  LspOperation,
  LspOperationDataMap,
  LspOperationFailure,
  LspOperationSuccess,
  LspRange,
  LspSymbol,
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

/** LSP SymbolKind values 1..26, in specification order. */
const SYMBOL_KIND_NAMES = [
  "File",
  "Module",
  "Namespace",
  "Package",
  "Class",
  "Method",
  "Property",
  "Field",
  "Constructor",
  "Enum",
  "Interface",
  "Function",
  "Variable",
  "Constant",
  "String",
  "Number",
  "Boolean",
  "Array",
  "Object",
  "Key",
  "Null",
  "EnumMember",
  "Struct",
  "Event",
  "Operator",
  "TypeParameter",
] as const;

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

/** Which server capability gates each operation. */
const OPERATION_CAPABILITY: Record<Exclude<LspOperation, "get_diagnostics">, string> = {
  get_definition: "definitionProvider",
  get_references: "referencesProvider",
  get_symbols: "documentSymbolProvider",
  get_hover: "hoverProvider",
  get_implementations: "implementationProvider",
  get_type_definition: "typeDefinitionProvider",
  get_workspace_symbols: "workspaceSymbolProvider",
};

export class LspStdioBridge implements LspBridge {
  private readonly open = new Map<string, OpenDocument>();
  private nextVersion = 1;

  constructor(
    private readonly workspaceRoot: string,
    private readonly client: LspStdioClient,
    private readonly options: LspStdioBridgeOptions = {},
  ) {}

  async execute<O extends LspOperation>(
    operation: O,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationSuccess<O> | LspOperationFailure<O>> {
    try {
      const limit = Math.min(
        Math.max(args.max_results ?? DEFAULT_MAX_RESULTS, 1),
        HARD_MAX_RESULTS,
      );
      let data: LspOperationDataMap[LspOperation];
      if (operation === "get_workspace_symbols") {
        data = await this.workspaceSymbols(args, limit, signal);
      } else {
        const absolute = this.resolveInputFile(args.file);
        const document = await this.ensureOpen(absolute);
        data = await this.documentOperation(operation, document, args, limit, signal);
        // The saved file is the truth this answer claims to describe; a
        // concurrent write (run_command, external editor) invalidates it.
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
        (data as LspListResult<unknown>).documentVersion = document.version;
      }
      return {
        success: true,
        operation,
        data: data as LspOperationDataMap[O],
      };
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

  private async documentOperation(
    operation: Exclude<LspOperation, "get_workspace_symbols">,
    document: OpenDocument,
    args: LspToolArguments,
    limit: number,
    signal?: AbortSignal,
  ): Promise<LspOperationDataMap[LspOperation]> {
    if (operation === "get_diagnostics") {
      return this.diagnostics(document, limit, signal);
    }
    if (!this.client.hasCapability(OPERATION_CAPABILITY[operation])) {
      // No capability, no request: the empty result explicitly proves nothing.
      return emptyResult<never>();
    }
    const timeout = this.options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    switch (operation) {
      case "get_definition":
      case "get_references":
      case "get_implementations":
      case "get_type_definition": {
        const position = this.validatedPosition(document, args);
        const method = {
          get_definition: "textDocument/definition",
          get_references: "textDocument/references",
          get_implementations: "textDocument/implementation",
          get_type_definition: "textDocument/typeDefinition",
        }[operation];
        const raw = await this.client.request(
          method,
          {
            textDocument: { uri: document.uri },
            position,
            ...(operation === "get_references"
              ? { context: { includeDeclaration: true } }
              : {}),
          },
          timeout,
          signal,
        );
        return this.boundedLocations(raw, limit);
      }
      case "get_hover": {
        const position = this.validatedPosition(document, args);
        const raw = await this.client.request(
          "textDocument/hover",
          { textDocument: { uri: document.uri }, position },
          timeout,
          signal,
        );
        const hovers: LspHover[] = [];
        if (isRecord(raw)) {
          hovers.push({
            contents: hoverText(raw.contents),
            ...(isRecord(raw.range) ? { range: lspRangeOf(raw.range) } : {}),
          });
        }
        return bounded(hovers, limit, 0, "available");
      }
      case "get_symbols": {
        const raw = await this.client.request(
          "textDocument/documentSymbol",
          { textDocument: { uri: document.uri } },
          timeout,
          signal,
        );
        const file = this.workspaceFile(document.uri);
        const symbols = file ? flattenSymbols(raw, file) : [];
        return bounded(symbols, limit, 0, "available");
      }
    }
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
      const items =
        isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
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
      return { items: [], total: 0, omittedExternal: 0, truncated: false, providerState: "unknown" };
    }
    return bounded(published.map(lspDiagnosticOf), limit, 0, "available");
  }

  /**
   * Published diagnostics for one document, tolerant of servers that rewrite
   * the URI they were given (clangd lowercases Windows drive letters, others
   * re-encode percent escapes): exact key first, then filesystem-path
   * identity. The cache is bounded client-side, so the scan stays cheap.
   */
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

  private async workspaceSymbols(
    args: LspToolArguments,
    limit: number,
    signal?: AbortSignal,
  ): Promise<LspListResult<LspSymbol>> {
    const query = args.query?.trim();
    if (!query) throw new Error('argument "query" must be a non-empty string');
    if (!this.client.hasCapability("workspaceSymbolProvider")) {
      return emptyResult();
    }
    const raw = await this.client.request(
      "workspace/symbol",
      { query },
      this.options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      signal,
    );
    const symbols: LspSymbol[] = [];
    let omittedExternal = 0;
    for (const entry of Array.isArray(raw) ? raw : []) {
      if (!isRecord(entry) || typeof entry.name !== "string") continue;
      const location = isRecord(entry.location) ? entry.location : {};
      const uri = typeof location.uri === "string" ? location.uri : undefined;
      const file = uri ? this.workspaceFile(uri) : undefined;
      if (!file) {
        omittedExternal += 1;
        continue;
      }
      symbols.push({
        name: entry.name,
        kind: symbolKindName(entry.kind),
        ...(typeof entry.containerName === "string" && entry.containerName
          ? { detail: entry.containerName }
          : {}),
        location: {
          file,
          range: isRecord(location.range) ? lspRangeOf(location.range) : ZERO_RANGE,
        },
      });
    }
    return bounded(symbols, limit, omittedExternal, "available");
  }

  /**
   * Open (or refresh) one document on the server from its saved bytes. The
   * server must analyze exactly what the disk holds — an open handle whose
   * content hash went stale is closed and reopened. Close-and-reopen is the
   * only refresh every sync kind accepts (a full-text didChange is undefined
   * under Incremental/None sync), and it makes push-model servers republish
   * diagnostics for the new content.
   */
  private async ensureOpen(absolute: string): Promise<OpenDocument> {
    const text = await readBounded(absolute);
    const hash = sha256Text(text);
    const existing = this.open.get(absolute);
    if (existing && existing.sha256 === hash) {
      // Map.set on an existing key keeps its old position, so recency must
      // be refreshed by re-insertion or the eviction below degrades to FIFO.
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
      // Stale published diagnostics describe text that no longer exists; the
      // reopen below is what prompts a fresh publish.
      this.dropPublishedFor(existing.uri);
    }
    // LRU eviction keeps the server's open-file set bounded.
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

  private validatedPosition(
    document: OpenDocument,
    args: LspToolArguments,
  ): { line: number; character: number } {
    if (!Number.isInteger(args.line) || !Number.isInteger(args.character)) {
      throw new Error('arguments "line" and "character" must be integers');
    }
    const line = args.line!;
    const character = args.character!;
    const lines = document.text.split(/\r?\n/);
    if (line < 0 || line >= lines.length) {
      throw new Error(`line ${line} is outside document (lineCount=${lines.length})`);
    }
    const maxCharacter = lines[line]!.length;
    if (character < 0 || character > maxCharacter) {
      throw new Error(
        `character ${character} is outside line ${line} (length=${maxCharacter})`,
      );
    }
    return { line, character };
  }

  /** Location | Location[] | LocationLink[] | null → bounded workspace list. */
  private boundedLocations(
    raw: unknown,
    limit: number,
  ): LspListResult<LspLocation> {
    const entries = raw === null || raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    const locations: LspLocation[] = [];
    let omittedExternal = 0;
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const uri =
        typeof entry.uri === "string"
          ? entry.uri
          : typeof entry.targetUri === "string"
            ? entry.targetUri
            : undefined;
      const range = isRecord(entry.range)
        ? entry.range
        : isRecord(entry.targetSelectionRange)
          ? entry.targetSelectionRange
          : isRecord(entry.targetRange)
            ? entry.targetRange
            : undefined;
      if (!uri || !range) continue;
      const file = this.workspaceFile(uri);
      if (!file) {
        omittedExternal += 1;
        continue;
      }
      locations.push({ file, range: lspRangeOf(range) });
    }
    return bounded(locations, limit, omittedExternal, "available");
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

  private workspaceFile(uri: string): string | undefined {
    let fsPath: string;
    try {
      fsPath = fileURLToPath(uri);
    } catch {
      return undefined;
    }
    const rel = relative(resolve(this.workspaceRoot), resolve(fsPath));
    if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return rel.replaceAll("\\", "/");
  }
}

const ZERO_RANGE: LspRange = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 0 },
};

function emptyResult<T = never>(): LspListResult<T> {
  return {
    items: [],
    total: 0,
    omittedExternal: 0,
    truncated: false,
    providerState: "unknown",
  };
}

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

function symbolKindName(kind: unknown): string {
  if (Number.isInteger(kind)) {
    const name = SYMBOL_KIND_NAMES[(kind as number) - 1];
    if (name) return name;
  }
  return String(kind ?? "Unknown");
}

/** DocumentSymbol[] (hierarchical) or SymbolInformation[] → flat LspSymbol[]. */
function flattenSymbols(raw: unknown, file: string): LspSymbol[] {
  const flattened: LspSymbol[] = [];
  const queue: unknown[] = Array.isArray(raw) ? [...raw] : [];
  let visited = 0;
  while (queue.length > 0) {
    visited += 1;
    if (visited > 10_000) break;
    const entry = queue.shift();
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    if (isRecord(entry.location)) {
      // SymbolInformation shape.
      const location = entry.location;
      flattened.push({
        name: entry.name,
        kind: symbolKindName(entry.kind),
        ...(typeof entry.containerName === "string" && entry.containerName
          ? { detail: entry.containerName }
          : {}),
        location: {
          file,
          range: isRecord(location.range) ? lspRangeOf(location.range) : ZERO_RANGE,
        },
      });
      continue;
    }
    // DocumentSymbol shape: selectionRange anchors the identifier.
    const range = isRecord(entry.selectionRange)
      ? entry.selectionRange
      : isRecord(entry.range)
        ? entry.range
        : undefined;
    flattened.push({
      name: entry.name,
      kind: symbolKindName(entry.kind),
      ...(typeof entry.detail === "string" && entry.detail
        ? { detail: entry.detail }
        : {}),
      location: { file, range: range ? lspRangeOf(range) : ZERO_RANGE },
    });
    if (Array.isArray(entry.children)) queue.unshift(...entry.children);
  }
  return flattened;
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

/** Hover contents: MarkupContent | MarkedString | MarkedString[] → text. */
function hoverText(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) return contents.map(hoverText).join("\n\n");
  if (isRecord(contents)) {
    if (typeof contents.value === "string") {
      return typeof contents.language === "string" && contents.language
        ? `\`\`\`${contents.language}\n${contents.value}\n\`\`\``
        : contents.value;
    }
  }
  return "";
}

/**
 * file: URI → resolved filesystem path for identity comparison; undefined for
 * non-file URIs. Case is folded only on win32, where paths are insensitive.
 */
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
