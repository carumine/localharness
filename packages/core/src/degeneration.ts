/**
 * Degenerate-output watchdog — the text-channel sibling of LoopBudget
 * (a Gemma incident: the model repeated a ~250-char planning block for
 * thousands of tokens; no tool call was ever parsed, so the tool-call
 * budget never engaged and generation ran until the user pressed Stop).
 *
 * The detector watches assistant text/reasoning and, with substantially more
 * conservative thresholds, tool-call arguments. This catches a model copying
 * one method dozens of times into apply_patch before malformed JSON reaches
 * the provider, while ordinary repetitive source remains below the tool span
 * and repeat thresholds.
 */

export interface RepetitionDetectorConfig {
  /**
   * Probe length in chars. A repetition is only searched for once the text
   * tail ends with a block at least this long that already appeared before,
   * so the shortest *reported* period is 1 but the shortest *probed* run is
   * this value. Smaller values find loops earlier but cost more searches.
   */
  probeChars: number;
  /** Minimum count of consecutive verbatim copies of the repeated block. */
  minRepeats: number;
  /**
   * Minimum total chars covered by the consecutive copies. This is the
   * false-positive guard for short periods: "0, 0, 0" in prose is fine, six
   * hundred chars of it are not a sentence anyone intended to write.
   */
  minSpanChars: number;
  /** Inspected tail window; also bounds the longest detectable period. */
  maxTailChars: number;
}

export const DEFAULT_DETECTOR_CONFIG: RepetitionDetectorConfig = {
  probeChars: 48,
  minRepeats: 4,
  minSpanChars: 600,
  maxTailChars: 8192,
};

/** Evidence of a verbatim loop, sized so hosts can report it honestly. */
export interface RepetitionHit {
  /** Exact periodic output. */
  kind?: "verbatim";
  /** Length in chars of the repeating block. */
  period: number;
  /** Number of complete consecutive copies observed. */
  repeats: number;
  /** Total chars of the periodic region (repeats × period, floored). */
  span: number;
  /** One copy of the repeating block, for the stop detail / transcript. */
  sample: string;
  /**
   * Which stream produced the hit. Absent on a bare detector, set by the
   * guard. Without it a stop detail cannot say whether the model was looping
   * while THINKING or while writing a tool argument, and those call for
   * opposite responses: the first is often a model quoting code it is reasoning
   * about, the second is a runaway patch.
   */
  channel?: "content" | "reasoning" | "tool_arguments";
  /**
   * The inspected window at the moment of the hit, verbatim and bounded by
   * maxTailChars. The sample above is one copy of the repeating block, which
   * answers "what did it repeat"; only the whole window answers "would a
   * different threshold have fired here", and that is the question the
   * per-channel relaxation depends on.
   * Kept out of the error message, which stays short enough to show a user.
   */
  tail: string;
}

/**
 * Thrown by a host generate function when it aborts a degenerating stream.
 * The orchestrator maps it to the "degenerate_output" stop reason instead of
 * misreporting a deliberate host abort as a provider fault.
 */
export class DegenerateOutputError extends Error {
  constructor(public readonly hit: RepetitionHit) {
    const sample = hit.sample.length > 80 ? `${hit.sample.slice(0, 80)}…` : hit.sample;
    const description = `a ${hit.period}-char block repeated ${hit.repeats} times`;
    const where = hit.channel ? ` on the ${hit.channel} channel` : "";
    super(`generation aborted${where}: ${description} (${hit.span} chars): ${JSON.stringify(sample)}`);
    this.name = "DegenerateOutputError";
  }
}

/**
 * Per-generation binding of the detector to an abort signal, shared by every
 * host so CLI and extension get identical stopping semantics (the same
 * argument that put LoopBudget in core). Hosts feed each streamed delta; the
 * first hit aborts the transport signal, and unmask() recovers the typed
 * failure from whatever error the aborted fetch surfaced as.
 */
export class StreamLoopGuard {
  private readonly controller = new AbortController();
  private readonly detectors: Record<
    "content" | "reasoning" | "tool_arguments",
    RepetitionDetector
  >;
  private failure: DegenerateOutputError | undefined;

  /** Content and reasoning get separate detectors: interleaving two channels
   *  in one tail could both mask a real loop and fabricate a false period. */
  constructor(config?: Partial<RepetitionDetectorConfig>) {
    this.detectors = {
      content: new RepetitionDetector(config),
      reasoning: new RepetitionDetector(config),
      tool_arguments: new RepetitionDetector({
        ...config,
        minRepeats: Math.max(config?.minRepeats ?? DEFAULT_DETECTOR_CONFIG.minRepeats, 8),
        minSpanChars: Math.max(config?.minSpanChars ?? DEFAULT_DETECTOR_CONFIG.minSpanChars, 2_400),
        maxTailChars: Math.max(config?.maxTailChars ?? DEFAULT_DETECTOR_CONFIG.maxTailChars, 16_384),
      }),
    };
  }

  /**
   * Combine the caller's cancel signal with the guard's kill switch. A plain
   * listener instead of AbortSignal.any keeps the lib requirements of every
   * host unchanged.
   */
  extendSignal(caller?: AbortSignal): AbortSignal {
    if (caller?.aborted) {
      this.controller.abort(caller.reason);
    } else if (caller) {
      caller.addEventListener(
        "abort",
        () => this.controller.abort(caller.reason),
        { once: true },
      );
    }
    return this.controller.signal;
  }

  /** Feed one streamed delta; the first loop hit aborts the extended signal. */
  feed(channel: "content" | "reasoning" | "tool_arguments", text: string): void {
    if (this.failure) return;
    const hit = this.detectors[channel].feed(text);
    if (hit) {
      this.failure = new DegenerateOutputError({ ...hit, channel });
      this.controller.abort(this.failure);
    }
  }

  /**
   * Map the transport error caused by the guard's own abort back to the typed
   * failure; genuine provider faults and user cancels pass through untouched.
   */
  unmask(error: unknown): unknown {
    return this.failure ?? error;
  }
}

/**
 * Streaming detector for verbatim periodic tails. Feed it every delta of ONE
 * text channel (content and reasoning need separate instances so interleaving
 * cannot mask or fake periodicity) and abort the request on the first hit.
 *
 * Method: if the tail ends with two occurrences of the same probe, the
 * distance between them is a candidate period p; the tail is then scanned
 * backwards while tail[i] === tail[i - p] holds. That verifies "the last
 * span chars are the same p-char block repeated" without guessing where the
 * block conceptually starts, and finds the loop no matter how token deltas
 * were sliced. String search over an ≤8 KiB tail per delta is negligible
 * next to token generation time.
 */
export class RepetitionDetector {
  private readonly config: RepetitionDetectorConfig;
  private tail = "";

  constructor(config?: Partial<RepetitionDetectorConfig>) {
    this.config = { ...DEFAULT_DETECTOR_CONFIG, ...config };
    if (
      this.config.probeChars < 8 ||
      this.config.minRepeats < 2 ||
      this.config.minSpanChars < this.config.probeChars ||
      this.config.maxTailChars < this.config.minSpanChars * 2
    ) {
      throw new Error("invalid RepetitionDetectorConfig thresholds");
    }
  }

  /** Append one streamed delta; returns loop evidence on the first hit. */
  feed(delta: string): RepetitionHit | null {
    if (delta.length === 0) return null;
    this.tail = (this.tail + delta).slice(-this.config.maxTailChars);
    return this.detect();
  }

  private detect(): RepetitionHit | null {
    const { probeChars, minRepeats, minSpanChars } = this.config;
    const tail = this.tail;
    if (tail.length < minSpanChars) return null;

    const probeStart = tail.length - probeChars;
    const probe = tail.slice(probeStart);
    // Nearest earlier occurrence of the probe gives the smallest candidate
    // period; a fundamental period shorter than that still verifies below,
    // because periodicity with period p implies matching at every multiple.
    const previous = tail.lastIndexOf(probe, probeStart - 1);
    if (previous >= 0) {
      const period = probeStart - previous;

      // Extend the periodic region backwards from the end of the tail.
      let matched = 0;
      for (let i = tail.length - 1; i >= period; i--) {
        if (tail.charCodeAt(i) !== tail.charCodeAt(i - period)) break;
        matched++;
      }
      const span = matched + period;
      const repeats = Math.floor(span / period);
      if (repeats >= minRepeats && span >= minSpanChars) {
        return {
          kind: "verbatim",
          period,
          repeats,
          span,
          sample: tail.slice(tail.length - period),
          tail,
        };
      }
    }
    return null;
  }
}
