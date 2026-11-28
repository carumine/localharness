/**
 * LocalHarness Core — LLM-facing types.
 *
 * Message shapes, tool contracts and transcript events live in
 * @localharness/protocol (single source of truth). This module only adds the
 * core-specific configuration types.
 */

export type {
  ChatMessage,
  MessageUsage,
  Role,
  ToolCall,
  ToolDefinition,
} from "@localharness/protocol";

export class LocalHarnessError extends Error {
  /**
   * Preserve a stable optional domain code alongside ordinary Error behavior.
   * Callers can branch on the code while logs and uncaught-error paths retain a
   * useful message and recognizable class name.
   */
  constructor(
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "LocalHarnessError";
  }
}
