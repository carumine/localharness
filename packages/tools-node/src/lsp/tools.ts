import type {
  LspBridge,
  LspDiagnostic,
  LspHover,
  LspListResult,
  LspLocation,
  LspOperation,
  LspOperationFailure,
  LspOperationSuccess,
  LspSymbol,
  LspToolArguments,
} from "@localharness/lsp-bridge";
import { allLspToolSpecs } from "@localharness/lsp-bridge";
import type {
  RawExecution,
  ToolAdapter,
  ToolSpec,
  Verification,
} from "@localharness/protocol";
import { isAbsolute } from "node:path";
import {
  observe,
  requireString,
  resolveRealWithinWorkspace,
  statKind,
  throwIfCancelled,
  ToolArgumentError,
  ToolCancelledError,
  toToolError,
} from "../common.js";
import { changeImpactTool } from "../analysis/changeImpact.js";
import { renameSymbolTool } from "./renameSymbol.js";

const LSP_TIMEOUT_MS = 10_000;
// Result payloads are bounded by BYTES too, not only by item count: one
// diagnostic with a giant message would otherwise flood the model context.
const MAX_RESULT_JSON_BYTES = 128 * 1024;
const MAX_ITEM_STRING_CHARS = 2_000;

export interface LspToolOptions {
  /** Overridable for tests; production keeps the 10s default. */
  timeoutMs?: number;
  /**
   * Add symbol, hover, type and impact tools on top of the core surface: the
   * three provider primitives below, plus `rename_symbol` when the bridge can
   * prepare a rename.
   */
  extended?: boolean;
}

const CORE_LSP_TOOLS = new Set([
  "get_definition",
  "get_references",
  "get_diagnostics",
]);

/** Construct verified, read-only semantic tools around a host-owned bridge. */
export function createLspTools(
  workspaceRoot: string,
  lspBridge: LspBridge,
  options: LspToolOptions = {},
): ToolAdapter[] {
  const selectedSpecs = options.extended
    ? allLspToolSpecs
    : allLspToolSpecs.filter((spec) => CORE_LSP_TOOLS.has(spec.name));
  const primitives = selectedSpecs.map((spec) =>
    createLspTool(workspaceRoot, lspBridge, spec, options.timeoutMs ?? LSP_TIMEOUT_MS),
  );
  const rename = lspBridge.prepareRename
    ? [renameSymbolTool(workspaceRoot, lspBridge, options)]
    : [];
  return [
    ...primitives,
    ...rename,
    ...(options.extended ? [changeImpactTool(workspaceRoot, primitives)] : []),
  ];
}

function createLspTool(
  workspaceRoot: string,
  lspBridge: LspBridge,
  spec: ToolSpec,
  timeoutMs: number,
): ToolAdapter {
  const operation = spec.name as LspOperation;
  return {
    spec,

    async execute(args, context): Promise<RawExecution> {
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      try {
        throwIfCancelled(context?.signal, "the language provider request");
        const normalized = normalizeArguments(operation, args);
        // Validate confinement (including symlinks/junctions) before any
        // host provider sees a path. Workspace-symbol search deliberately
        // has no file anchor.
        if (normalized.file !== undefined) {
          await resolveRealWithinWorkspace(workspaceRoot, normalized.file);
        }
        const controller = new AbortController();
        // The host owns the deadline: the race resolves even when a bridge
        // ignores the AbortSignal, and the flag keeps a bridge-side
        // "cancelled" translation from masking the timeout.
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(lspTimeoutError(operation, timeoutMs));
            controller.abort();
          }, timeoutMs);
        });
        // Two reasons to abandon a provider request — the deadline and the
        // user — travel as one signal to the bridge, while `timedOut` keeps
        // them distinguishable in the result. Stop must not be reported as an
        // LSP timeout: one is the user's decision, the other is a provider
        // that failed to answer.
        const stop = new Promise<never>((_, reject) => {
          if (!context?.signal) return;
          const onAbort = (): void => {
            reject(new ToolCancelledError("the language provider request"));
            controller.abort();
          };
          context.signal.addEventListener("abort", onAbort, { once: true });
        });
        const pending = Promise.resolve(
          lspBridge.execute(operation, normalized, controller.signal),
        );
        // A bridge losing the race may still reject later (e.g. reacting to
        // the abort); keep that from surfacing as an unhandled rejection.
        pending.catch(() => {});
        const result = await Promise.race([pending, deadline, stop]);
        assertBridgeResultShape(operation, result);
        if (!result.success) {
          const error = timedOut
            ? { code: "LSP_TIMEOUT", message: timeoutMessage(operation, timeoutMs) }
            : result.error;
          return {
            observations: [observe("system", error.message)],
            changedPaths: [],
            error,
          };
        }
        // Explicit union: inference would otherwise lock onto the first member.
        const data = boundResultBytes<
          LspLocation | LspSymbol | LspDiagnostic | LspHover
        >(result.data);
        return {
          observations: [observe("stdout", JSON.stringify(data))],
          changedPaths: [],
          verificationHint: {
            operation: result.operation,
            bridgeSuccess: true,
            itemCount: data.items.length,
            ...(data.providerState === undefined
              ? {}
              : { providerState: data.providerState }),
            ...(data.documentVersion === undefined
              ? {}
              : { documentVersion: data.documentVersion }),
          },
        };
      } catch (error) {
        // Cancellation is decided before the timeout: a bridge that reacts to
        // the shared abort by rejecting with AbortError would otherwise make
        // the user's Stop look like a provider that timed out.
        if (!timedOut && (error instanceof ToolCancelledError || context?.signal?.aborted)) {
          const cancelled = toToolError(new ToolCancelledError("the language provider request"));
          return {
            observations: [observe("system", cancelled.message)],
            changedPaths: [],
            error: cancelled,
          };
        }
        const isTimeout =
          timedOut || (error instanceof Error && error.name === "AbortError");
        const toolError = toToolError(error);
        const message = isTimeout
          ? timeoutMessage(operation, timeoutMs)
          : toolError.message;
        return {
          observations: [observe("system", message)],
          changedPaths: [],
          error: {
            code: isTimeout ? "LSP_TIMEOUT" : toolError.code,
            message,
          },
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },

    async verify(args, raw): Promise<Verification> {
      if (operation !== "get_workspace_symbols") {
        const absolute = await resolveRealWithinWorkspace(
          workspaceRoot,
          requireString(args, "file"),
        );
        const kind = await statKind(absolute);
        if (kind !== "file") {
          return {
            status: "failure",
            details: `LSP source path is no longer a file: ${args.file}`,
          };
        }
      }
      const verified =
        raw.verificationHint?.bridgeSuccess === true &&
        raw.verificationHint?.operation === operation;
      // "unknown" means the host saw no provider answer at all: the result
      // is still a verified bridge exchange, but emptiness proves nothing.
      const providerCaveat =
        raw.verificationHint?.providerState === "unknown"
          ? "; no provider answered — an empty result is NOT proof of absence"
          : "";
      return verified
        ? {
            status: "success",
            details:
              (operation === "get_workspace_symbols"
                ? `${operation} returned a normalized workspace result`
                : `${operation} returned a normalized result for an existing workspace file`) +
              providerCaveat,
          }
        : {
            status: "failure",
            details: `${operation} did not provide matching bridge evidence`,
          };
    },
  };
}

/**
 * A bridge is host-supplied code outside this package's type reach at
 * runtime. Malformed responses must become a stable protocol error instead
 * of leaking `undefined` shapes into observations the model will trust.
 * Validation is SEMANTIC, not just structural: counters must be sane
 * non-negative integers, ranges ordered, and every item must be a valid
 * instance of its operation's shape — a "verified" result the model acts on
 * must never be built on evidence that only had the right envelope.
 */
function assertBridgeResultShape(
  operation: LspOperation,
  result: LspOperationSuccess<LspOperation> | LspOperationFailure<LspOperation>,
): void {
  const shaped = result as unknown as Record<string, unknown> | null;
  if (typeof shaped !== "object" || shaped === null) {
    throw bridgeProtocolError(operation, "result is not an object");
  }
  if (shaped.operation !== operation) {
    throw bridgeProtocolError(
      operation,
      `result reports operation ${String(shaped.operation)}`,
    );
  }
  if (shaped.success === true) {
    const data = shaped.data as Record<string, unknown> | null | undefined;
    if (
      typeof data !== "object" ||
      data === null ||
      !Array.isArray(data.items) ||
      !isCount(data.total) ||
      !isCount(data.omittedExternal) ||
      typeof data.truncated !== "boolean" ||
      (data.providerState !== undefined &&
        data.providerState !== "available" &&
        data.providerState !== "unknown") ||
      (data.documentVersion !== undefined && !isCount(data.documentVersion))
    ) {
      throw bridgeProtocolError(operation, "success payload is malformed");
    }
    const invalid = data.items.findIndex(
      (item) => !isValidItem(operation, item),
    );
    if (invalid !== -1) {
      throw bridgeProtocolError(
        operation,
        `item ${invalid} is not a valid ${itemKind(operation)}`,
      );
    }
    return;
  }
  if (shaped.success === false) {
    const error = shaped.error as Record<string, unknown> | null | undefined;
    if (
      typeof error !== "object" ||
      error === null ||
      typeof error.code !== "string" ||
      typeof error.message !== "string"
    ) {
      throw bridgeProtocolError(operation, "failure payload is malformed");
    }
    return;
  }
  throw bridgeProtocolError(operation, "success flag is not a boolean");
}

function itemKind(operation: LspOperation): string {
  switch (operation) {
    case "get_symbols":
    case "get_workspace_symbols":
      return "symbol";
    case "get_diagnostics":
      return "diagnostic";
    case "get_hover":
      return "hover";
    default:
      return "location";
  }
}

function isValidItem(operation: LspOperation, item: unknown): boolean {
  switch (operation) {
    case "get_symbols":
    case "get_workspace_symbols":
      return isValidSymbol(item);
    case "get_diagnostics":
      return isValidDiagnostic(item);
    case "get_hover":
      return isValidHover(item);
    default:
      return isValidLocation(item);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isValidPosition(value: unknown): boolean {
  return isRecord(value) && isCount(value.line) && isCount(value.character);
}

function isValidRange(value: unknown): boolean {
  if (!isRecord(value) || !isValidPosition(value.start) || !isValidPosition(value.end)) {
    return false;
  }
  const start = value.start as { line: number; character: number };
  const end = value.end as { line: number; character: number };
  return (
    start.line < end.line ||
    (start.line === end.line && start.character <= end.character)
  );
}

/**
 * Bridges normalize every location to a forward-slash workspace-relative
 * path; anything absolute or escaping is either a bridge bug or an attempt
 * to point the model outside its confinement. Both must fail loudly.
 */
function isWorkspaceRelativePath(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.includes("\\")) return false;
  // isAbsolute covers "/x" everywhere; the drive-letter test covers "C:/x"
  // even when this validator runs on a POSIX host.
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value)) return false;
  return !value.split("/").includes("..");
}

function isValidLocation(value: unknown): boolean {
  return (
    isRecord(value) &&
    isWorkspaceRelativePath(value.file) &&
    isValidRange(value.range)
  );
}

function isValidSymbol(value: unknown): boolean {
  // Children nest, so validate iteratively with a visit budget: a malicious
  // payload must not stack-overflow its own validator.
  const queue: unknown[] = [value];
  let visited = 0;
  while (queue.length > 0) {
    visited += 1;
    if (visited > 10_000) return false;
    const symbol = queue.pop();
    if (
      !isRecord(symbol) ||
      typeof symbol.name !== "string" ||
      symbol.name.length === 0 ||
      typeof symbol.kind !== "string" ||
      symbol.kind.length === 0 ||
      (symbol.detail !== undefined && typeof symbol.detail !== "string") ||
      !isValidLocation(symbol.location)
    ) {
      return false;
    }
    if (symbol.children !== undefined) {
      if (!Array.isArray(symbol.children)) return false;
      queue.push(...symbol.children);
    }
  }
  return true;
}

const DIAGNOSTIC_SEVERITIES = new Set([
  "error",
  "warning",
  "information",
  "hint",
  "unknown",
]);

function isValidDiagnostic(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.message === "string" &&
    DIAGNOSTIC_SEVERITIES.has(value.severity as string) &&
    isValidRange(value.range) &&
    (value.source === undefined || typeof value.source === "string") &&
    (value.code === undefined ||
      typeof value.code === "string" ||
      (typeof value.code === "number" && Number.isFinite(value.code)))
  );
}

function isValidHover(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.contents === "string" &&
    (value.range === undefined || isValidRange(value.range))
  );
}

/**
 * Enforce the byte budget on an already shape-validated payload: long strings
 * inside items are trimmed first, then whole items are dropped from the tail.
 * Dropping anything turns the truncated flag on, so the model always knows
 * the list it sees is not the complete provider answer.
 */
function boundResultBytes<T>(data: LspListResult<T>): LspListResult<T> {
  const trimmed = data.items.map((item) => trimStrings(item) as T);
  const kept: T[] = [];
  let budget = MAX_RESULT_JSON_BYTES;
  for (const item of trimmed) {
    const size = Buffer.byteLength(JSON.stringify(item) ?? "null", "utf8");
    if (size > budget) break;
    budget -= size;
    kept.push(item);
  }
  return {
    ...data,
    items: kept,
    truncated: data.truncated || kept.length < trimmed.length,
  };
}

function trimStrings(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_ITEM_STRING_CHARS
      ? `${value.slice(0, MAX_ITEM_STRING_CHARS)}…`
      : value;
  }
  if (Array.isArray(value)) return value.map(trimStrings);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        trimStrings(entry),
      ]),
    );
  }
  return value;
}

function bridgeProtocolError(operation: LspOperation, detail: string): Error {
  const error = new Error(`LSP bridge broke the ${operation} contract: ${detail}`);
  error.name = "LspProtocolError";
  (error as NodeJS.ErrnoException).code = "LSP_PROTOCOL_ERROR";
  return error;
}

function lspTimeoutError(operation: LspOperation, timeoutMs: number): Error {
  const error = new Error(timeoutMessage(operation, timeoutMs));
  error.name = "AbortError";
  return error;
}

function timeoutMessage(operation: LspOperation, timeoutMs: number): string {
  return `LSP operation ${operation} exceeded ${timeoutMs}ms`;
}

function normalizeArguments(
  operation: LspOperation,
  args: Record<string, unknown>,
): LspToolArguments {
  const line = optionalInteger(args, "line", 0);
  const character = optionalInteger(args, "character", 0);
  const requestedMax = optionalInteger(args, "max_results", 1);
  const maxResults = Math.min(requestedMax ?? 50, 200);
  if (operation === "get_workspace_symbols") {
    const query = requireString(args, "query").trim();
    if (query.length === 0) {
      throw new ToolArgumentError(
        "INVALID_ARGS",
        'argument "query" must be a non-empty string',
      );
    }
    return { query, max_results: maxResults };
  }
  const file = requireString(args, "file");
  return {
    file,
    ...(line === undefined ? {} : { line }),
    ...(character === undefined ? {} : { character }),
    max_results: maxResults,
  };
}

function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  minimum: number,
): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < minimum) {
    throw new Error(`argument "${key}" must be an integer >= ${minimum}`);
  }
  return value as number;
}
