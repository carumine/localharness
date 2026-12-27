/**
 * Host-side turn tuning. The numbers live in core so the tool adapters and
 * the orchestrator use the same guards; this module is the host-facing entry
 * point for the profile-independent part of the wiring.
 */

import {
  TURN_GUARDS,
  type LocalHarnessConfig,
  type SelfCorrectionConfig,
} from "@localharness/core";

export {
  TURN_GUARDS,
  handoffTriggerFor,
  maxOutputTokensFor,
  toolResultCapBytes,
} from "@localharness/core";

/**
 * Keep the opt-in bit from the old profile section, but take every numeric
 * self-correction limit from the shared guards. The old section remains valid
 * configuration until the later removal; its numbers no longer tune a turn.
 */
export function selfCorrectionGuardConfig(
  config: LocalHarnessConfig,
): SelfCorrectionConfig {
  return {
    ...config.agent.selfCorrection,
    settleMs: TURN_GUARDS.selfCorrection.settleMs,
    maxAttempts: TURN_GUARDS.selfCorrection.maxAttempts,
    maxDiagnostics: TURN_GUARDS.selfCorrection.maxDiagnostics,
  };
}
