/**
 * The bridge between a core waiting for consent and a browser that can answer.
 *
 * The core suspends a turn on a promise; this coordinator holds that promise's
 * resolver, publishes the question, and resolves it when the page answers. The
 * whole file exists so a decision can be correlated back to the exact request
 * it belongs to — an approval that could land on a different call than the one
 * it was shown for would be worse than no approval at all.
 */
import { randomUUID } from "node:crypto";
import type { ToolCallRequest, WorkspaceWarning } from "@localharness/protocol";

export type WebDecision = "deny" | "allow_once" | "allow_session";

export type PendingDecision =
  | {
      id: string;
      kind: "tool";
      callId: string;
      tool: string;
      detail: string;
    }
  | {
      id: string;
      kind: "warning";
      warningId: string;
      detail: string;
    }
  | {
      /** The preview of an external consultation: the exact bytes, approved once or not at all. */
      id: string;
      kind: "consult";
      detail: string;
      sha256: string;
      bytes: number;
    };

interface PendingEntry {
  public: PendingDecision;
  resolve: (decision: WebDecision) => void;
}

/**
 * Correlates browser decisions to host-owned requests and fails closed.
 *
 * Identity comes from the host, never from the page: a tool decision is keyed by
 * the core's own `callId`, so the browser can only answer a question that was
 * actually asked. `decide()` returns false for an id it does not hold, which is
 * how a stale card — from a turn that has since been cancelled — is refused
 * rather than applied to whatever is pending now.
 *
 * Every path that ends a decision without a human ends it as `deny`.
 */
export class DecisionCoordinator {
  private readonly entries = new Map<string, PendingEntry>();

  constructor(private readonly publish: (message: unknown) => void) {}

  requestTool(request: ToolCallRequest, detail: string): Promise<WebDecision> {
    return this.request({
      id: request.callId,
      kind: "tool",
      callId: request.callId,
      tool: request.name,
      detail,
    });
  }

  requestWarning(warning: WorkspaceWarning): Promise<WebDecision> {
    return this.request({
      id: randomUUID(),
      kind: "warning",
      warningId: warning.id,
      detail: warning.message,
    });
  }

  /**
   * The preview of a private consultation. Only `allow_once` approves it: a
   * consent "for the session" does not exist for bytes that leave the machine,
   * so `allow_session` (from a stale or crafted client) counts as a refusal.
   */
  async requestConsult(preview: { id: string; detail: string; sha256: string; bytes: number }): Promise<boolean> {
    const decision = await this.request({ kind: "consult", ...preview });
    return decision === "allow_once";
  }

  pending(): PendingDecision[] {
    return [...this.entries.values()].map((entry) => entry.public);
  }

  decide(id: string, decision: WebDecision): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    entry.resolve(decision);
    this.publish({ type: "decision_resolved", id, decision });
    return true;
  }

  /**
   * Resolve every outstanding decision as a denial.
   *
   * Called when the turn is cancelled. Leaving them unresolved would strand the
   * core on a promise nobody will settle; resolving them as anything but `deny`
   * would let a cancelled turn perform an action the user never approved.
   */
  cancelAll(): void {
    for (const [id, entry] of this.entries) {
      entry.resolve("deny");
      this.publish({ type: "decision_resolved", id, decision: "deny" });
    }
    this.entries.clear();
  }

  /**
   * Register a pending decision and publish it.
   *
   * A second request arriving under an id already in flight denies the first
   * before replacing it: two live promises under one key would leave one of them
   * unresolvable, and the safe way to drop a question nobody answered is `deny`.
   */
  private request(decision: PendingDecision): Promise<WebDecision> {
    return new Promise((resolve) => {
      this.entries.get(decision.id)?.resolve("deny");
      this.entries.set(decision.id, { public: decision, resolve });
      this.publish({ type: "decision_requested", decision });
    });
  }
}
