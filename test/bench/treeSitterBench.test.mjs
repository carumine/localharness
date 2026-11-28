/**
 * Contract and invariant tests for the Tree-sitter cold/warm benchmark.
 * They assert shapes, determinism and schema — never variable milliseconds.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CORPUS_KINDS, generateSource } from "../../scripts/tree-sitter-bench/corpus.mjs";
import { parseArgs } from "../../scripts/tree-sitter-bench/controller.mjs";
import {
  DEFAULT_COLD_SAMPLES,
  QUICK_COLD_SAMPLES,
  SCENARIOS,
  SCHEMA_VERSION,
  WARMUP_LANGUAGES,
} from "../../scripts/tree-sitter-bench/scenarios.mjs";
import { quantile, summarize } from "../../scripts/tree-sitter-bench/stats.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const TIMING_METRICS = ["warmupMs", "firstParseMs", "cacheHitMs"];
const MEMORY_FIELDS = ["rss", "heapUsed", "external", "arrayBuffers"];

describe("benchmark statistics", () => {
  it("computes exact order statistics on a known sample", () => {
    const summary = summarize([1, 2, 3, 4, 5, 6, 7]);
    expect(summary.count).toBe(7);
    expect(summary.min).toBe(1);
    expect(summary.p50).toBe(4);
    // Linear interpolation at position 5.7 between 6 and 7.
    expect(summary.p95).toBeCloseTo(6.7, 10);
    expect(summary.max).toBe(7);
  });

  it("lands exactly on an element when the rank is integral", () => {
    const values = Array.from({ length: 21 }, (_, index) => index + 1);
    const summary = summarize(values);
    expect(summary.p50).toBe(11);
    expect(summary.p95).toBe(20);
  });

  it("is deterministic and input-order independent", () => {
    const shuffled = [7, 3, 1, 5, 2, 6, 4];
    expect(summarize(shuffled)).toEqual(summarize([1, 2, 3, 4, 5, 6, 7]));
    // The input array must not be mutated by the sort.
    expect(shuffled).toEqual([7, 3, 1, 5, 2, 6, 4]);
    expect(quantile([3, 1, 2], 0.5)).toBe(quantile([1, 2, 3], 0.5));
  });

  it("collapses a single sample to every statistic", () => {
    expect(summarize([42])).toEqual({ count: 1, min: 42, p50: 42, p95: 42, max: 42 });
  });

  it("keeps min <= p50 <= p95 <= max", () => {
    const summary = summarize([12.5, 0.25, 99, 7, 7, 3.125, 55.5]);
    expect(summary.min).toBeLessThanOrEqual(summary.p50);
    expect(summary.p50).toBeLessThanOrEqual(summary.p95);
    expect(summary.p95).toBeLessThanOrEqual(summary.max);
  });

  it("rejects empty input and out-of-range probabilities", () => {
    expect(() => summarize([])).toThrow();
    expect(() => quantile([], 0.5)).toThrow();
    expect(() => quantile([1], -0.1)).toThrow();
    expect(() => quantile([1], 1.5)).toThrow();
  });
});

describe("synthetic corpus", () => {
  it("covers exactly the benchmark languages", () => {
    expect(CORPUS_KINDS).toEqual(["typescript", "javascript", "python"]);
  });

  it.each(CORPUS_KINDS)("is deterministic and reaches the target for %s", (kind) => {
    const first = generateSource(kind, 10_000);
    const second = generateSource(kind, 10_000);
    expect(first).toBe(second);
    expect(first.length).toBeGreaterThanOrEqual(10_000);
  });

  it("emits declaration-shaped source for every kind", () => {
    expect(generateSource("typescript", 500)).toContain(
      "export function value0(input: number): number",
    );
    expect(generateSource("javascript", 500)).toContain("function value0(input)");
    expect(generateSource("python", 500)).toContain("def value_0(input):");
  });

  it("rejects unknown kinds and non-positive targets", () => {
    expect(() => generateSource("cobol", 100)).toThrow();
    expect(() => generateSource("typescript", 0)).toThrow();
    expect(() => generateSource("typescript", -5)).toThrow();
    expect(() => generateSource("typescript", 10.5)).toThrow();
  });
});

describe("scenario matrix", () => {
  it("keeps the measured default and a shorter quick mode", () => {
    expect(DEFAULT_COLD_SAMPLES).toBeGreaterThanOrEqual(7);
    expect(QUICK_COLD_SAMPLES).toBeGreaterThanOrEqual(2);
    expect(QUICK_COLD_SAMPLES).toBeLessThan(DEFAULT_COLD_SAMPLES);
  });

  it("measures the required matrix with valid corpora", () => {
    const ids = SCENARIOS.map((scenario) => scenario.id);
    expect(ids).toEqual([
      "typescript-10k",
      "typescript-100k",
      "javascript-10k",
      "python-10k-lazy",
    ]);
    for (const scenario of SCENARIOS) {
      expect(CORPUS_KINDS).toContain(scenario.corpus);
      expect(scenario.targetChars).toBeGreaterThan(0);
    }
  });

  it("keeps the lazy grammar out of the warmup set", () => {
    const lazy = SCENARIOS.find((scenario) => scenario.id === "python-10k-lazy");
    expect(WARMUP_LANGUAGES).toEqual(["javascript", "typescript", "tsx"]);
    expect(WARMUP_LANGUAGES).not.toContain(lazy.language);
  });
});

describe("cli options", () => {
  it("defaults to the measured run", () => {
    expect(parseArgs([])).toEqual({ quick: false });
  });

  it("accepts --quick", () => {
    expect(parseArgs(["--quick"])).toEqual({ quick: true });
  });

  it("rejects unknown options", () => {
    expect(() => parseArgs(["--loud"])).toThrow();
  });
});

describe("quick run output contract", () => {
  const entry = resolve(root, "scripts/measure-tree-sitter.mjs");

  it("requires the syntax-tree build (npm run build -w @localharness/syntax-tree)", () => {
    expect(existsSync(resolve(root, "packages/syntax-tree/dist/index.js"))).toBe(true);
    expect(existsSync(resolve(root, "packages/syntax-tree/dist/syntax-wasm"))).toBe(true);
  });

  it(
    "prints exactly one parseable JSON report on stdout",
    () => {
      const result = spawnSync(process.execPath, [entry, "--quick"], {
        cwd: root,
        encoding: "utf8",
        timeout: 240_000,
      });
      expect(result.status).toBe(0);
      // The whole stdout must be ONE JSON document: progress lives on stderr.
      expect(result.stdout.trim().startsWith("{")).toBe(true);
      const report = JSON.parse(result.stdout);
      expect(result.stderr).toContain("[measure-tree-sitter]");

      expect(report.schemaVersion).toBe(SCHEMA_VERSION);
      expect(report.node).toBe(process.version);
      expect(report.platform).toBe(`${process.platform}-${process.arch}`);
      expect(report.workspaceFilesScanned).toBe(0);
      expect(report.parameters).toMatchObject({
        coldSamples: QUICK_COLD_SAMPLES,
        quick: true,
        warmupLanguages: WARMUP_LANGUAGES,
        explicitGc: "none",
      });
      expect(report.parameters.scenarioIds).toEqual(
        SCENARIOS.map((scenario) => scenario.id),
      );

      expect(report.scenarios).toHaveLength(SCENARIOS.length);
      for (const [index, scenario] of report.scenarios.entries()) {
        const spec = SCENARIOS[index];
        expect(scenario.id).toBe(spec.id);
        expect(scenario.language).toBe(spec.language);
        expect(scenario.chars).toBeGreaterThanOrEqual(spec.targetChars);
        expect(scenario.hasErrors).toBe(false);
        expect(scenario.scanTruncated).toBe(false);
        expect(scenario.symbolsReturned).toBeGreaterThan(0);
        for (const metric of TIMING_METRICS) {
          const stats = scenario[metric];
          expect(stats.count).toBe(QUICK_COLD_SAMPLES);
          expect(Number.isFinite(stats.min)).toBe(true);
          expect(stats.min).toBeGreaterThanOrEqual(0);
          expect(stats.min).toBeLessThanOrEqual(stats.p50);
          expect(stats.p50).toBeLessThanOrEqual(stats.p95);
          expect(stats.p95).toBeLessThanOrEqual(stats.max);
        }
        for (const field of MEMORY_FIELDS) {
          const stats = scenario.memoryDeltaMiB[field];
          expect(stats.count).toBe(QUICK_COLD_SAMPLES);
          for (const key of ["min", "p50", "p95", "max"]) {
            expect(Number.isFinite(stats[key])).toBe(true);
          }
          // Deltas may legitimately be negative (GC noise): finiteness and
          // ordering only, never a sign assertion.
          expect(stats.min).toBeLessThanOrEqual(stats.max);
        }
      }
    },
    240_000,
  );
});
