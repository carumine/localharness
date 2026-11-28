import type {
  HostErrorCode,
  ToolError,
  ToolOutcome,
} from "@localharness/protocol";

/** Failure detected before an adapter could establish any workspace effect. */
export function failedOutcome(
  code: HostErrorCode,
  message: string,
): ToolOutcome {
  return {
    status: "failed",
    observations: [],
    changedPaths: [],
    error: hostError(code, message),
  };
}

/** Compile-time gate: an orchestration-authored code must exist in the registry. */
export function hostError(code: HostErrorCode, message: string): ToolError {
  return { code, message };
}
