import type { RunEventV1, TranscriptEvent } from "@localharness/protocol";
import type { McpToolProgressEvent, ProcessOutputEvent } from "@localharness/tools-node";
import type { ChatPermissionMode } from "./permissions.js";
export type ChatSshMode = "allow" | "deny" | "profile";

/** UI-facing chat lifecycle every chat adapter implements. */
export interface ChatSurface {
  readonly busy: boolean;
  readonly queuedMessageCount: number;
  readonly readOnly: boolean;
  readonly currentPermissionMode: ChatPermissionMode;
  /** Path of the authoritative JSONL transcript for this chat. */
  readonly transcriptPath: string | undefined;
  /**
   * True while the chat holds nothing but its own provenance: no message, no
   * answer. The view shows its starting page for such a chat, and a chat that
   * stays this way never reaches the disk.
   */
  readonly untouched: boolean;
  readonly runEvents: readonly RunEventV1[];
  readonly runEventPath: string | undefined;
  start(): void;
  flush(): Promise<void>;
  /** Every event and how many are on disk; absent in adapters without a recorder. */
  chatEvents?(): { events: readonly TranscriptEvent[]; written: number; recording: boolean };
  handleUserMessage(text: string, images?: string[]): Promise<void>;
  diagnosticObservations(): {
    endpointReachable?: boolean;
    modelCompatible?: boolean;
    httpStatus?: number;
    contextSize?: number;
    supportsImages: boolean;
    lastStopReason?: string;
  };
  postMcpProgress(event: McpToolProgressEvent): void;
  postProcessOutput(event: ProcessOutputEvent): void;
  cancelTurn(): void;
  handleReviewDecision(
    reviewId: string,
    decision: "accept" | "accept_chat" | "undo",
  ): void;
  handleApprovalDecision(
    approvalId: string,
    decision: "deny" | "allow_once" | "allow_chat",
  ): void;
  setPermissionMode(mode: ChatPermissionMode, whileBusy?: boolean): void;
  setSshPolicy(mode: ChatSshMode): void;
  showReviewDiff(reviewId: string, path?: string): Promise<void>;
  dispose(): Promise<void>;
}
