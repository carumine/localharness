/**
 * get_dependencies — readonly, file-level impact analysis: what a file
 * imports and who imports it. Extraction is LEXICAL (per-language import
 * patterns), which makes it portable across all grammars without an LSP
 * provider; the result says explicitly which specifiers resolved to
 * workspace files and which are external or unresolved.
 */

import { dirname, join } from "node:path";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  guardedExecute,
  observe,
  readScannableText,
  requireString,
  resolveRealWithinWorkspace,
  statKind,
  throwIfCancelled,
  ToolArgumentError,
} from "../common.js";
import { walkWorkspace } from "../filesystem/workspaceWalk.js";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_IMPORTS = 200;
const MAX_IMPORTERS = 100;
const MAX_FILES_SCANNED = 20_000;

type ImportKind = "internal" | "external" | "unresolved";

interface ExtractedImport {
  specifier: string;
  /** Workspace-relative path when the specifier resolves to a workspace file. */
  resolved?: string;
  kind: ImportKind;
}

type Family = "javascript" | "python" | "go" | "rust" | "java" | "c_sharp" | "php" | "ruby" | "c";

const FAMILY_BY_EXTENSION: Record<string, Family> = {
  ts: "javascript", tsx: "javascript", mts: "javascript", cts: "javascript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python",
  go: "go",
  rs: "rust",
  java: "java",
  cs: "c_sharp",
  php: "php",
  rb: "ruby",
  c: "c", h: "c", cc: "c", cpp: "c", hpp: "c", hh: "c", cxx: "c",
};

/** The extensions above as the refusal names them: `.ts, .tsx, … .cxx`. */
const SUPPORTED_EXTENSIONS = Object.keys(FAMILY_BY_EXTENSION)
  .map((extension) => `.${extension}`)
  .join(", ");

const JS_RESOLUTION_SUFFIXES = [
  "", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".d.ts",
  "/index.ts", "/index.tsx", "/index.js", "/index.jsx",
];

export function dependencyTool(workspaceRoot: string): ToolAdapter {
  return {
    spec: {
      name: "get_dependencies",
      description:
        "Show what a source file imports (specifiers resolved to workspace files where possible, external packages marked as such) and which workspace files import IT. Use it for impact analysis before changing a module: importedBy is the blast radius. Extraction is lexical (import/require/use/include patterns), not a full type-level graph.",
      parameters: {
        type: "object",
        required: ["file"],
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            description: "Workspace-relative source file path.",
          },
          include_importers: {
            type: "boolean",
            description:
              "Also scan the workspace for files importing this one (default false because a full reverse scan can be expensive).",
          },
        },
      },
      readonly: true,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      const file = requireString(args, "file");
      const absolute = await resolveRealWithinWorkspace(workspaceRoot, file);
      const relative = file.replaceAll("\\", "/");
      const family = familyOf(relative);
      if (!family) {
        // INVALID_ARGS rather than an unknown failure, and the list in the
        // message: asked about PowerShell scripts, a local model tried four
        // .ps1 files in a row against a bare "not configured", learning
        // nothing from each refusal about the next.
        throw new ToolArgumentError(
          "INVALID_ARGS",
          `get_dependencies reads imports from ${SUPPORTED_EXTENSIONS} files only, and ${file} is not one of them. ` +
            "Do not retry it with other files of the same kind; search_text for that language's import syntax instead.",
        );
      }
      const content = await readText(absolute);
      if (content === undefined) {
        throw new Error(`file is binary or exceeds ${MAX_FILE_BYTES} bytes: ${file}`);
      }
      const imports = await extractImports(
        workspaceRoot,
        relative,
        family,
        content,
      );

      let importedBy: string[] = [];
      let importersScanTruncated = false;
      if (args.include_importers === true) {
        const scan = await findImporters(
          workspaceRoot,
          relative,
          family,
          context?.signal,
        );
        importedBy = scan.importers;
        importersScanTruncated = scan.scanTruncated;
      }

      const result = {
        file: relative,
        family,
        imports: imports.slice(0, MAX_IMPORTS),
        truncatedImports: imports.length > MAX_IMPORTS,
        importedBy,
        truncatedImporters: importedBy.length >= MAX_IMPORTERS,
        importersScanTruncated,
      };
      return {
        observations: [observe("stdout", JSON.stringify(result))],
        changedPaths: [],
        verificationHint: {
          file: relative,
          sampleImporters: importedBy.slice(0, 3),
        },
      };
    }),

    /** The analyzed file and sampled importers must still exist. */
    async verify(args, raw): Promise<Verification> {
      try {
        const absolute = await resolveRealWithinWorkspace(
          workspaceRoot,
          requireString(args, "file"),
        );
        if ((await statKind(absolute)) !== "file") {
          return { status: "failure", details: `no file at ${args.file}` };
        }
        const sample = raw.verificationHint?.sampleImporters;
        for (const importer of Array.isArray(sample) ? sample : []) {
          if (typeof importer !== "string") continue;
          const importerAbsolute = await resolveRealWithinWorkspace(workspaceRoot, importer);
          if ((await statKind(importerAbsolute)) !== "file") {
            return {
              status: "failure",
              details: `importer disappeared after the scan: ${importer}`,
            };
          }
        }
        return { status: "success", details: "analyzed file and sampled importers still exist" };
      } catch (error) {
        return { status: "failure", details: String(error) };
      }
    },
  };
}

function familyOf(relative: string): Family | undefined {
  const name = relative.slice(relative.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return FAMILY_BY_EXTENSION[name.slice(dot + 1).toLowerCase()];
}

function readText(absolute: string): Promise<string | undefined> {
  return readScannableText(absolute, MAX_FILE_BYTES);
}

/** Per-family lexical specifier extraction. Order-stable, deduplicated. */
function specifiersOf(family: Family, content: string): string[] {
  const found: string[] = [];
  const push = (specifier: string | undefined): void => {
    if (specifier && !found.includes(specifier)) found.push(specifier);
  };
  const collect = (pattern: RegExp, group = 1): void => {
    for (const match of content.matchAll(pattern)) push(match[group]);
  };
  switch (family) {
    case "javascript":
      collect(/(?:import|export)\s+[^"'`;]*?from\s+["']([^"']+)["']/g);
      collect(/^\s*import\s+["']([^"']+)["']/gm);
      collect(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g);
      collect(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g);
      break;
    case "python":
      for (const match of content.matchAll(/^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/gm)) {
        for (const name of match[1]!.split(",")) push(name.trim());
      }
      collect(/^\s*from\s+([.\w]+)\s+import\b/gm);
      break;
    case "go":
      collect(/^\s*import\s+(?:\w+\s+)?"([^"]+)"/gm);
      for (const block of content.matchAll(/import\s*\(([^)]*)\)/g)) {
        for (const line of block[1]!.matchAll(/"([^"]+)"/g)) push(line[1]);
      }
      break;
    case "rust":
      collect(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([\w:]+)/gm);
      collect(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm);
      break;
    case "java":
      collect(/^\s*import\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/gm);
      break;
    case "c_sharp":
      collect(/^\s*(?:global\s+)?using\s+(?:static\s+)?([\w.]+)\s*;/gm);
      break;
    case "php":
      collect(/^\s*use\s+([\w\\]+)/gm);
      collect(/\b(?:require|include)(?:_once)?\s*\(?\s*["']([^"']+)["']/g);
      break;
    case "ruby":
      collect(/^\s*require(?:_relative)?\s+["']([^"']+)["']/gm);
      break;
    case "c":
      collect(/^\s*#\s*include\s+"([^"]+)"/gm);
      collect(/^\s*#\s*include\s+<([^>]+)>/gm);
      break;
  }
  return found;
}

async function extractImports(
  workspaceRoot: string,
  relative: string,
  family: Family,
  content: string,
): Promise<ExtractedImport[]> {
  const results: ExtractedImport[] = [];
  for (const specifier of specifiersOf(family, content)) {
    results.push(await classify(workspaceRoot, relative, family, specifier));
  }
  return results;
}

/**
 * Resolution is deliberately conservative: only specifier shapes that can
 * denote a workspace file are probed on disk; package/module names are
 * reported as external instead of being guessed at.
 */
async function classify(
  workspaceRoot: string,
  fromFile: string,
  family: Family,
  specifier: string,
): Promise<ExtractedImport> {
  const fromDirectory = dirname(fromFile);
  const probe = async (candidate: string): Promise<string | undefined> => {
    const normalized = normalizeRelative(candidate);
    if (normalized === undefined) return undefined;
    const kind = await statKind(join(workspaceRoot, normalized));
    return kind === "file" ? normalized : undefined;
  };

  if (family === "javascript" && (specifier.startsWith("./") || specifier.startsWith("../"))) {
    for (const candidate of jsCandidates(specifier)) {
      const resolved = await probe(join(fromDirectory, candidate));
      if (resolved) return { specifier, resolved, kind: "internal" };
    }
    return { specifier, kind: "unresolved" };
  }
  if (family === "ruby" && (specifier.startsWith("./") || specifier.startsWith("../") || !specifier.includes("/"))) {
    const resolved =
      (await probe(join(fromDirectory, `${specifier}.rb`))) ??
      (await probe(join(fromDirectory, specifier)));
    if (resolved) return { specifier, resolved, kind: "internal" };
  }
  if (family === "c" && !specifier.startsWith("<")) {
    const resolved = await probe(join(fromDirectory, specifier));
    if (resolved) return { specifier, resolved, kind: "internal" };
  }
  if (family === "python") {
    const dots = /^(\.*)([\w.]*)$/.exec(specifier);
    if (dots && dots[1]!.length > 0) {
      // Relative module: each leading dot walks one directory up from the file.
      let base = fromDirectory;
      for (let i = 1; i < dots[1]!.length; i += 1) base = dirname(base);
      const modulePath = dots[2]!.split(".").filter(Boolean).join("/");
      const resolved =
        (await probe(join(base, `${modulePath}.py`))) ??
        (await probe(join(base, modulePath, "__init__.py")));
      return resolved
        ? { specifier, resolved, kind: "internal" }
        : { specifier, kind: "unresolved" };
    }
    const modulePath = specifier.split(".").join("/");
    const resolved =
      (await probe(`${modulePath}.py`)) ??
      (await probe(join(modulePath, "__init__.py")));
    if (resolved) return { specifier, resolved, kind: "internal" };
  }
  return { specifier, kind: "external" };
}

/**
 * Disk candidates for a relative JS-family specifier. NodeNext/ESM projects
 * import compiled names ("./common.js") from TypeScript sources, so emitted
 * extensions are also probed as their source counterparts.
 */
function jsCandidates(specifier: string): string[] {
  const candidates = JS_RESOLUTION_SUFFIXES.map((suffix) => specifier + suffix);
  const emitted = /^(.*)\.(js|jsx|mjs|cjs)$/.exec(specifier);
  if (emitted) {
    const stem = emitted[1]!;
    const sources: Record<string, string[]> = {
      js: [".ts", ".tsx"],
      jsx: [".tsx"],
      mjs: [".mts"],
      cjs: [".cts"],
    };
    for (const extension of sources[emitted[2]!] ?? []) {
      candidates.push(stem + extension);
    }
  }
  return candidates;
}

/** Keep candidates inside the workspace without throwing on wild specifiers. */
function normalizeRelative(candidate: string): string | undefined {
  const normalized = candidate.replaceAll("\\", "/");
  if (normalized.startsWith("../") || normalized.includes("/../") || normalized === "..") {
    return undefined;
  }
  return normalized;
}

async function findImporters(
  workspaceRoot: string,
  target: string,
  family: Family,
  signal?: AbortSignal,
): Promise<{ importers: string[]; scanTruncated: boolean }> {
  const walk = await walkWorkspace(workspaceRoot, {
    maxEntries: MAX_FILES_SCANNED,
    signal,
  });
  const importers: string[] = [];
  for (const entry of walk.entries) {
    // Every candidate is read and parsed: without a checkpoint here, Stop
    // would wait for the whole workspace to be classified.
    throwIfCancelled(signal, "the importer scan");
    if (entry.kind !== "file" || entry.relative === target) continue;
    if (familyOf(entry.relative) !== family) continue;
    const content = await readText(entry.absolute);
    if (content === undefined) continue;
    for (const specifier of specifiersOf(family, content)) {
      const classified = await classify(workspaceRoot, entry.relative, family, specifier);
      if (classified.resolved === target) {
        importers.push(entry.relative);
        break;
      }
    }
    if (importers.length >= MAX_IMPORTERS) {
      return { importers, scanTruncated: true };
    }
  }
  return { importers, scanTruncated: walk.truncated };
}
