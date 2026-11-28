import type { LspBridge, LspDiagnostic } from "./types.js";

export interface ErrorDiagnosticSnapshot {
  state: "available" | "unknown" | "unavailable";
  diagnostics: Array<Omit<LspDiagnostic, "severity">>;
  detail?: string;
}

/**
 * Adapt the shared LspBridge into the small snapshot contract consumed by the
 * core self-correction loop. The deadline is host-owned even when a provider
 * ignores cancellation, and only error severity participates in regressions.
 */
export async function readErrorDiagnostics(
  bridge: LspBridge,
  file: string,
  timeoutMs = 3_000,
): Promise<ErrorDiagnosticSnapshot> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`diagnostics timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    const pending = bridge.execute(
      "get_diagnostics",
      { file, max_results: 200 },
      controller.signal,
    );
    pending.catch(() => {});
    const response = await Promise.race([pending, timeout]);
    if (!response.success) {
      return {
        state: "unavailable",
        diagnostics: [],
        detail: `${response.error.code}: ${response.error.message}`,
      };
    }
    const state = response.data.providerState ?? "available";
    return {
      state,
      diagnostics: response.data.items
        .filter((diagnostic) => diagnostic.severity === "error")
        .map(({ severity: _severity, ...diagnostic }) => diagnostic),
      ...(response.data.truncated
        ? { detail: `diagnostics truncated at ${response.data.items.length}/${response.data.total}` }
        : {}),
    };
  } catch (error) {
    return { state: "unavailable", diagnostics: [], detail: String(error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
