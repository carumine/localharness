/**
 * Host-side turn tuning. The numbers live in core so the tool adapters and
 * the orchestrator use the same guards; this module is the host-facing entry
 * point for the profile-independent part of the wiring.
 */

import {
  TURN_GUARDS,
  type SelfCorrectionConfig,
} from "@localharness/core";

export {
  TURN_GUARDS,
  handoffTriggerFor,
  maxOutputTokensFor,
  toolResultCapBytes,
} from "@localharness/core";

/** Self-correction is a fixed turn guard; old profile numbers are retired. */
export function selfCorrectionGuardConfig(): SelfCorrectionConfig {
  return {
    enabled: true,
    settleMs: TURN_GUARDS.selfCorrection.settleMs,
    maxAttempts: TURN_GUARDS.selfCorrection.maxAttempts,
    maxDiagnostics: TURN_GUARDS.selfCorrection.maxDiagnostics,
  };
}
