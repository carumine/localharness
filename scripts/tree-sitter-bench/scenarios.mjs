/**
 * Benchmark matrix and run defaults. Kept separate from the controller so
 * tests can import the contract without spawning any process.
 */

export const SCHEMA_VERSION = 1;

/** The measured default: never lowered by the quick mode. */
export const DEFAULT_COLD_SAMPLES = 7;
/** Short mode for tests: still >= 2 so p50/p95 stay defined. */
export const QUICK_COLD_SAMPLES = 2;

/** The extension warmup set: hosts fire this in the background at startup. */
export const WARMUP_LANGUAGES = ["javascript", "typescript", "tsx"];

/**
 * One cold process per sample per scenario. `corpus` selects the synthetic
 * generator; python stands in for the lazy grammars — the ones warmup does
 * NOT preload — so its first parse includes the first grammar load.
 */
export const SCENARIOS = [
  {
    id: "typescript-10k",
    language: "typescript",
    file: "sample-10k.ts",
    corpus: "typescript",
    targetChars: 10_000,
  },
  {
    id: "typescript-100k",
    language: "typescript",
    file: "sample-100k.ts",
    corpus: "typescript",
    targetChars: 100_000,
  },
  {
    id: "javascript-10k",
    language: "javascript",
    file: "sample-10k.js",
    corpus: "javascript",
    targetChars: 10_000,
  },
  {
    id: "python-10k-lazy",
    language: "python",
    file: "sample-10k.py",
    corpus: "python",
    targetChars: 10_000,
  },
];
