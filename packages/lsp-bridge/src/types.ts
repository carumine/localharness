/** Host-neutral diagnostics contracts shared by LocalHarness surfaces. */

export type LspOperation = "get_diagnostics";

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

export interface LspDiagnostic {
  message: string;
  severity: "error" | "warning" | "information" | "hint" | "unknown";
  range: LspRange;
  source?: string;
  code?: string | number;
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
   * list); "unknown" when the provider returned nothing at all.
   */
  providerState?: "available" | "unknown";
  /** TextDocument.version the answer was computed against. */
  documentVersion?: number;
}

export interface LspToolArguments {
  file?: string;
  /** Maximum result count. The bridge applies a conservative default and cap. */
  max_results?: number;
}

export interface LspOperationSuccess {
  success: true;
  operation: "get_diagnostics";
  data: LspListResult<LspDiagnostic>;
}

export interface LspOperationFailure {
  success: false;
  operation: "get_diagnostics";
  error: { code: string; message: string };
}

export type LspOperationResult = LspOperationSuccess | LspOperationFailure;

/** A host-specific service for the diagnostics used by automatic correction. */
export interface LspBridge {
  execute(
    operation: LspOperation,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationResult>;
}
