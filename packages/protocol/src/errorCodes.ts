/** Effects an operator must assume after observing a stable host error. */
export type ErrorEffect =
  | "none"
  | "workspace_may_have_changed"
  | "external_effect_may_have_occurred";

export interface HostErrorMetadata {
  category:
    | "cancellation"
    | "input"
    | "policy"
    | "preparation"
    | "verification"
    | "review"
    | "persistence"
    | "patch";
  retryable: boolean;
  effect: ErrorEffect;
  meaning: string;
  operatorAction: string;
}

/**
 * Stable failures authored by the orchestration boundary.
 *
 * Adapter transports may preserve external codes such as ENOENT, MCP_TIMEOUT
 * or LSP_TIMEOUT; ToolError.code therefore remains a string. This registry is
 * narrower on purpose: it owns the codes LocalHarness itself invents while
 * admitting, executing, verifying, reviewing and replaying a tool call.
 */
export const HOST_ERROR_CODES = {
  CANCELLED: {
    category: "cancellation",
    retryable: false,
    effect: "workspace_may_have_changed",
    meaning: "The user stopped an in-flight provider or tool operation.",
    operatorAction: "Inspect the transcript before deciding whether to retry.",
  },
  INVALID_ARGS: {
    category: "input",
    retryable: true,
    effect: "none",
    meaning: "A model-authored tool request did not satisfy the tool contract.",
    operatorAction: "Correct the arguments; do not repeat the same request unchanged.",
  },
  UNKNOWN_TOOL: {
    category: "input",
    retryable: true,
    effect: "none",
    meaning: "The provider requested a tool absent from the admitted catalog.",
    operatorAction: "Use a declared tool or correct the active host/profile configuration.",
  },
  REPEATED_FAILED_CALL: {
    category: "input",
    retryable: true,
    effect: "none",
    meaning:
      "The model re-sent, unchanged, a tool call that had already failed while the workspace had not changed; the host answered with the earlier failure without executing it.",
    operatorAction:
      "None for one occurrence; a run of them means the model cannot act on the quoted failure.",
  },
  POLICY_DENIED: {
    category: "policy",
    retryable: false,
    effect: "none",
    meaning: "Host policy or the operator denied the proposed effect before execution.",
    operatorAction: "Change policy or grant consent only after reviewing the proposed effect.",
  },
  PREPARE_FAILED: {
    category: "preparation",
    retryable: true,
    effect: "none",
    meaning: "The host could not capture the pre-execution state required for safe review.",
    operatorAction: "Resolve the preparation error before attempting the mutation again.",
  },
  VERIFY_FAILED: {
    category: "verification",
    retryable: true,
    effect: "workspace_may_have_changed",
    meaning: "Execution returned, but the independent postcondition check failed.",
    operatorAction: "Treat the operation as failed and inspect the observed workspace state.",
  },
  REVIEW_FAILED: {
    category: "review",
    retryable: false,
    effect: "workspace_may_have_changed",
    meaning: "The host could not complete the post-mutation Accept/Undo review safely.",
    operatorAction: "Inspect the workspace and transcript; do not assume Accept or Undo won.",
  },
  PATCH_WRITE_FAILED: {
    category: "patch",
    retryable: true,
    effect: "none",
    meaning: "Patch publication failed and rollback restored the pre-patch state.",
    operatorAction: "Fix the reported filesystem problem before retrying.",
  },
  ROLLBACK_INCOMPLETE: {
    category: "patch",
    retryable: false,
    effect: "workspace_may_have_changed",
    meaning: "Patch publication failed and rollback could not prove full restoration.",
    operatorAction: "Stop automation and inspect the named files and recovery journal.",
  },
  TRANSCRIPT_INCOMPLETE: {
    category: "persistence",
    retryable: false,
    effect: "external_effect_may_have_occurred",
    meaning: "Replay found a proposed tool call without its terminal outcome.",
    operatorAction: "Use workspace evidence to reconstruct the outcome; never invent success.",
  },
} as const satisfies Record<string, HostErrorMetadata>;

export type HostErrorCode = keyof typeof HOST_ERROR_CODES;

export function isHostErrorCode(code: string): code is HostErrorCode {
  return Object.hasOwn(HOST_ERROR_CODES, code);
}
