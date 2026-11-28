/**
 * Inline admission requests for mutating tools. The coordinator owns no
 * policy: it only ties one host-created tool call id to one explicit user
 * decision and fails closed when the view or turn disappears.
 */

import type { ToolCallRequest } from "@localharness/protocol";

export type ApprovalDecision = "deny" | "allow_once" | "allow_chat";

export class ApprovalCoordinator {
  private readonly pending = new Map<
    string,
    (decision: ApprovalDecision) => void
  >();

  constructor(private readonly post: (message: unknown) => void) {}

  request(
    request: ToolCallRequest,
    detail: string,
  ): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      // Call ids are host correlation ids. Replacing a duplicate must not
      // leave the older waiter alive and capable of executing later.
      this.pending.get(request.callId)?.("deny");
      this.pending.set(request.callId, resolve);
      this.post({
        type: "approval_requested",
        approvalId: request.callId,
        tool: request.name,
        detail,
      });
    });
  }

  decide(approvalId: string, decision: ApprovalDecision): void {
    const resolve = this.pending.get(approvalId);
    if (!resolve) return;
    this.pending.delete(approvalId);
    resolve(decision);
    this.post({ type: "approval_resolved", approvalId, decision });
  }

  /** A vanished prompt is never consent. */
  cancelAll(): void {
    for (const [approvalId, resolve] of this.pending) {
      resolve("deny");
      this.post({ type: "approval_resolved", approvalId, decision: "deny" });
    }
    this.pending.clear();
  }
}
