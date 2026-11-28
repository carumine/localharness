/** Host-neutral code-intelligence contracts shared by LocalHarness surfaces. */

export type LspOperation =
  | "get_definition"
  | "get_references"
  | "get_symbols"
  | "get_diagnostics"
  | "get_hover"
  | "get_implementations"
  | "get_type_definition"
  | "get_workspace_symbols";

export interface LspPosition {
  /** Zero-based line number. */
  line: number;
  /** Zero-based UTF-16 character offset (the VS Code/LSP default). */
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  /** Workspace-relative path. */
  file: string;
  range: LspRange;
}

export interface LspSymbol {
  name: string;
  kind: string;
  detail?: string;
  location: LspLocation;
  children?: LspSymbol[];
}

export interface LspDiagnostic {
  message: string;
  severity: "error" | "warning" | "information" | "hint" | "unknown";
  range: LspRange;
  source?: string;
  code?: string | number;
}

export interface LspHover {
  /** Provider hover rendered as plain markdown text. */
  contents: string;
  range?: LspRange;
}

export interface LspListResult<T> {
  items: T[];
  /** Number reported by the provider before LocalHarness bounds the response. */
  total: number;
  /** Results rejected because their URI was outside the active workspace. */
  omittedExternal: number;
  truncated: boolean;
  /**
   * "available" when the host saw an explicit provider answer (even an empty
   * list); "unknown" when the provider returned nothing at all — an empty
   * result then proves NOTHING about the symbol (no provider may be
   * installed or it may still be warming up).
   */
  providerState?: "available" | "unknown";
  /**
   * TextDocument.version the answer was computed against, for file-anchored
   * operations. The host fails the request instead of answering when the
   * buffer changes mid-flight.
   */
  documentVersion?: number;
}

/**
 * Which payload each operation produces. This map is the single source of
 * correlation between an operation name and its data shape; everything below
 * derives from it, so a mismatched pair cannot typecheck.
 */
export interface LspOperationDataMap {
  get_definition: LspListResult<LspLocation>;
  get_references: LspListResult<LspLocation>;
  get_symbols: LspListResult<LspSymbol>;
  get_diagnostics: LspListResult<LspDiagnostic>;
  get_hover: LspListResult<LspHover>;
  get_implementations: LspListResult<LspLocation>;
  get_type_definition: LspListResult<LspLocation>;
  get_workspace_symbols: LspListResult<LspSymbol>;
}

export type LspOperationData = LspOperationDataMap[LspOperation];

export interface LspToolArguments {
  file?: string;
  line?: number;
  character?: number;
  /** Symbol name query for workspace-wide operations (no file anchor). */
  query?: string;
  /** Maximum result count. The bridge applies a conservative default and cap. */
  max_results?: number;
}

export interface LspRenameArguments {
  file: string;
  line: number;
  character: number;
  /** New identifier text; the active language provider validates its syntax. */
  new_name: string;
}

export interface LspRenameTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspRenameFileEdit {
  /** Workspace-relative path, normalized with forward slashes. */
  file: string;
  /** Digest of the clean document version used by the rename provider. */
  beforeSha256: string;
  documentVersion: number;
  edits: LspRenameTextEdit[];
}

export interface LspRenamePlan {
  files: LspRenameFileEdit[];
  totalEdits: number;
}

export type LspRenameResult =
  | { success: true; operation: "rename_symbol"; data: LspRenamePlan }
  | {
      success: false;
      operation: "rename_symbol";
      error: { code: string; message: string };
    };

export interface LspOperationSuccess<O extends LspOperation = LspOperation> {
  success: true;
  operation: O;
  data: LspOperationDataMap[O];
}

export interface LspOperationFailure<O extends LspOperation = LspOperation> {
  success: false;
  operation: O;
  error: { code: string; message: string };
}

/**
 * Distributes over the operations, so the bare `LspOperationResult` is a
 * union of CORRELATED pairs: narrowing `operation` also narrows `data`.
 */
export type LspOperationResult<O extends LspOperation = LspOperation> =
  O extends LspOperation
    ? LspOperationSuccess<O> | LspOperationFailure<O>
    : never;

/**
 * A host-specific semantic service. VS Code delegates to its installed
 * language providers; a future CLI host may own a JSON-RPC language server.
 * The generic signature ties the returned data shape to the requested
 * operation at every call site.
 */
export interface LspBridge {
  execute<O extends LspOperation>(
    operation: O,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationSuccess<O> | LspOperationFailure<O>>;

  /**
   * Optional mutating capability. The bridge only PREPARES a bounded rename
   * plan from the host language provider; the tools package validates hashes
   * and applies the filesystem transaction so Execute/Verify stays intact.
   */
  prepareRename?(
    args: LspRenameArguments,
    signal?: AbortSignal,
  ): Promise<LspRenameResult>;
}
