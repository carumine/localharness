/**
 * Values derived from the server's real context window.
 *
 * Every number here is a safety bound, not a sampling preference. The host
 * profile can still contain the old numeric sections while this module is the
 * only source used to fill a turn's options.
 */

/** Unknown windows use the historical output allowance. */
const UNKNOWN_OUTPUT_TOKENS = 8_192;
/** A response is never allowed to be shorter than this allowance. */
const MIN_OUTPUT_TOKENS = 1_024;
/** A response is never allowed to be longer than this allowance. */
const MAX_OUTPUT_TOKENS = 32_768;
/** Reserve four percent of the window for the next request. */
const HANDOFF_RESERVE_RATIO = 0.04;

/**
 * The shared turn guards. A profile can still carry the old `agent` and
 * `editing` sections while this part of the host ignores their numbers.
 */
export const TURN_GUARDS = {
  /** Consecutive failed tool calls before the turn is stopped. */
  stopAfterRepeatedFailure: 20,
  /** Repetitions of the same tool call before the turn is stopped. */
  maxIdenticalCalls: 20,
  /** Distinct calls one generation may request after duplicate collapse. */
  maxToolCallsPerGeneration: 64,
  /** Fresh generations allowed after a degenerate output. */
  degenerateOutputRetries: 3,
  /** Retries allowed after a transient provider failure. */
  providerRetries: 3,
  /** Retries allowed after a malformed provider tool call. */
  malformedToolCallRetries: 3,
  /** Share of the context window one tool result may occupy. */
  toolResultContextShare: 0.2,
  /** Host-driven diagnostics correction, per turn. */
  selfCorrection: {
    /** Diagnostics corrections allowed in one turn. */
    maxAttempts: 20,
    /** Diagnostic messages requested in one turn. */
    maxDiagnostics: 20,
    /** Wait after diagnostics before asking for a correction. */
    settleMs: 500,
  },
  /** Maximum characters returned by one read_file observation. */
  maxReadFileChars: 262_144,
  /** Share of the window kept as recent messages by compact handoffs. */
  keepRecentRatio: 0.3,
  /** Share of the window used to restore recently read files. */
  restoreRatio: 0.1,
} as const;

/**
 * Output allowance: one quarter of the window, rounded down, clamped to
 * [1,024, 32,768]. An unknown window keeps the historical 8,192 allowance.
 */
export function maxOutputTokensFor(contextSize?: number): number {
  if (contextSize === undefined || !Number.isFinite(contextSize) || contextSize <= 0) {
    return UNKNOWN_OUTPUT_TOKENS;
  }
  return Math.min(MAX_OUTPUT_TOKENS, Math.max(MIN_OUTPUT_TOKENS, Math.floor(contextSize / 4)));
}

/** The literal window formula, before rounding-boundary monotonicity is kept. */
function rawHandoffTriggerFor(contextSize: number): number {
  const reserve = Math.ceil(contextSize * HANDOFF_RESERVE_RATIO);
  const minimum = Math.ceil(contextSize / 2);
  return Math.max(minimum, contextSize - maxOutputTokensFor(contextSize) - reserve);
}

/**
 * Token occupancy at which an automatic handoff becomes due. Leave room for a
 * full output allowance and a four-percent reserve, rounded up; never go below
 * half the window. The result is a token count, not a ratio.
 *
 * Rounding the quarter and the reserve independently can make the literal
 * expression fall by one token at a boundary. A larger window must not lower
 * the limit, so carry forward the preceding token threshold. The published
 * examples are unchanged by this guard.
 */
export function handoffTriggerFor(contextSize: number): number {
  if (!Number.isFinite(contextSize) || contextSize <= 0) return 0;
  const trigger = rawHandoffTriggerFor(contextSize);
  return contextSize <= 1 ? trigger : Math.max(trigger, rawHandoffTriggerFor(contextSize - 1));
}
