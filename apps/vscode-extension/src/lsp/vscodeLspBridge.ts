import { isAbsolute, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import * as vscode from "vscode";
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
  LspRenameArguments,
  LspRenameFileEdit,
  LspRenameResult,
  LspSymbol,
  LspToolArguments,
} from "@localharness/lsp-bridge";

const DEFAULT_MAX_RESULTS = 50;
const HARD_MAX_RESULTS = 200;
const MAX_RENAME_FILES = 20;
const MAX_RENAME_EDITS = 500;

/**
 * How long a document nobody had open is given to be analysed before its
 * diagnostics are read, and how long a silence after the last report counts
 * as "the providers are done". Both sit inside the 3 s the diagnostic reader
 * allows a whole request.
 */
const DEFAULT_DIAGNOSTICS_WAIT_MS = 2_000;
const DEFAULT_DIAGNOSTICS_QUIET_MS = 600;

export interface VsCodeLspBridgeOptions {
  diagnosticsWaitMs?: number;
  diagnosticsQuietMs?: number;
}

/** Everything an operation handler needs, resolved once per request. */
interface OperationRequest {
  uri?: vscode.Uri;
  document?: vscode.TextDocument;
  /** Whether the editor already held the document before this request. */
  alreadyOpen?: boolean;
  args: LspToolArguments;
  limit: number;
}

/**
 * One handler per operation, typed by the shared operation→data map: the
 * compiler enforces that each handler returns exactly its operation's shape,
 * so the dispatch below needs no casts.
 */
type OperationHandlers = {
  [O in LspOperation]: (request: OperationRequest) => Promise<LspOperationDataMap[O]>;
};

/**
 * VS Code's execute*Provider commands answer `undefined` both when no
 * provider is registered and when a provider abstains — either way the
 * result proves nothing. An explicit (even empty) array is a real answer.
 */
function providerStateOf(raw: unknown): "available" | "unknown" {
  return raw === undefined ? "unknown" : "available";
}

/** Use VS Code's already-active language providers instead of starting duplicates. */
export class VsCodeLspBridge implements LspBridge {
  constructor(
    private readonly workspaceRoot: string,
    private readonly options: VsCodeLspBridgeOptions = {},
  ) {}

  /**
   * One in-flight provider call per identical request: VS Code commands
   * cannot be cancelled once dispatched, so when the adapter above times out
   * and the model retries, the retry must coalesce onto the still-running
   * call instead of stacking another one behind it.
   */
  private readonly inflight = new Map<string, Promise<unknown>>();

  private readonly handlers: OperationHandlers = {
    get_definition: async (request) => {
      const { uri, document, args, limit } = sourceRequest(request);
      const position = sourcePosition(document, args);
      const raw = await vscode.commands.executeCommand<
        Array<vscode.Location | vscode.LocationLink> | undefined
      >("vscode.executeDefinitionProvider", uri, position);
      return this.boundedLocations(raw ?? [], limit, providerStateOf(raw));
    },

    get_references: async (request) => {
      const { uri, document, args, limit } = sourceRequest(request);
      const raw = await vscode.commands.executeCommand<
        vscode.Location[] | undefined
      >("vscode.executeReferenceProvider", uri, sourcePosition(document, args));
      return this.boundedLocations(raw ?? [], limit, providerStateOf(raw));
    },

    get_symbols: async (request) => {
      const { uri, limit } = sourceRequest(request);
      const raw = await vscode.commands.executeCommand<
        Array<vscode.DocumentSymbol | vscode.SymbolInformation> | undefined
      >("vscode.executeDocumentSymbolProvider", uri);
      const symbols = flattenSymbols(raw ?? [], uri);
      const normalized: LspSymbol[] = [];
      let omittedExternal = 0;
      for (const symbol of symbols) {
        const file = this.workspaceFile(symbol.uri);
        if (!file) {
          omittedExternal += 1;
          continue;
        }
        normalized.push({
          name: symbol.name,
          kind: vscode.SymbolKind[symbol.kind] ?? String(symbol.kind),
          ...(symbol.detail ? { detail: symbol.detail } : {}),
          location: { file, range: lspRange(symbol.range) },
        });
      }
      return bounded(normalized, limit, omittedExternal, providerStateOf(raw));
    },

    get_diagnostics: async (request) => {
      const { uri, limit } = sourceRequest(request);
      // Diagnostics are pulled from VS Code's own collection, not from a
      // provider request. The collection only holds what a provider has
      // already published, and for a document nobody had open that is nothing
      // yet: opening it — which `execute` did a moment ago — is what makes the
      // language service look at it at all. Reading at once returned an empty
      // list and called it "available", so a file created by the patch under
      // review was certified clean before anything had analysed it: a mock
      // with three imports of files that do not exist, and an HTML template
      // no provider ever reports on.
      const providerState =
        request.alreadyOpen === true || vscode.languages.getDiagnostics(uri).length > 0
          ? "available"
          : await this.awaitFirstDiagnostics(uri);
      const diagnostics: LspDiagnostic[] = vscode.languages
        .getDiagnostics(uri)
        .map((diagnostic) => ({
          message: diagnostic.message,
          severity: diagnosticSeverity(diagnostic.severity),
          range: lspRange(diagnostic.range),
          ...(diagnostic.source ? { source: diagnostic.source } : {}),
          ...(diagnostic.code === undefined
            ? {}
            : {
                code:
                  typeof diagnostic.code === "object"
                    ? diagnostic.code.value
                    : diagnostic.code,
              }),
        }));
      return bounded(diagnostics, limit, 0, providerState);
    },

    get_hover: async (request) => {
      const { uri, document, args, limit } = sourceRequest(request);
      const raw = await vscode.commands.executeCommand<
        vscode.Hover[] | undefined
      >("vscode.executeHoverProvider", uri, sourcePosition(document, args));
      const hovers: LspHover[] = (raw ?? []).map((hover) => ({
        contents: hover.contents.map(markdownText).join("\n\n"),
        ...(hover.range ? { range: lspRange(hover.range) } : {}),
      }));
      return bounded(hovers, limit, 0, providerStateOf(raw));
    },

    get_implementations: async (request) => {
      const { uri, document, args, limit } = sourceRequest(request);
      const raw = await vscode.commands.executeCommand<
        Array<vscode.Location | vscode.LocationLink> | undefined
      >(
        "vscode.executeImplementationProvider",
        uri,
        sourcePosition(document, args),
      );
      return this.boundedLocations(raw ?? [], limit, providerStateOf(raw));
    },

    get_type_definition: async (request) => {
      const { uri, document, args, limit } = sourceRequest(request);
      const raw = await vscode.commands.executeCommand<
        Array<vscode.Location | vscode.LocationLink> | undefined
      >(
        "vscode.executeTypeDefinitionProvider",
        uri,
        sourcePosition(document, args),
      );
      return this.boundedLocations(raw ?? [], limit, providerStateOf(raw));
    },

    get_workspace_symbols: async ({ args, limit }) => {
      const query = args.query?.trim();
      if (!query) throw new Error('argument "query" must be a non-empty string');
      const raw = await vscode.commands.executeCommand<
        vscode.SymbolInformation[] | undefined
      >("vscode.executeWorkspaceSymbolProvider", query);
      const symbols: LspSymbol[] = [];
      let omittedExternal = 0;
      for (const symbol of raw ?? []) {
        const file = this.workspaceFile(symbol.location.uri);
        if (!file) {
          omittedExternal += 1;
          continue;
        }
        symbols.push({
          name: symbol.name,
          kind: vscode.SymbolKind[symbol.kind] ?? String(symbol.kind),
          ...(symbol.containerName ? { detail: symbol.containerName } : {}),
          location: { file, range: lspRange(symbol.location.range) },
        });
      }
      return bounded(symbols, limit, omittedExternal, providerStateOf(raw));
    },
  };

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
      const request: OperationRequest = { args, limit };
      let versionBefore: number | undefined;
      if (operation !== "get_workspace_symbols") {
        const uri = vscode.Uri.file(this.resolveInputFile(args.file));
        request.uri = uri;
        const key = uri.toString();
        request.alreadyOpen = vscode.workspace.textDocuments.some(
          (document) => document.uri.toString() === key,
        );
        request.document = await abortable(
          vscode.workspace.openTextDocument(uri),
          signal,
        );
        versionBefore = request.document.version;
      }
      // The shared in-flight call carries no caller's AbortSignal: each
      // caller races it against its OWN signal, so one caller aborting
      // (usually the adapter deadline) never poisons another's result.
      const key = inflightKey(operation, request, versionBefore);
      let pending = this.inflight.get(key) as
        | Promise<LspOperationDataMap[O]>
        | undefined;
      if (!pending) {
        pending = this.handlers[operation](request);
        this.inflight.set(key, pending);
        pending.then(
          () => this.inflight.delete(key),
          () => this.inflight.delete(key),
        );
      }
      const data = await abortable(pending, signal);
      if (request.document && versionBefore !== undefined) {
        if (request.document.version !== versionBefore) {
          // The provider answered against text that no longer exists; a
          // result must never be reported as valid for the current buffer.
          return {
            success: false,
            operation,
            error: {
              code: "LSP_SOURCE_CHANGED",
              message:
                `document changed while ${operation} was running ` +
                `(version ${versionBefore} -> ${request.document.version})`,
            },
          };
        }
        (data as LspListResult<unknown>).documentVersion = versionBefore;
      }
      return { success: true, operation, data };
    } catch (error) {
      return {
        success: false,
        operation,
        error: {
          code:
            error instanceof Error && error.name === "AbortError"
              ? "LSP_CANCELLED"
              : "LSP_PROVIDER_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  /**
   * Give the providers a bounded chance to report on a document that was
   * opened for this very request.
   *
   * "available" once any provider has published for it — an error ends the
   * wait at once, an empty report ends it after a short silence, because the
   * TypeScript service publishes its syntax pass before its semantic one and
   * the first is nearly always empty. "unknown" when the wait runs out with
   * nothing published: no provider covers this file, or none got to it in
   * time, and neither is evidence that the file is clean.
   */
  private awaitFirstDiagnostics(uri: vscode.Uri): Promise<"available" | "unknown"> {
    const waitMs = this.options.diagnosticsWaitMs ?? DEFAULT_DIAGNOSTICS_WAIT_MS;
    const quietMs = this.options.diagnosticsQuietMs ?? DEFAULT_DIAGNOSTICS_QUIET_MS;
    const key = uri.toString();
    return new Promise((resolve) => {
      let reported = false;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        clearTimeout(deadline);
        clearTimeout(quiet);
        subscription.dispose();
        resolve(reported ? "available" : "unknown");
      };
      const deadline = setTimeout(finish, waitMs);
      const subscription = vscode.languages.onDidChangeDiagnostics((event) => {
        if (!event.uris.some((changed) => changed.toString() === key)) return;
        reported = true;
        if (vscode.languages.getDiagnostics(uri).length > 0) {
          finish();
          return;
        }
        clearTimeout(quiet);
        quiet = setTimeout(finish, quietMs);
      });
    });
  }

  /**
   * Ask the active language provider for its complete WorkspaceEdit, but do
   * not apply it here. Only clean saved file documents are accepted: the
   * tools layer will compare these hashes and apply one filesystem transaction,
   * which keeps its existing Verify and Accept/Undo contracts authoritative.
   */
  async prepareRename(
    args: LspRenameArguments,
    signal?: AbortSignal,
  ): Promise<LspRenameResult> {
    try {
      if (!args.new_name.trim() || args.new_name.length > 256) {
        throw renameError(
          "INVALID_ARGS",
          'argument "new_name" must be a non-empty string of at most 256 characters',
        );
      }
      const sourceUri = vscode.Uri.file(this.resolveInputFile(args.file));
      const source = await abortable(
        vscode.workspace.openTextDocument(sourceUri),
        signal,
      );
      if (source.isDirty) {
        throw renameError(
          "LSP_RENAME_DIRTY_BUFFER",
          `save ${args.file} before rename so provider and filesystem revisions match`,
        );
      }
      const sourceVersion = source.version;
      const position = sourcePosition(source, args);
      const raw = await abortable(
        vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
          "vscode.executeDocumentRenameProvider",
          sourceUri,
          position,
          args.new_name,
        ),
        signal,
      );
      if (!raw) {
        throw renameError(
          "LSP_RENAME_UNAVAILABLE",
          "no active language provider returned a rename edit",
        );
      }
      const entries = raw.entries();
      // entries() exposes text edits only. A size mismatch proves that the
      // provider also proposed create/delete/rename resource operations,
      // which this text-only transaction intentionally refuses.
      if (raw.size !== entries.length) {
        throw renameError(
          "LSP_RENAME_RESOURCE_OPERATION",
          "rename provider proposed file create/delete/rename operations; nothing was applied",
        );
      }
      if (entries.length === 0 || entries.length > MAX_RENAME_FILES) {
        throw renameError(
          "LSP_RENAME_TOO_LARGE",
          `rename must touch 1..${MAX_RENAME_FILES} files`,
        );
      }

      const files: LspRenameFileEdit[] = [];
      const documents: vscode.TextDocument[] = [];
      let totalEdits = 0;
      for (const [uri, edits] of entries) {
        const file = this.workspaceFile(uri);
        if (!file) {
          throw renameError(
            "LSP_RENAME_OUTSIDE_WORKSPACE",
            `rename provider targeted a path outside the workspace: ${uri.toString()}`,
          );
        }
        if (edits.length === 0) continue;
        totalEdits += edits.length;
        if (totalEdits > MAX_RENAME_EDITS) {
          throw renameError(
            "LSP_RENAME_TOO_LARGE",
            `rename exceeds ${MAX_RENAME_EDITS} text edits`,
          );
        }
        const document = await abortable(
          vscode.workspace.openTextDocument(uri),
          signal,
        );
        if (document.isDirty) {
          throw renameError(
            "LSP_RENAME_DIRTY_BUFFER",
            `save ${file} before rename so provider and filesystem revisions match`,
          );
        }
        documents.push(document);
        files.push({
          file,
          beforeSha256: sha256Text(document.getText()),
          documentVersion: document.version,
          edits: edits.map((edit) => ({
            range: lspRange(edit.range),
            newText: edit.newText,
          })),
        });
      }
      if (totalEdits === 0 || files.length === 0) {
        throw renameError(
          "LSP_RENAME_EMPTY",
          "language provider returned no text edits for this symbol",
        );
      }
      if (source.version !== sourceVersion || source.isDirty) {
        throw renameError(
          "LSP_SOURCE_CHANGED",
          `${args.file} changed while the rename provider was running`,
        );
      }
      for (let index = 0; index < documents.length; index += 1) {
        const document = documents[index]!;
        const planned = files[index]!;
        if (
          document.version !== planned.documentVersion ||
          document.isDirty ||
          sha256Text(document.getText()) !== planned.beforeSha256
        ) {
          throw renameError(
            "LSP_SOURCE_CHANGED",
            `${planned.file} changed while the rename provider was running`,
          );
        }
      }
      return {
        success: true,
        operation: "rename_symbol",
        data: { files, totalEdits },
      };
    } catch (error) {
      const code =
        error instanceof Error && error.name === "AbortError"
          ? "LSP_CANCELLED"
          : typeof (error as NodeJS.ErrnoException | null)?.code === "string"
            ? (error as NodeJS.ErrnoException).code!
            : "LSP_PROVIDER_ERROR";
      return {
        success: false,
        operation: "rename_symbol",
        error: {
          code,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private boundedLocations(
    raw: Array<vscode.Location | vscode.LocationLink>,
    limit: number,
    providerState: "available" | "unknown",
  ): LspListResult<LspLocation> {
    const locations: LspLocation[] = [];
    let omittedExternal = 0;
    for (const item of raw) {
      const uri = item instanceof vscode.Location ? item.uri : item.targetUri;
      const range =
        item instanceof vscode.Location
          ? item.range
          : (item.targetSelectionRange ?? item.targetRange);
      const file = this.workspaceFile(uri);
      if (!file) {
        omittedExternal += 1;
        continue;
      }
      locations.push({ file, range: lspRange(range) });
    }
    return bounded(locations, limit, omittedExternal, providerState);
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

  private workspaceFile(uri: vscode.Uri): string | undefined {
    if (uri.scheme !== "file") return undefined;
    const rel = relative(resolve(this.workspaceRoot), resolve(uri.fsPath));
    if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return rel.replaceAll("\\", "/");
  }
}

/**
 * Identical requests must map to identical keys, and a buffer edit must
 * change the key: a retry against version N+1 may not reuse a call that is
 * still computing against version N.
 */
function inflightKey(
  operation: LspOperation,
  request: OperationRequest,
  documentVersion: number | undefined,
): string {
  const { args, limit } = request;
  // JSON keeps every field in its own slot: a query containing a separator
  // character can never collide with a different request.
  return JSON.stringify([
    operation,
    request.uri?.toString() ?? null,
    documentVersion ?? null,
    args.line ?? null,
    args.character ?? null,
    args.query ?? null,
    limit,
  ]);
}

interface SourceRequest extends OperationRequest {
  uri: vscode.Uri;
  document: vscode.TextDocument;
}

function sourceRequest(request: OperationRequest): SourceRequest {
  if (!request.uri || !request.document) {
    throw new Error("LSP operation requires a source file");
  }
  return request as SourceRequest;
}

function sourcePosition(
  document: vscode.TextDocument,
  args: LspToolArguments,
): vscode.Position {
  if (!Number.isInteger(args.line) || !Number.isInteger(args.character)) {
    throw new Error('arguments "line" and "character" must be integers');
  }
  const line = args.line!;
  const character = args.character!;
  if (line < 0 || line >= document.lineCount) {
    throw new Error(`line ${line} is outside document (lineCount=${document.lineCount})`);
  }
  const maxCharacter = document.lineAt(line).text.length;
  if (character < 0 || character > maxCharacter) {
    throw new Error(
      `character ${character} is outside line ${line} (length=${maxCharacter})`,
    );
  }
  return new vscode.Position(line, character);
}

function lspRange(range: vscode.Range): LspRange {
  return {
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.end.line, character: range.end.character },
  };
}

function markdownText(
  value: vscode.MarkdownString | vscode.MarkedString,
): string {
  if (typeof value === "string") return value;
  if (value instanceof vscode.MarkdownString) return value.value;
  return `\`\`\`${value.language}\n${value.value}\n\`\`\``;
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

interface FlatSymbol {
  name: string;
  detail?: string;
  kind: vscode.SymbolKind;
  uri: vscode.Uri;
  range: vscode.Range;
}

/** Iterative flatten: a provider-supplied symbol tree must not own our stack depth. */
function flattenSymbols(
  symbols: Array<vscode.DocumentSymbol | vscode.SymbolInformation>,
  documentUri: vscode.Uri,
): FlatSymbol[] {
  const flattened: FlatSymbol[] = [];
  const queue: Array<vscode.DocumentSymbol | vscode.SymbolInformation> = [
    ...symbols,
  ];
  while (queue.length > 0) {
    const symbol = queue.shift()!;
    if (symbol instanceof vscode.SymbolInformation) {
      flattened.push({
        name: symbol.name,
        kind: symbol.kind,
        uri: symbol.location.uri,
        range: symbol.location.range,
      });
      continue;
    }
    flattened.push({
      name: symbol.name,
      detail: symbol.detail,
      kind: symbol.kind,
      uri: documentUri,
      range: symbol.selectionRange,
    });
    queue.unshift(...symbol.children);
  }
  return flattened;
}

function diagnosticSeverity(
  severity: vscode.DiagnosticSeverity,
): LspDiagnostic["severity"] {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "information";
    case vscode.DiagnosticSeverity.Hint:
      return "hint";
    default:
      return "unknown";
  }
}

function abortable<T>(promise: Thenable<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => rejectPromise(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolvePromise, rejectPromise).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function abortError(): Error {
  const error = new Error("LSP operation cancelled");
  error.name = "AbortError";
  return error;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function renameError(code: string, message: string): Error {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}
