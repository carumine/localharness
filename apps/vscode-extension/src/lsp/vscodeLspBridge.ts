import { isAbsolute, relative, resolve } from "node:path";
import * as vscode from "vscode";
import type {
  LspBridge,
  LspDiagnostic,
  LspListResult,
  LspOperation,
  LspOperationResult,
  LspRange,
  LspToolArguments,
} from "@localharness/lsp-bridge";

const DEFAULT_MAX_RESULTS = 50;
const HARD_MAX_RESULTS = 200;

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

/** Use VS Code's already-active language providers instead of starting duplicates. */
export class VsCodeLspBridge implements LspBridge {
  constructor(
    private readonly workspaceRoot: string,
    private readonly options: VsCodeLspBridgeOptions = {},
  ) {}

  /**
   * One in-flight provider call per identical request: VS Code commands
   * cannot be cancelled once dispatched, so callers coalesce onto the same
   * diagnostics read instead of stacking duplicate provider work.
   */
  private readonly inflight = new Map<string, Promise<LspListResult<LspDiagnostic>>>();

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
      const uri = vscode.Uri.file(this.resolveInputFile(args.file));
      const key = uri.toString();
      const alreadyOpen = vscode.workspace.textDocuments.some(
        (document) => document.uri.toString() === key,
      );
      const document = await abortable(
        vscode.workspace.openTextDocument(uri),
        signal,
      );
      const versionBefore = document.version;
      const inflightKey = JSON.stringify([operation, key, versionBefore, limit]);
      let pending = this.inflight.get(inflightKey);
      if (!pending) {
        pending = this.readDiagnostics(uri, alreadyOpen, limit);
        this.inflight.set(inflightKey, pending);
        pending.then(
          () => this.inflight.delete(inflightKey),
          () => this.inflight.delete(inflightKey),
        );
      }
      // Each caller races the shared read against its OWN signal, so one
      // caller aborting never poisons another caller's result.
      const data = await abortable(pending, signal);
      if (document.version !== versionBefore) {
        return {
          success: false,
          operation,
          error: {
            code: "LSP_SOURCE_CHANGED",
            message:
              `document changed while ${operation} was running ` +
              `(version ${versionBefore} -> ${document.version})`,
          },
        };
      }
      data.documentVersion = versionBefore;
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
   * opened for this very request. "available" once any provider has published
   * for it; "unknown" when the wait runs out with nothing published.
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

  private async readDiagnostics(
    uri: vscode.Uri,
    alreadyOpen: boolean,
    limit: number,
  ): Promise<LspListResult<LspDiagnostic>> {
    const providerState =
      alreadyOpen || vscode.languages.getDiagnostics(uri).length > 0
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

function lspRange(range: vscode.Range): LspRange {
  return {
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.end.line, character: range.end.character },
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
