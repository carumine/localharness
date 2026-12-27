/**
 * Execute/Verify contract implemented by tool packages.
 *
 * The split is deliberate: `execute` reports what happened, `verify` checks
 * the postcondition against the real workspace, and only the orchestrator
 * combines the two into a ToolOutcome. Neither the model nor the tool can
 * declare its own success.
 */

import type {
  ChangedPathsOrigin,
  Observation,
  PathChange,
  ToolError,
  Verification,
} from "./outcome.js";
import type { ToolSpec } from "./tools.js";
import type { WorkspaceWarning } from "./warnings.js";

export interface ToolExecutionContext {
  /** Cancels host-driven compound tools such as focused editor generations. */
  signal?: AbortSignal;
}

/**
 * An image produced by a read-only adapter for the next provider request.
 * The data URL is deliberately transport-only: it is not part of ToolOutcome
 * and must not be written to the transcript or replayed from it.
 */
export interface ToolImage {
  /** Workspace-relative path, also used in the textual observation. */
  path: string;
  /** Self-contained data URL accepted by llama-server's image_url part. */
  dataUrl: string;
  /** Decoded file size, recorded without retaining the bytes in an outcome. */
  sizeBytes: number;
  /** SHA-256 of the decoded file, for the audit line and verification. */
  sha256: string;
  mimeType?: string;
  width?: number;
  height?: number;
}

/** What execution produced, before any verification. */
export interface RawExecution {
  observations: Observation[];
  changedPaths: PathChange[];
  /** Provider-only image parts; never copied into ToolOutcome or transcript events. */
  images?: readonly ToolImage[];
  /**
   * Whether the adapter promised these paths or merely noticed them.
   *
   * Carried through to the outcome, because the difference decides how a
   * failure is reported: a declared change that failed may have left the
   * workspace half-done, a noticed one says only that the command failed.
   * Absent means declared — the stricter reading, which is the safe default.
   */
  changedPathsOrigin?: ChangedPathsOrigin;
  /** Present when execution itself failed (exception, invalid args, EEXIST...). */
  error?: ToolError;
  /**
   * Executor-provided data the verifier needs to check the postcondition
   * (e.g. the expected content hash after an edit). Never shown to the model.
   */
  verificationHint?: Record<string, unknown>;
  /**
   * Structured defects the adapter found in the change it just made. The same
   * sentences also travel as `notice` observations, because that is what a
   * human reads; these carry the identity and severity the turn loop needs to
   * re-check them and to refuse a closing "done" while one is still open.
   * Opened only when the outcome ends up `succeeded`: a change that did not
   * survive verification or review has nothing to warn about.
   */
  warnings?: WorkspaceWarning[];
}

export interface ToolAdapter {
  spec: ToolSpec;
  execute(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<RawExecution>;
  /**
   * Check the postcondition against the real state. Called by the
   * orchestrator after `execute`; must inspect the workspace again rather
   * than trust anything `execute` claimed.
   */
  verify(
    args: Record<string, unknown>,
    raw: RawExecution,
  ): Promise<Verification>;
  /**
   * Whether the adapter may currently be offered to the model. Hosts use this
   * for capabilities established by a probe after the tool catalog was built;
   * an unavailable adapter is also refused if the model calls it anyway.
   */
  isAvailable?(): boolean;
  /**
   * Drop any state that assumes earlier observations are still in the model's
   * window. Called when the host replaces the conversation with a fresh
   * context (a context handoff): an adapter that answers a repeat with a
   * pointer to an earlier copy must serve the bytes again afterwards.
   */
  forgetConversation?(): void;
  /**
   * What the model still has to be told before a turn that asks for nothing
   * more is recorded as completed, or undefined. The host asks every adapter
   * once the model stops calling tools, and — once per turn — puts what it
   * gets in front of the model for one more generation.
   *
   * For state only the adapter can see and an answer could rest on unseen: a
   * background process that was started and never read. An adapter reports
   * each such fact once; it is a notice, not a gate, and the turn closes
   * whatever the model does with it.
   */
  pendingNotice?(): string | undefined;
}
