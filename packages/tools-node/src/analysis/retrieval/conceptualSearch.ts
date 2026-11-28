/**
 * Bounded, dependency-free conceptual retrieval for code workspaces.
 *
 * This is deliberately described as code-aware BM25, not as a neural
 * embedding model. It combines identifier splitting, a small bilingual
 * engineering vocabulary, path boosts and line-window chunks. The caller
 * decides when this fallback is appropriate and remains responsible for
 * verifying the returned file hashes.
 */

import { readFile } from "node:fs/promises";
import { sha256 } from "../../common.js";

const DEFAULT_MAX_FILES = 5_000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_CHUNKS = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;
const WINDOW_LINES = 48;
const OVERLAP_LINES = 8;
const MAX_PREVIEW_CHARS = 900;
const MAX_RESULTS_PER_FILE = 1;
const MIN_SCORE = 1.25;

export const CONCEPTUAL_SEARCH_ENGINE = "local-code-bm25-v1";

export interface ConceptualCandidate {
  absolute: string;
  file: string;
}

export interface ConceptualSearchLimits {
  maxFiles?: number;
  maxBytes?: number;
  maxChunks?: number;
}

export interface ConceptualSearchResult {
  file: string;
  startLine: number;
  endLine: number;
  score: number;
  matchedTerms: string[];
  preview: string;
  sha256: string;
}

export interface ConceptualSearchReport {
  engine: typeof CONCEPTUAL_SEARCH_ENGINE;
  results: ConceptualSearchResult[];
  filesScanned: number;
  chunksScored: number;
  bytesRead: number;
  truncated: boolean;
}

interface RankedChunk {
  file: string;
  startLine: number;
  endLine: number;
  preview: string;
  sha256: string;
  frequencies: Map<string, number>;
  pathTerms: Set<string>;
  length: number;
}

/** Natural-language-shaped misses are eligible; identifiers and regex stay exact. */
export function looksConceptual(query: string): boolean {
  const tokens = lexicalTokens(query);
  if (tokens.length < 3 || !/\s/u.test(query)) return false;
  if (/[/\\]|::|=>|[{}()[\]]|\.[*+?]|\\[sdwSDWbB]/u.test(query)) return false;
  return true;
}

export async function conceptualCodeSearch(
  candidates: readonly ConceptualCandidate[],
  query: string,
  limit: number,
  limits: ConceptualSearchLimits = {},
): Promise<ConceptualSearchReport> {
  const maxFiles = boundedPositive(limits.maxFiles, DEFAULT_MAX_FILES);
  const maxBytes = boundedPositive(limits.maxBytes, DEFAULT_MAX_BYTES);
  const maxChunks = boundedPositive(limits.maxChunks, DEFAULT_MAX_CHUNKS);
  const queryTerms = [...new Set(expandTokens(query))];
  const chunks: RankedChunk[] = [];
  let filesScanned = 0;
  let bytesRead = 0;
  let truncated = candidates.length > maxFiles;

  for (const candidate of candidates.slice(0, maxFiles)) {
    if (chunks.length >= maxChunks || bytesRead >= maxBytes) {
      truncated = true;
      break;
    }
    if (isRetrieverVocabularyFile(candidate.file)) continue;
    let source: Buffer;
    try {
      source = await readFile(candidate.absolute);
    } catch {
      continue;
    }
    if (
      source.byteLength === 0 ||
      source.byteLength > MAX_FILE_BYTES ||
      source.subarray(0, 8_192).includes(0)
    ) {
      continue;
    }
    if (bytesRead + source.byteLength > maxBytes) {
      truncated = true;
      break;
    }
    bytesRead += source.byteLength;
    filesScanned += 1;
    const content = source.toString("utf8");
    const digest = sha256(source);
    const fileChunks = chunksForFile(candidate.file, content, digest);
    const remaining = maxChunks - chunks.length;
    chunks.push(...fileChunks.slice(0, remaining));
    if (fileChunks.length > remaining) truncated = true;
  }

  if (chunks.length === 0 || queryTerms.length === 0) {
    return {
      engine: CONCEPTUAL_SEARCH_ENGINE,
      results: [],
      filesScanned,
      chunksScored: chunks.length,
      bytesRead,
      truncated,
    };
  }

  const documentFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const chunk of chunks) {
      if (chunk.frequencies.has(term)) count += 1;
    }
    documentFrequency.set(term, count);
  }
  const averageLength =
    chunks.reduce((total, chunk) => total + chunk.length, 0) / chunks.length;
  const ranked = chunks
    .map((chunk) => scoreChunk(chunk, queryTerms, documentFrequency, chunks.length, averageLength))
    .filter((entry): entry is ConceptualSearchResult => entry !== undefined)
    .sort((left, right) => right.score - left.score || left.file.localeCompare(right.file));

  const perFile = new Map<string, number>();
  const results: ConceptualSearchResult[] = [];
  for (const result of ranked) {
    if ((perFile.get(result.file) ?? 0) >= MAX_RESULTS_PER_FILE) continue;
    results.push(result);
    perFile.set(result.file, (perFile.get(result.file) ?? 0) + 1);
    if (results.length >= limit) break;
  }
  return {
    engine: CONCEPTUAL_SEARCH_ENGINE,
    results,
    filesScanned,
    chunksScored: chunks.length,
    bytesRead,
    truncated,
  };
}

function chunksForFile(file: string, content: string, digest: string): RankedChunk[] {
  const lines = content.split(/\r?\n/u);
  const chunks: RankedChunk[] = [];
  const pathTerms = new Set(expandTokens(file));
  for (let start = 0; start < lines.length; start += WINDOW_LINES - OVERLAP_LINES) {
    const end = Math.min(start + WINDOW_LINES, lines.length);
    const body = lines.slice(start, end).join("\n");
    const frequencies = tokenFrequencies(body);
    // Paths and declaration-shaped lines are strong code-navigation evidence.
    addWeightedTokens(frequencies, file, 3);
    for (const line of lines.slice(start, Math.min(end, start + 12))) {
      if (looksLikeDeclaration(line)) addWeightedTokens(frequencies, line, 1.5);
    }
    const length = [...frequencies.values()].reduce((total, value) => total + value, 0);
    chunks.push({
      file,
      startLine: start + 1,
      endLine: end,
      preview: body.slice(0, MAX_PREVIEW_CHARS),
      sha256: digest,
      frequencies,
      pathTerms,
      length,
    });
    if (end >= lines.length) break;
  }
  return chunks;
}

function scoreChunk(
  chunk: RankedChunk,
  queryTerms: readonly string[],
  documentFrequency: ReadonlyMap<string, number>,
  documentCount: number,
  averageLength: number,
): ConceptualSearchResult | undefined {
  const k1 = 1.4;
  const b = 0.72;
  let score = 0;
  const matchedTerms: string[] = [];
  for (const term of queryTerms) {
    const frequency = chunk.frequencies.get(term) ?? 0;
    if (frequency === 0) continue;
    const df = documentFrequency.get(term) ?? 0;
    const idf = Math.log(1 + (documentCount - df + 0.5) / (df + 0.5));
    const denominator = frequency + k1 * (1 - b + b * (chunk.length / averageLength));
    score += idf * ((frequency * (k1 + 1)) / denominator);
    matchedTerms.push(displayTerm(term));
  }
  const pathMatches = queryTerms.filter((term) => chunk.pathTerms.has(term));
  score += new Set(pathMatches).size * 1.5;
  const distinct = new Set(matchedTerms);
  const minimumMatches = queryTerms.length >= 6 ? 2 : 1;
  score *= sourceWeight(chunk.file);
  if (score < MIN_SCORE || distinct.size < minimumMatches) return undefined;
  return {
    file: chunk.file,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    score: Number(score.toFixed(4)),
    matchedTerms: [...distinct].slice(0, 8),
    preview: chunk.preview,
    sha256: chunk.sha256,
  };
}

function tokenFrequencies(text: string): Map<string, number> {
  const frequencies = new Map<string, number>();
  addWeightedTokens(frequencies, text, 1);
  return frequencies;
}

function addWeightedTokens(
  frequencies: Map<string, number>,
  text: string,
  weight: number,
): void {
  for (const token of expandTokens(text)) {
    frequencies.set(token, (frequencies.get(token) ?? 0) + weight);
  }
}

function expandTokens(text: string): string[] {
  const expanded: string[] = [];
  for (const token of lexicalTokens(text)) {
    if (!STOP_WORDS.has(token)) expanded.push(token);
    const stem = lightStem(token);
    if (stem !== token && !STOP_WORDS.has(stem)) expanded.push(stem);
    const concepts = CONCEPTS_BY_TERM.get(token) ?? CONCEPTS_BY_TERM.get(stem);
    if (concepts) expanded.push(...concepts.map((concept) => `concept:${concept}`));
  }
  return expanded;
}

function lexicalTokens(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .match(/[a-z0-9]+/gu)
    ?.filter((token) => token.length >= 2) ?? [];
}

function lightStem(token: string): string {
  if (token.length <= 4) return token;
  for (const suffix of [
    "mente", "zione", "zioni", "amenti", "amento", "ando", "endo", "ato", "ati", "ata", "ate",
    "ations", "ation", "ments", "ment", "ingly", "edly", "ing", "ers", "ies", "ed", "es", "s",
  ]) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
      return suffix === "ies"
        ? `${token.slice(0, -suffix.length)}y`
        : token.slice(0, -suffix.length);
    }
  }
  return token;
}

function looksLikeDeclaration(line: string): boolean {
  return /^\s*(?:export\s+)?(?:async\s+)?(?:class|interface|type|enum|function|const|let|def|fn|func|public|private|protected)\b/u.test(
    line,
  );
}

function displayTerm(term: string): string {
  return term.startsWith("concept:") ? term.slice("concept:".length) : term;
}

function sourceWeight(file: string): number {
  const lower = file.toLowerCase();
  if (
    /(^|\/)(__tests__|test|tests)\//u.test(lower) ||
    /\.(spec|test)\.[^/]+$/u.test(lower)
  ) {
    return 0.5;
  }
  if (lower.endsWith(".md") || lower.startsWith("docs/")) return 0.4;
  return 1;
}

function isRetrieverVocabularyFile(file: string): boolean {
  return file.toLowerCase().includes("/retrieval/conceptualsearch.");
}

function boundedPositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, fallback)
    : fallback;
}

const STOP_WORDS = new Set([
  "agli", "ai", "al", "alla", "alle", "anche", "che", "come", "con", "dai", "dal", "dalla", "delle",
  "del", "dei", "dentro", "dopo", "dove", "gli", "il", "la", "le", "lo", "mentre", "nel", "nella",
  "non", "ogni", "per", "piu", "prima", "quale", "quando", "questo", "se", "sono", "sul", "sulla",
  "tra", "tutte", "tutti", "tutto", "una", "uno", "viene", "vengono",
  "and", "are", "does", "for", "from", "how", "into", "the", "this", "what", "when", "where", "which",
  "with", "without",
]);

const CONCEPTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["authentication", ["auth", "authenticate", "authentication", "authorization", "credential", "identity", "login", "permesso", "permission"]],
  ["configuration", ["config", "configuration", "configurazione", "option", "preference", "profile", "profilo", "setting", "yaml"]],
  ["validation", ["assert", "check", "controllo", "guard", "sanitize", "validate", "validation", "verifica", "verify"]],
  ["policy", ["admission", "approval", "ask", "chiedere", "conferma", "confirm", "consent", "policy", "politica"]],
  ["failure", ["error", "errore", "exception", "fail", "failure", "fallisce", "guasto", "recover", "retry"]],
  ["concurrency", ["async", "await", "concurrency", "concurrent", "parallel", "parallelo", "promise", "thread", "worker"]],
  ["testing", ["assertion", "fixture", "mock", "prova", "spec", "test", "testing", "vitest"]],
  ["network", ["api", "fetch", "http", "network", "rete", "request", "response", "route", "server"]],
  ["filesystem", ["directory", "file", "filesystem", "folder", "fs", "path", "percorso", "workspace"]],
  ["workspace_boundary", ["boundary", "confine", "escape", "fuori", "outside", "root", "uscire"]],
  ["symlink", ["collegamento", "junction", "realpath", "simbolico", "symlink"]],
  ["dependency", ["dependency", "dipendenza", "export", "import", "module", "package", "require"]],
  ["process", ["command", "comando", "output", "process", "processo", "shell", "spawn", "stderr", "stdout", "task"]],
  ["context", ["budget", "compact", "context", "contesto", "digest", "elide", "token", "transcript"]],
  ["bounded", ["bound", "bounded", "cap", "limita", "limit", "prune", "riduce", "truncate"]],
  ["stale", ["cambia", "changed", "obsoleto", "sourcechanged", "stale"]],
  ["rollback", ["restore", "ripristina", "rollback", "snapshot", "undo"]],
  ["final_delivery", ["conclusione", "consegna", "delivery", "final", "finale", "risposta", "toolfree"]],
  ["architecture", ["architecture", "architettura", "map", "mappa", "project", "progetto"]],
];

const CONCEPTS_BY_TERM = new Map<string, string[]>();
for (const [concept, terms] of CONCEPTS) {
  for (const term of terms) {
    for (const key of new Set([term, lightStem(term)])) {
      const current = CONCEPTS_BY_TERM.get(key) ?? [];
      current.push(concept);
      CONCEPTS_BY_TERM.set(key, current);
    }
  }
}
