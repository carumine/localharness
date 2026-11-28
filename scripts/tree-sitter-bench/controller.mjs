/**
 * Benchmark controller: spawns every cold sample in a fresh Node process,
 * aggregates the samples and prints the final JSON report on stdout.
 * Progress goes to stderr, so stdout stays one parseable JSON document.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_COLD_SAMPLES,
  QUICK_COLD_SAMPLES,
  SCENARIOS,
  SCHEMA_VERSION,
  WARMUP_LANGUAGES,
} from "./scenarios.mjs";
import { summarize } from "./stats.mjs";

const WORKER_PATH = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const MIB = 1024 * 1024;
const TIMING_METRICS = ["warmupMs", "firstParseMs", "cacheHitMs"];
const MEMORY_FIELDS = ["rss", "heapUsed", "external", "arrayBuffers"];
const ANALYZE_OPTIONS = { maxSymbols: 500 };

export function parseArgs(argv) {
  const options = { quick: false };
  for (const arg of argv) {
    if (arg === "--quick") {
      options.quick = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function runWorker(config) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_PATH, JSON.stringify(config)], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`benchmark worker exited with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`benchmark worker stdout is not valid JSON: ${error.message}`));
      }
    });
  });
}

function round(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function roundSummary(summary) {
  return {
    count: summary.count,
    min: round(summary.min, 3),
    p50: round(summary.p50, 3),
    p95: round(summary.p95, 3),
    max: round(summary.max, 3),
  };
}

function aggregateScenario(scenario, samples) {
  // Deterministic corpus: every cold sample must have seen the same source,
  // and the synthetic sources must parse clean — anything else is a bug in
  // the benchmark itself, not a measurement.
  for (const sample of samples) {
    if (sample.chars !== samples[0].chars || sample.symbolsReturned !== samples[0].symbolsReturned) {
      throw new Error(`scenario ${scenario.id} produced non-deterministic samples`);
    }
    if (sample.hasErrors) {
      throw new Error(`scenario ${scenario.id} parsed a synthetic source with errors`);
    }
  }
  const aggregated = {
    id: scenario.id,
    language: scenario.language,
    file: scenario.file,
    targetChars: scenario.targetChars,
    chars: samples[0].chars,
    symbolsReturned: samples[0].symbolsReturned,
    scanTruncated: samples[0].scanTruncated,
    hasErrors: samples[0].hasErrors,
    memoryDeltaMiB: {},
  };
  for (const metric of TIMING_METRICS) {
    aggregated[metric] = roundSummary(summarize(samples.map((sample) => sample[metric])));
  }
  for (const field of MEMORY_FIELDS) {
    aggregated.memoryDeltaMiB[field] = roundSummary(
      summarize(samples.map((sample) => (sample.memoryAfter[field] - sample.memoryBefore[field]) / MIB)),
    );
  }
  return aggregated;
}

export async function run(argv) {
  const options = parseArgs(argv);
  const coldSamples = options.quick ? QUICK_COLD_SAMPLES : DEFAULT_COLD_SAMPLES;
  process.stderr.write(
    `[measure-tree-sitter] ${SCENARIOS.length} scenarios x ${coldSamples} cold samples (quick=${options.quick})\n`,
  );
  const scenarios = [];
  for (const scenario of SCENARIOS) {
    const samples = [];
    for (let index = 0; index < coldSamples; index += 1) {
      process.stderr.write(`[measure-tree-sitter] ${scenario.id} sample ${index + 1}/${coldSamples}\n`);
      samples.push(
        await runWorker({
          warmupLanguages: WARMUP_LANGUAGES,
          corpus: scenario.corpus,
          file: scenario.file,
          targetChars: scenario.targetChars,
          analyzeOptions: ANALYZE_OPTIONS,
        }),
      );
    }
    scenarios.push(aggregateScenario(scenario, samples));
  }
  const report = {
    schemaVersion: SCHEMA_VERSION,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    parameters: {
      coldSamples,
      quick: options.quick,
      warmupLanguages: WARMUP_LANGUAGES,
      analyzeOptions: ANALYZE_OPTIONS,
      explicitGc: "none",
      scenarioIds: SCENARIOS.map((scenario) => scenario.id),
    },
    workspaceFilesScanned: 0,
    scenarios,
  };
  console.log(JSON.stringify(report, null, 2));
  return report;
}
