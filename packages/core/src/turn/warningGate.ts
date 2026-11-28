/** Host-controlled lifecycle for detector findings raised during one turn. */

import type { WorkspaceWarning } from "@localharness/protocol";
import type { OrchestratorOptions } from "./options.js";
import {
  type LedgerEntry,
  WarningLedger,
  unresolvedWarningsDetail,
} from "./warnings.js";

type WarningGateOptions = Pick<
  OrchestratorOptions,
  "acknowledgeWarning" | "recheckWarnings" | "transcript"
>;

/**
 * Own the warning ledger and every event that changes its observable state.
 * Only a detector re-check or an explicit human acknowledgement can close an
 * open warning; orchestration decides when those gates are consulted.
 */
export class WarningGate {
  private readonly ledger = new WarningLedger();

  constructor(private readonly options: WarningGateOptions) {}

  reset(): void {
    this.ledger.reset();
  }

  advanceRevision(): number {
    return this.ledger.advanceRevision();
  }

  /** Record each new warning once, stamped with the mutation that raised it. */
  open(warnings: readonly WorkspaceWarning[], callId: string): void {
    for (const warning of this.ledger.open(warnings)) {
      this.options.transcript.append({
        type: "warning_opened",
        warning,
        revision: this.ledger.currentRevision,
        callId,
      });
    }
  }

  /** Blocking is armed only when the host can re-run the detector. */
  blocking(): LedgerEntry[] {
    return this.options.recheckWarnings ? this.ledger.blocking() : [];
  }

  unresolvedDetail(): string {
    return unresolvedWarningsDetail(this.ledger.blocking());
  }

  /** Resolve only warnings whose detector no longer reports their identity. */
  async recheck(): Promise<void> {
    const recheck = this.options.recheckWarnings;
    const open = this.ledger.openWarnings();
    if (!recheck || open.length === 0) return;
    let stillPresent: readonly string[];
    try {
      stillPresent = await recheck(open);
    } catch {
      return;
    }
    for (const warningId of this.ledger.resolveMissing(stillPresent)) {
      this.options.transcript.append({
        type: "warning_resolved",
        warningId,
        revision: this.ledger.currentRevision,
      });
    }
  }

  /** Return true only when every supplied blocking warning was acknowledged. */
  async acknowledge(entries: readonly LedgerEntry[]): Promise<boolean> {
    const ask = this.options.acknowledgeWarning;
    if (!ask) return false;
    let allAccepted = true;
    for (const entry of entries) {
      let detail: string | undefined;
      try {
        detail = await ask(entry.warning);
      } catch {
        detail = undefined;
      }
      if (detail === undefined || !this.ledger.acknowledge(entry.warning.id)) {
        allAccepted = false;
        continue;
      }
      this.options.transcript.append({
        type: "warning_acknowledged",
        warningId: entry.warning.id,
        detail,
      });
    }
    return allAccepted;
  }
}
