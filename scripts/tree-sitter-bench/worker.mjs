/**
 * One cold benchmark sample. The controller spawns this file in a FRESH Node
 * process per sample, so the static caches of TreeSitterAnalyzer (runtime
 * init, compiled grammars, outline LRU) start empty every time. Calling the
 * same analyzer twice is never reported as cold: within one sample only the
 * first analyze() is a parse; the second is explicitly the cache hit.
 *
 * Protocol: argv[2] is the JSON run config; stdout carries exactly one JSON
 * object; anything diagnostic goes to stderr.
 */
import { performance } from "node:perf_hooks";
import { TreeSitterAnalyzer } from "../../packages/syntax-tree/dist/index.js";
import { generateSource } from "./corpus.mjs";

const MEMORY_FIELDS = ["rss", "heapUsed", "external", "arrayBuffers"];

function memorySnapshot() {
  const usage = process.memoryUsage();
  const snapshot = {};
  for (const field of MEMORY_FIELDS) {
    snapshot[field] = usage[field];
  }
  return snapshot;
}

const config = JSON.parse(process.argv[2] ?? "{}");

// No explicit GC: the before/after photographs include V8/Node allocation
// noise, so the delta is never presented as Tree-sitter-exclusive memory.
const memoryBefore = memorySnapshot();
const analyzer = new TreeSitterAnalyzer();

const warmupStarted = performance.now();
await analyzer.warmup(config.warmupLanguages);
const warmupMs = performance.now() - warmupStarted;

const source = generateSource(config.corpus, config.targetChars);

const firstStarted = performance.now();
const first = await analyzer.analyze(config.file, source, config.analyzeOptions);
const firstParseMs = performance.now() - firstStarted;

const cachedStarted = performance.now();
await analyzer.analyze(config.file, source, config.analyzeOptions);
const cacheHitMs = performance.now() - cachedStarted;

console.log(
  JSON.stringify({
    warmupMs,
    firstParseMs,
    cacheHitMs,
    chars: source.length,
    symbolsReturned: first.symbols.length,
    scanTruncated: first.scanTruncated,
    hasErrors: first.hasErrors,
    memoryBefore,
    memoryAfter: memorySnapshot(),
  }),
);
