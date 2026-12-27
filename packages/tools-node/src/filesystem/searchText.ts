/**
 * search_text — readonly full-text search across the workspace. Built for
 * the model's "find where this pattern lives" step that symbol search cannot
 * answer (strings, comments, config keys, usage idioms). Everything is
 * bounded: files scanned, bytes read, matches returned, payload bytes.
 */

import { readFile } from "node:fs/promises";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  observe,
  readScannableText,
  requireString,
  resolveRealWithinWorkspace,
  sha256,
  statKind,
  throwIfCancelled,
  ToolArgumentError,
  toToolError,
} from "../common.js";
import { RegexLineScanner, RegexScanTimeoutError } from "./regexScan.js";
import {
  conceptualCodeSearch,
  looksConceptual,
  type ConceptualCandidate,
  type ConceptualSearchLimits,
} from "../analysis/retrieval/conceptualSearch.js";
import { walkWorkspace } from "./workspaceWalk.js";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILES_SCANNED = 20_000;
const MAX_LINE_CHARS = 2_000;
const MAX_MATCH_TEXT_CHARS = 300;
const MAX_QUERY_CHARS = 256;
const MAX_RESULT_JSON_BYTES = 96 * 1024;
const DEFAULT_MAX_RESULTS = 50;
const HARD_MAX_RESULTS = 200;
/**
 * Exclusion globs one call may carry. Each one is a regex tested against every
 * scanned path, so the cap is what keeps a filter from costing more than the
 * scan it was meant to shorten.
 */
const MAX_EXCLUDE_PATTERNS = 32;
/**
 * Total matching time granted to one regex scan. A model-supplied pattern is
 * executed in a killable worker (see regexScan.ts): when the budget runs out
 * the call fails with REGEX_TIMEOUT instead of freezing the host.
 */
const DEFAULT_REGEX_BUDGET_MS = 2_000;

export interface SearchTextOptions {
  /** Override the regex matching budget (tests use a small value). */
  regexBudgetMs?: number;
  /** Bounded conceptual fallback overrides; omitted uses production caps. */
  conceptual?: ConceptualSearchLimits | false;
  /**
   * Files never read, by workspace-relative path: the host passes the
   * credential-file guard (`tools.sensitiveFiles`) here, so a search across
   * the tree cannot print a `.env` line by line. Counted in `filesWithheld`.
   */
  withholdFile?: (relative: string) => boolean;
}

interface TextMatch {
  file: string;
  /** 1-based, matching editor gutters. */
  line: number;
  /** 0-based UTF-16 offset of the first match in the line. */
  character: number;
  text: string;
}

interface ScanResult {
  filesExcluded: number;
  filesWithheld: number;
  scanTruncated: boolean;
  filesScanned: number;
  filesMatched: number;
  totalMatches: number;
  matches: TextMatch[];
  conceptualCandidates: ConceptualCandidate[];
}

export function searchTextTool(
  workspaceRoot: string,
  options: SearchTextOptions = {},
): ToolAdapter {
  const regexBudgetMs = options.regexBudgetMs ?? DEFAULT_REGEX_BUDGET_MS;
  return {
    spec: {
      name: "search_text",
      description:
        "Search file contents across the workspace (like grep). Case-insensitive literal match by default; set regex=true for a JavaScript regular expression (bounded by a matching time budget — an expensive backtracking pattern fails with REGEX_TIMEOUT). Returns file, 1-based line, 0-based character and the matching line text. Dependency/build directories and binary files are skipped. A natural-language-shaped literal miss also returns bounded conceptualFallback suggestions ranked locally from code, paths and bilingual engineering concepts; these are suggestions, never proof of absence. If scanTruncated is true the literal scan hit a resource bound.",
      parameters: {
        type: "object",
        required: ["query"],
        additionalProperties: false,
        properties: {
          query: {
            type: "string",
            description: "Literal text (default) or regex source to search for.",
          },
          regex: {
            type: "boolean",
            description: "Treat query as a JavaScript regular expression (default false).",
          },
          case_sensitive: {
            type: "boolean",
            description: "Match case exactly (default false).",
          },
          path: {
            type: "string",
            description:
              "Workspace-relative file or directory to search under (default: workspace root).",
          },
          extensions: {
            type: "array",
            items: { type: "string" },
            description: 'Only search files with these extensions, e.g. ["ts","py"].',
          },
          exclude: {
            type: "array",
            items: { type: "string" },
            maxItems: MAX_EXCLUDE_PATTERNS,
            description:
              'Skip files matching these glob patterns. A pattern without "/" matches any single path segment, so "tests" drops every tests/ directory and "*.test.ts" every test file; a pattern with "/" is matched against the whole workspace-relative path, where ** spans directories (e.g. "apps/**/dist/*"). Matching is case-insensitive.',
          },
          max_results: {
            type: "integer",
            minimum: 1,
            maximum: HARD_MAX_RESULTS,
            description: `Maximum matches returned (default ${DEFAULT_MAX_RESULTS}, hard cap ${HARD_MAX_RESULTS}).`,
          },
        },
      },
      readonly: true,
    },

    async execute(args, context): Promise<RawExecution> {
      let scanner: RegexLineScanner | undefined;
      try {
        const query = requireString(args, "query");
        if (query.length === 0 || query.length > MAX_QUERY_CHARS) {
          throw new ToolArgumentError(
            "INVALID_ARGS",
            `argument "query" must be 1..${MAX_QUERY_CHARS} characters`,
          );
        }
        const useRegex = args.regex === true;
        const caseSensitive = args.case_sensitive === true;
        const limit = Math.min(
          typeof args.max_results === "number" && Number.isInteger(args.max_results) && args.max_results >= 1
            ? args.max_results
            : DEFAULT_MAX_RESULTS,
          HARD_MAX_RESULTS,
        );
        const extensions = normalizeExtensions(args.extensions);
        const excluded = buildExcludeMatcher(args.exclude);
        const relRoot =
          typeof args.path === "string" && args.path.trim() !== "" ? args.path : ".";
        const absoluteRoot = await resolveRealWithinWorkspace(workspaceRoot, relRoot);
        const rootKind = await statKind(absoluteRoot);
        if (rootKind !== "file" && rootKind !== "directory") {
          // ENOENT, as read_file and list_dir say it: a path that is not
          // there is a fact about the workspace, not a malformed call.
          throw new ToolArgumentError(
            "ENOENT",
            `search path must be an existing file or directory: ${relRoot}`,
          );
        }
        const literalMatcher = useRegex
          ? undefined
          : buildLiteralMatcher(query, caseSensitive);
        if (useRegex) {
          scanner = new RegexLineScanner(
            query,
            validateRegexFlags(query, caseSensitive),
            regexBudgetMs,
          );
        }

        /**
         * Counted, not merely applied. A filter that quietly removed the one
         * file holding the answer would turn a scoped search into a false
         * proof of absence, so the result says how much it dropped: files
         * one by one, and directories skipped whole without being entered.
         */
        let directoriesExcluded = 0;
        const walk =
          rootKind === "directory"
            ? await walkWorkspace(absoluteRoot, {
                maxEntries: MAX_FILES_SCANNED,
                signal: context?.signal,
                ...(excluded
                  ? {
                      skipDirectory: (relative: string) => {
                        if (!excluded.directory(relative)) return false;
                        directoriesExcluded += 1;
                        return true;
                      },
                    }
                  : {}),
              })
            : undefined;
        const entries =
          rootKind === "file"
            ? [
                {
                  kind: "file" as const,
                  absolute: absoluteRoot,
                  relative: relRoot.replaceAll("\\", "/"),
                },
              ]
            : walk!.entries;

        /**
         * Scan the same entries with either a literal matcher or a regex
         * scanner. Every counter belongs to this invocation: a fallback
         * replaces the literal result instead of adding a second pass to it.
         */
        const scanFiles = async (
          literal: ((line: string) => number) | undefined,
          regexScanner: RegexLineScanner | undefined,
        ): Promise<ScanResult> => {
          let filesExcluded = 0;
          let filesWithheld = 0;
          let scanTruncated = walk?.truncated ?? false;
          let bytesRead = 0;
          let filesScanned = 0;
          let filesMatched = 0;
          let totalMatches = 0;
          const matches: TextMatch[] = [];
          const conceptualCandidates: ConceptualCandidate[] = [];

          for (const entry of entries) {
            // Per file, not per walk: the scan of a large tree is the second
            // long wait here, and Stop must not have to wait for it to finish.
            throwIfCancelled(context?.signal, "the text scan");
            if (entry.kind !== "file") continue;
            if (excluded?.file(entry.relative)) {
              filesExcluded += 1;
              continue;
            }
            // A file named directly was ruled on by the policy, by its path.
            // Judged by the path from the workspace root: `config` under `.kube`.
            if (
              rootKind === "directory" &&
              options.withholdFile?.(relRoot === "." ? entry.relative : `${relRoot.replaceAll("\\", "/")}/${entry.relative}`)
            ) {
              filesWithheld += 1;
              continue;
            }
            if (extensions && !extensions.has(extensionOf(entry.relative))) continue;
            if (bytesRead >= MAX_TOTAL_BYTES) {
              scanTruncated = true;
              break;
            }
            const content = await readScannableText(entry.absolute, MAX_FILE_BYTES);
            if (content === undefined) continue; // binary or oversized: skipped
            bytesRead += content.length;
            filesScanned += 1;
            const prefix =
              rootKind === "directory" && relRoot !== "."
                ? `${relRoot.replaceAll("\\", "/")}/`
                : "";
            const file = `${prefix}${entry.relative}`;
            conceptualCandidates.push({ absolute: entry.absolute, file });
            let matchedThisFile = false;
            const lines = content
              .split(/\r?\n/)
              .map((line) => (line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) : line));
            // One batch per file: literal matching stays in-process, regex
            // matching runs in the killable worker under the scan-wide budget.
            const offsets = regexScanner
              ? await regexScanner.matchLines(lines)
              : lines.map(literal!);
            for (let index = 0; index < lines.length; index += 1) {
              const character = offsets[index]!;
              if (character === -1) continue;
              matchedThisFile = true;
              totalMatches += 1;
              if (matches.length < limit) {
                matches.push({
                  file,
                  line: index + 1,
                  character,
                  text: boundedText(lines[index]!.trim(), MAX_MATCH_TEXT_CHARS),
                });
              }
            }
            if (matchedThisFile) filesMatched += 1;
          }
          return {
            filesExcluded,
            filesWithheld,
            scanTruncated,
            filesScanned,
            filesMatched,
            totalMatches,
            matches,
            conceptualCandidates,
          };
        };

        let scan = await scanFiles(literalMatcher, scanner);
        let regexFallback = false;
        let regexFallbackTimedOut = false;
        if (!useRegex && scan.totalMatches === 0 && looksLikeRegex(query)) {
          const fallbackScanner = new RegexLineScanner(
            query,
            validateRegexFlags(query, caseSensitive),
            regexBudgetMs,
          );
          scanner = fallbackScanner;
          try {
            scan = await scanFiles(undefined, fallbackScanner);
            regexFallback = true;
          } catch (error) {
            if (!(error instanceof RegexScanTimeoutError)) throw error;
            regexFallbackTimedOut = true;
          }
        }
        const effectiveUseRegex = useRegex || regexFallback;

        const bounded = boundJsonBytes(scan.matches, MAX_RESULT_JSON_BYTES);
        const conceptualReport =
          scan.totalMatches === 0 &&
          !useRegex &&
          options.conceptual !== false &&
          looksConceptual(query)
            ? await conceptualCodeSearch(
                scan.conceptualCandidates,
                query,
                Math.min(limit, 10),
                options.conceptual,
              )
            : undefined;
        const rankedConceptualResults = (conceptualReport?.results ?? []).slice(
          0,
          Math.min(limit, 10),
        );
        const conceptualResults = rankedConceptualResults.map(
          ({ sha256: _sha256, ...result }) => result,
        );
        const hints = explainEmptyResult({
          totalMatches: scan.totalMatches,
          filesScanned: scan.filesScanned,
          scanTruncated: scan.scanTruncated,
          relRoot,
          hasExtensionFilter: extensions !== undefined,
          filesExcluded: scan.filesExcluded,
          directoriesExcluded,
          conceptualRan: conceptualReport !== undefined,
          conceptualResultCount: conceptualResults.length,
        });
        if (regexFallback) {
          hints.unshift(
            scan.totalMatches > 0
              ? "No line contains this text literally, so the query was read as a regular expression: these are its matches."
              : "No line contains this text literally, and the query did not match as a regular expression either.",
          );
        }
        if (regexFallbackTimedOut) {
          hints.unshift(
            `The regular-expression fallback timed out after its ${regexBudgetMs}ms budget; showing the literal search result instead.`,
          );
        }
        const result = {
          query,
          regex: effectiveUseRegex,
          caseSensitive,
          results: bounded,
          totalMatches: scan.totalMatches,
          filesScanned: scan.filesScanned,
          filesMatched: scan.filesMatched,
          ...(excluded
            ? { filesExcluded: scan.filesExcluded, directoriesExcluded }
            : {}),
          ...(scan.filesWithheld > 0
            ? {
                filesWithheld: scan.filesWithheld,
                withheldReason:
                  "environment, key or credential files are not searched in this profile (tools.sensitiveFiles)",
              }
            : {}),
          truncated: scan.totalMatches > bounded.length,
          scanTruncated: scan.scanTruncated,
          ...(conceptualReport
            ? {
                conceptualFallback: {
                  engine: conceptualReport.engine,
                  results: conceptualResults,
                  filesScanned: conceptualReport.filesScanned,
                  chunksScored: conceptualReport.chunksScored,
                  bytesRead: conceptualReport.bytesRead,
                  truncated: conceptualReport.truncated,
                },
              }
            : {}),
          ...(hints.length > 0 ? { hints } : {}),
        };
        return {
          observations: [observe("stdout", JSON.stringify(result))],
          changedPaths: [],
          verificationHint: {
            path: relRoot,
            resultCount: bounded.length,
            firstFiles: [
              ...new Set([
                ...bounded.slice(0, 3).map((match) => match.file),
                ...rankedConceptualResults.slice(0, 3).map((match) => match.file),
              ]),
            ],
            conceptualHashes:
              rankedConceptualResults.slice(0, 3).map((match) => ({
                file: match.file,
                sha256: match.sha256,
              })),
          },
        };
      } catch (error) {
        return {
          observations: [observe("system", String(error))],
          changedPaths: [],
          error:
            error instanceof RegexScanTimeoutError
              ? { code: "REGEX_TIMEOUT", message: error.message }
              : toToolError(error),
        };
      } finally {
        await scanner?.dispose();
      }
    },

    /** Re-stat the search root and the first matched files: stale evidence must not verify. */
    async verify(args, raw): Promise<Verification> {
      try {
        const relRoot =
          typeof args.path === "string" && args.path.trim() !== "" ? args.path : ".";
        const absoluteRoot = await resolveRealWithinWorkspace(workspaceRoot, relRoot);
        const rootKind = await statKind(absoluteRoot);
        if (rootKind !== "directory" && rootKind !== "file") {
          return {
            status: "failure",
            details: `search path no longer exists: ${relRoot}`,
          };
        }
        const firstFiles = raw.verificationHint?.firstFiles;
        for (const file of Array.isArray(firstFiles) ? firstFiles : []) {
          if (typeof file !== "string") continue;
          const absolute = await resolveRealWithinWorkspace(workspaceRoot, file);
          if ((await statKind(absolute)) !== "file") {
            return {
              status: "failure",
              details: `matched file disappeared after the search: ${file}`,
            };
          }
        }
        const conceptualHashes = raw.verificationHint?.conceptualHashes;
        for (const hint of Array.isArray(conceptualHashes) ? conceptualHashes : []) {
          if (
            typeof hint !== "object" ||
            hint === null ||
            Array.isArray(hint) ||
            typeof (hint as Record<string, unknown>).file !== "string" ||
            typeof (hint as Record<string, unknown>).sha256 !== "string"
          ) {
            return { status: "failure", details: "malformed conceptual search evidence" };
          }
          const file = (hint as { file: string }).file;
          const expected = (hint as { sha256: string }).sha256;
          const absolute = await resolveRealWithinWorkspace(workspaceRoot, file);
          if (sha256(await readFile(absolute)) !== expected) {
            return {
              status: "failure",
              details: `conceptual search evidence became stale: ${file}`,
            };
          }
        }
        return {
          status: "success",
          details: "search path exists; sampled literal files and conceptual hashes are current",
        };
      } catch (error) {
        return { status: "failure", details: String(error) };
      }
    },
  };
}

function normalizeExtensions(value: unknown): Set<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      'argument "extensions" must be an array of strings',
    );
  }
  return new Set(
    (value as string[]).map((ext) => ext.replace(/^\./, "").toLowerCase()),
  );
}

/**
 * Compile the `exclude` globs into one predicate over workspace-relative
 * paths, or undefined when the caller asked for no filtering.
 *
 * Two shapes, because they answer two different questions the model actually
 * asks. Without a "/" the pattern is about a NAME — "tests", "*.min.js" — and
 * matches any single segment, so it drops a directory wherever it sits in the
 * tree. With a "/" it is about a PLACE and is matched against the whole path,
 * where `**` spans directories and `*` stops at one. Case-insensitive, like
 * the default literal search next to it.
 */
interface ExcludeMatcher {
  /** Whether one file is skipped. */
  file(relative: string): boolean;
  /**
   * Whether a whole directory can be skipped without entering it. Only NAME
   * patterns qualify: a segment that matches the directory is a segment of
   * every path below it, so pruning drops exactly the files `file` would.
   * PLACE patterns do not carry over — "src/*" matches the directory
   * src/nested but not src/nested/beta.py — so they stay with `file`.
   */
  directory(relative: string): boolean;
}

function buildExcludeMatcher(value: unknown): ExcludeMatcher | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      'argument "exclude" must be an array of glob strings',
    );
  }
  const patterns = (value as string[])
    .map((pattern) => pattern.trim().replaceAll("\\", "/"))
    .filter((pattern) => pattern !== "");
  if (patterns.length === 0) return undefined;
  if (patterns.length > MAX_EXCLUDE_PATTERNS) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `argument "exclude" accepts at most ${MAX_EXCLUDE_PATTERNS} patterns`,
    );
  }
  const compiled = patterns.map((pattern) => ({
    wholePath: pattern.includes("/"),
    matcher: globToRegExp(pattern),
  }));
  const names = compiled.filter(({ wholePath }) => !wholePath);
  return {
    file(relative) {
      const path = relative.replaceAll("\\", "/");
      const segments = path.split("/");
      return compiled.some(({ wholePath, matcher }) =>
        wholePath
          ? matcher.test(path)
          : segments.some((segment) => matcher.test(segment)),
      );
    },
    directory(relative) {
      const segments = relative.replaceAll("\\", "/").split("/");
      return names.some(({ matcher }) =>
        segments.some((segment) => matcher.test(segment)),
      );
    },
  };
}

/** Anchored glob → RegExp: `**` crosses directories, `*` stops at one. */
function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          // Whole directory segments, zero of them included: "**/dist" must
          // catch a top-level dist too, and must NOT catch "mydist".
          source += "(?:[^/]*/)*";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if ("\\^$.|?+()[]{}".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`, "i");
}

function extensionOf(relative: string): string {
  const name = relative.slice(relative.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * Quantifiers, character-class escapes and anchors: constructs a literal code
 * search almost never contains by accident. Alternation, classes, groups and
 * escaped metacharacters are recognized below. Bare ".", "(" and "||" are
 * deliberately excluded — they are ordinary in code.
 */
const REGEX_INTENT_PATTERN = /\.[*+?]|\\[sdwSDWbB]|^\^|\$$/;
const REGEX_METACHARACTERS = new Set([
  "\\",
  "^",
  "$",
  ".",
  "|",
  "?",
  "*",
  "+",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
]);

function isEscaped(query: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && query[cursor] === "\\"; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function hasEscapedMetacharacter(query: string): boolean {
  for (let index = 0; index < query.length - 1; index += 1) {
    if (query[index] === "\\" && REGEX_METACHARACTERS.has(query[index + 1]!)) {
      return true;
    }
  }
  return false;
}

function hasAlternation(query: string): boolean {
  for (let index = 0; index < query.length; index += 1) {
    if (query[index] !== "|" || isEscaped(query, index)) continue;
    // A logical OR is not a regex alternation. Empty alternatives do not
    // provide the two non-empty pieces that make the intent unambiguous.
    if (query[index - 1] === "|" || query[index + 1] === "|") continue;
    const left = query.slice(0, index).trimEnd();
    const right = query.slice(index + 1).trimStart();
    if (
      left === "" ||
      right === "" ||
      left.endsWith("(") ||
      left.endsWith("|") ||
      right.startsWith(")") ||
      right.startsWith("|")
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function hasNonEmptyCharacterClass(query: string): boolean {
  for (let start = 0; start < query.length; start += 1) {
    if (query[start] !== "[" || isEscaped(query, start)) continue;
    let hasContent = false;
    for (let index = start + 1; index < query.length; index += 1) {
      const char = query[index]!;
      if (char === "\\") {
        if (index + 1 < query.length) {
          hasContent = true;
          index += 1;
        }
        continue;
      }
      if (char === "]") {
        if (hasContent) return true;
        break;
      }
      hasContent = true;
    }
  }
  return false;
}

function looksLikeRegex(query: string): boolean {
  const hasIntent =
    REGEX_INTENT_PATTERN.test(query) ||
    query.includes("(?:") ||
    query.includes("(?=") ||
    query.includes("(?!") ||
    hasNonEmptyCharacterClass(query) ||
    hasAlternation(query) ||
    hasEscapedMetacharacter(query);
  if (!hasIntent) return false;
  try {
    new RegExp(query);
    return true;
  } catch {
    return false; // an invalid pattern stays a literal search
  }
}

/**
 * A bare `totalMatches: 0` is ambiguous: the model cannot tell "this text is
 * absent from the workspace" from "my query was misread". Benchmark traces show
 * agents spending a whole turn budget re-issuing near-identical searches after a
 * metacharacter pattern was matched literally, and hunting for files that a
 * small workspace never contained. State which of the two happened.
 */
function explainEmptyResult(input: {
  totalMatches: number;
  filesScanned: number;
  scanTruncated: boolean;
  relRoot: string;
  hasExtensionFilter: boolean;
  filesExcluded: number;
  directoriesExcluded: number;
  conceptualRan: boolean;
  conceptualResultCount: number;
}): string[] {
  if (input.totalMatches > 0) return [];
  const hints: string[] = [];
  const excludedAnything = input.filesExcluded + input.directoriesExcluded > 0;
  const skippedByExclude = [
    ...(input.filesExcluded > 0 ? [`${input.filesExcluded} file(s)`] : []),
    ...(input.directoriesExcluded > 0
      ? [`${input.directoriesExcluded} whole director(ies)`]
      : []),
  ].join(" and ");
  const scope =
    input.relRoot === "."
      ? "the workspace root"
      : `"${input.relRoot.replaceAll("\\", "/")}"`;

  if (input.filesScanned === 0) {
    const filtered =
      input.hasExtensionFilter || excludedAnything
        ? input.hasExtensionFilter && excludedAnything
          ? '"extensions" and "exclude" filters'
          : input.hasExtensionFilter
            ? 'the "extensions" filter'
            : 'the "exclude" filter'
        : undefined;
    hints.push(
      filtered
        ? `No file was scanned under ${scope}: ${filtered} left nothing. Widen or drop them.`
        : `No file was scanned under ${scope}: it contains no readable text file.`,
    );
  } else if (input.scanTruncated) {
    hints.push(
      `The scan stopped on a resource bound after ${input.filesScanned} file(s) under ${scope}: absence is NOT proven. Narrow the path and search again.`,
    );
  } else {
    // An exclusion is the caller's choice, but it still narrows what absence
    // can mean, so the proof is stated for the scope that was actually read.
    hints.push(
      `Literal absence is proven for this scope: all ${input.filesScanned} readable file(s) under ${scope} were scanned and none contained the requested text. ` +
        (excludedAnything
          ? `${skippedByExclude} were skipped by "exclude" and say nothing either way. `
          : "") +
        (input.conceptualRan
          ? input.conceptualResultCount > 0
            ? `The local conceptual fallback found ${input.conceptualResultCount} ranked code chunk(s); inspect them before concluding the behavior is absent.`
            : "The local conceptual fallback found no sufficiently strong code chunk; this still does not prove the behavior is absent under unrelated terminology."
          : "Repeating the same literal search cannot change the answer — use different terminology or a structural/LSP tool if you are looking for a behavior rather than text."),
    );
  }
  return hints;
}

/** Validate the pattern on the host thread and return the flags to use. */
function validateRegexFlags(query: string, caseSensitive: boolean): string {
  const flags = caseSensitive ? "" : "i";
  try {
    new RegExp(query, flags);
  } catch (error) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `argument "query" is not a valid regular expression: ${String(error)}`,
    );
  }
  return flags;
}

/** Returns the 0-based first match offset in the line, or -1. */
function buildLiteralMatcher(
  query: string,
  caseSensitive: boolean,
): (line: string) => number {
  const needle = caseSensitive ? query : query.toLowerCase();
  return (line) =>
    (caseSensitive ? line : line.toLowerCase()).indexOf(needle);
}

function boundJsonBytes<T>(items: readonly T[], budgetBytes: number): T[] {
  const kept: T[] = [];
  let budget = budgetBytes;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), "utf8");
    if (size > budget) break;
    budget -= size;
    kept.push(item);
  }
  return kept;
}

function boundedText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
