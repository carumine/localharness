import { createHash } from "node:crypto";
import { extname, join, resolve } from "node:path";
import { Language, Parser } from "web-tree-sitter";
import type { Node, Point, Tree } from "web-tree-sitter";

export interface SyntaxPosition {
  line: number;
  /** UTF-16 character offset, suitable for LocalHarness and VS Code tools. */
  character: number;
}

export interface SyntaxRange {
  start: SyntaxPosition;
  end: SyntaxPosition;
}

export interface SyntaxParameter {
  name: string;
  text: string;
  range: SyntaxRange;
}

export interface SyntaxSymbol {
  name: string;
  kind: string;
  /** Full declaration extent, body included. */
  range: SyntaxRange;
  /** Grammar-defined declaration body, including its delimiters when present. */
  bodyRange?: SyntaxRange;
  /**
   * Extent of the identifier alone. This is the position to feed into
   * position-based analysis by callers that need declaration locations.
   */
  nameRange: SyntaxRange;
  signature: string;
  /** At most MAX_PARAMETERS_PER_SYMBOL entries; totalParameters has the real count. */
  parameters: SyntaxParameter[];
  /** Parameters the declaration actually has, including any omitted ones. */
  totalParameters: number;
  hasError: boolean;
}

/**
 * State declarations the outline does NOT report on its own.
 *
 * A field is not a summary entry: on a class with forty attributes they would
 * fill the `get_syntax_symbols` bound and push the methods out, which are what
 * that tool exists for. They stay opt-in, asked for only by callers that need
 * to know whether a name is declared — a different question from "what does
 * this file look like".
 */
const FIELD_DECLARATIONS: Partial<Record<GrammarName, readonly string[]>> = {
  java: ["field_declaration"],
  c_sharp: ["field_declaration", "property_declaration"],
  javascript: ["public_field_definition", "field_definition"],
};

export interface SyntaxAnalysisOptions {
  /** Bound on returned symbols (default 100, hard cap 500). */
  maxSymbols?: number;
  /**
   * Exact declaration name to select. Filtering happens BEFORE truncation,
   * so a present symbol is never hidden by the maxSymbols bound.
   */
  symbol?: string;
  /**
   * Include class fields among the symbols. Off by default: they are state,
   * not outline, and on a field-heavy class they would crowd the methods out
   * of the bound. Turn it on when the question is "is this name declared".
   */
  includeFields?: boolean;
}

/**
 * Where a parse went wrong: an ERROR node (text the grammar could not place)
 * or a MISSING node (a token the parser had to invent to recover, whose type
 * says what was expected there).
 */
export interface SyntaxErrorSite {
  kind: "error" | "missing";
  range: SyntaxRange;
  /** For a MISSING node, the token the grammar expected, e.g. ";" or "}". */
  expected?: string;
}

export interface SyntaxAnalysis {
  language: SupportedLanguage;
  hasErrors: boolean;
  symbols: SyntaxSymbol[];
  /** Declarations found in the file before any name filter. */
  scanned: number;
  /** Declarations matching the filter (all of them, even beyond maxSymbols). */
  total: number;
  truncated: boolean;
  /**
   * True when the tree walk stopped at a resource bound (node or symbol cap)
   * before covering the whole file: absence of a symbol is then NOT proven.
   */
  scanTruncated: boolean;
}

/**
 * Which node types are outline-worthy declarations per grammar. The JS/TS
 * family shares one set (extra TS-only node types never appear in plain JS
 * trees, so they are harmless there). Name resolution is field "name" first,
 * with a declarator-chain fallback for the C family.
 */
const DECLARATIONS = {
  javascript: [
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "class_declaration",
    "abstract_class_declaration",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "module",
  ],
  python: ["function_definition", "class_definition"],
  go: ["function_declaration", "method_declaration", "type_spec"],
  rust: [
    "function_item",
    "struct_item",
    "enum_item",
    "union_item",
    "trait_item",
    "type_item",
    "mod_item",
    "const_item",
    "static_item",
    "macro_definition",
  ],
  java: [
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
    "method_declaration",
    "constructor_declaration",
    "annotation_type_declaration",
  ],
  c: [
    "function_definition",
    "struct_specifier",
    "enum_specifier",
    "union_specifier",
    "type_definition",
  ],
  cpp: [
    "function_definition",
    "struct_specifier",
    "enum_specifier",
    "union_specifier",
    "type_definition",
    "class_specifier",
    "namespace_definition",
  ],
  c_sharp: [
    "class_declaration",
    "interface_declaration",
    "struct_declaration",
    "enum_declaration",
    "record_declaration",
    "method_declaration",
    "constructor_declaration",
    "namespace_declaration",
    "delegate_declaration",
    "property_declaration",
  ],
  ruby: ["method", "singleton_method", "class", "module"],
  php: [
    "function_definition",
    "method_declaration",
    "class_declaration",
    "interface_declaration",
    "trait_declaration",
    "enum_declaration",
  ],
  // Kotlin exposes no "name" fields: names resolve via the identifier-child
  // fallback. Interfaces and enums parse as class_declaration.
  kotlin: ["class_declaration", "function_declaration", "object_declaration"],
  // Swift reuses class_declaration for struct/enum/actor declarations.
  swift: [
    "class_declaration",
    "function_declaration",
    "protocol_declaration",
    "protocol_function_declaration",
  ],
  scala: [
    "class_definition",
    "object_definition",
    "trait_definition",
    "function_definition",
    "function_declaration",
  ],
  // The vendored tree-sitter-grammars/tree-sitter-lua build: one node type
  // covers plain, local and table-field function declarations.
  lua: ["function_declaration"],
  bash: ["function_definition"],
  zig: ["function_declaration"],
} as const;

type GrammarName = keyof typeof DECLARATIONS;
export type SupportedLanguage = GrammarName | "typescript" | "tsx";

/** The JS/TS family shares its declaration set; every grammar file is its own wasm. */
function grammarFor(language: SupportedLanguage): GrammarName {
  return language === "typescript" || language === "tsx"
    ? "javascript"
    : language;
}

const EXTENSION_LANGUAGES: Record<string, SupportedLanguage> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".pyw": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".c": "c",
  ".h": "cpp",
  ".hh": "cpp",
  ".hpp": "cpp",
  ".hxx": "cpp",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".c++": "cpp",
  ".cs": "c_sharp",
  ".rb": "ruby",
  ".php": "php",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".scala": "scala",
  ".sc": "scala",
  ".lua": "lua",
  ".sh": "bash",
  ".bash": "bash",
  ".zig": "zig",
};

/**
 * Grammar wasm files shipped with the package (basename without extension).
 * This list is the single manifest: the package and extension copy scripts
 * derive their asset lists from it, so it cannot drift from the code.
 */
export const SUPPORTED_GRAMMARS: readonly string[] = [
  "javascript",
  "typescript",
  "tsx",
  "python",
  "go",
  "rust",
  "java",
  "c",
  "cpp",
  "c_sharp",
  "ruby",
  "php",
  "kotlin",
  "swift",
  "scala",
  "lua",
  "bash",
  "zig",
];

/**
 * Grammars whose wasm ships from this package's vendor/ directory instead of
 * the tree-sitter-wasms package. See vendor/README.md for provenance and why.
 */
export const VENDORED_GRAMMARS: readonly string[] = ["swift", "lua"];

/**
 * Resource bounds on a single tree walk. The 2 MB source cap upstream does
 * not bound tree SHAPE: adversarial nesting must exhaust neither the stack
 * (the walk is iterative) nor the walk itself, and the symbol cap keeps one
 * cached outline from growing beyond what any caller can consume.
 */
const MAX_SCANNED_NODES = 500_000;
const MAX_OUTLINE_SYMBOLS = 5_000;
const MAX_PARAMETERS_PER_SYMBOL = 32;

interface ParsedOutline {
  symbols: SyntaxSymbol[];
  hasErrors: boolean;
  scanTruncated: boolean;
}

/** Parse source into a bounded declaration outline without granting write access. */
export class TreeSitterAnalyzer {
  private static initialization: Promise<void> | undefined;
  /**
   * Grammar WASM is immutable per path, so compiled languages are shared
   * across analyzer instances (sessions create one analyzer each).
   */
  private static readonly languages = new Map<string, Promise<Language>>();
  /**
   * Small LRU of collected outlines keyed by language + source digest.
   * Entries are treated as immutable: filtering and truncation happen per
   * call on the cached array, never by mutating it. Repeated queries against
   * the same buffer (the model's common pattern) skip the parse entirely.
   */
  private static readonly outlines = new Map<string, ParsedOutline>();
  private static readonly OUTLINE_CACHE_ENTRIES = 24;

  constructor(
    private readonly wasmDirectory = join(__dirname, "syntax-wasm"),
  ) {}

  /**
   * Load the runtime plus a lean grammar set ahead of the first request.
   * Hosts fire this in the background at startup; remaining grammars load
   * lazily on first use, and failures surface on the first real analyze()
   * instead of breaking activation.
   */
  async warmup(
    languages: readonly SupportedLanguage[] = ["javascript", "typescript", "tsx"],
  ): Promise<void> {
    await this.initializeRuntime();
    await Promise.all(
      languages.map((language) => this.loadLanguage(language)),
    );
  }

  async analyze(
    file: string,
    source: string,
    options: SyntaxAnalysisOptions = {},
  ): Promise<SyntaxAnalysis> {
    const languageName = languageForFile(file);
    const outline = await this.parseOutline(file, languageName, source, options.includeFields === true);
    // Filter first, truncate after: the bound must never hide a match.
    const matches = options.symbol
      ? outline.symbols.filter((candidate) => candidate.name === options.symbol)
      : outline.symbols;
    const limit = Math.min(Math.max(options.maxSymbols ?? 100, 1), 500);
    return {
      language: languageName,
      hasErrors: outline.hasErrors,
      symbols: matches.slice(0, limit),
      scanned: outline.symbols.length,
      total: matches.length,
      truncated: matches.length > limit,
      scanTruncated: outline.scanTruncated,
    };
  }

  /**
   * The first `limit` places where the parse failed, in document order.
   *
   * `hasErrors` answers whether a file parses; this answers where it does not,
   * which is the question a caller refusing an edit has to answer next. Only
   * subtrees that contain an error are entered, so a large file with one bad
   * line costs a walk down one branch rather than over the whole tree. Not
   * cached: it runs on the failure path, where a second parse is cheap next to
   * the round-trip a vague refusal costs.
   */
  async syntaxErrors(
    file: string,
    source: string,
    limit = 3,
  ): Promise<SyntaxErrorSite[]> {
    const languageName = languageForFile(file);
    await this.initializeRuntime();
    const parser = new Parser();
    try {
      parser.setLanguage(await this.loadLanguage(languageName));
      const tree = parser.parse(source);
      if (!tree) throw new Error(`Tree-sitter could not parse ${file}`);
      try {
        return collectErrorSites(tree.rootNode, Math.max(1, limit));
      } finally {
        tree.delete();
      }
    } finally {
      parser.delete();
    }
  }

  private async parseOutline(
    file: string,
    languageName: SupportedLanguage,
    source: string,
    includeFields = false,
  ): Promise<ParsedOutline> {
    // The fields enter the key: two reads of the same file with different
    // options must not serve each other from the cache.
    const key = `${languageName}:${includeFields ? "f" : "-"}:${createHash("sha256").update(source, "utf8").digest("hex")}`;
    const cached = TreeSitterAnalyzer.outlines.get(key);
    if (cached) {
      // Refresh recency: Map iteration order doubles as the LRU order.
      TreeSitterAnalyzer.outlines.delete(key);
      TreeSitterAnalyzer.outlines.set(key, cached);
      return cached;
    }

    await this.initializeRuntime();
    const parser = new Parser();
    try {
      parser.setLanguage(await this.loadLanguage(languageName));
      const tree = parser.parse(source);
      if (!tree) throw new Error(`Tree-sitter could not parse ${file}`);
      try {
        const symbols: SyntaxSymbol[] = [];
        const grammar = grammarFor(languageName);
        const declarations = new Set<string>(DECLARATIONS[grammar]);
        if (includeFields) for (const kind of FIELD_DECLARATIONS[grammar] ?? []) declarations.add(kind);
        const scanTruncated = collectSymbols(tree, declarations, symbols, source);
        const outline = { symbols, hasErrors: tree.rootNode.hasError, scanTruncated };
        TreeSitterAnalyzer.outlines.set(key, outline);
        if (TreeSitterAnalyzer.outlines.size > TreeSitterAnalyzer.OUTLINE_CACHE_ENTRIES) {
          const oldest = TreeSitterAnalyzer.outlines.keys().next().value;
          if (oldest !== undefined) TreeSitterAnalyzer.outlines.delete(oldest);
        }
        return outline;
      } finally {
        tree.delete();
      }
    } finally {
      parser.delete();
    }
  }

  private initializeRuntime(): Promise<void> {
    // A failed init/load must NOT stay cached: hosts call these lazily and a
    // transient failure (asset still being written, first-run race) would
    // otherwise poison every later request until the process restarts.
    TreeSitterAnalyzer.initialization ??= Parser.init({
      locateFile: () => join(this.wasmDirectory, "web-tree-sitter.wasm"),
    }).catch((error: unknown) => {
      TreeSitterAnalyzer.initialization = undefined;
      throw error;
    });
    return TreeSitterAnalyzer.initialization;
  }

  private loadLanguage(language: SupportedLanguage): Promise<Language> {
    const key = resolve(this.wasmDirectory, `tree-sitter-${language}.wasm`);
    let pending = TreeSitterAnalyzer.languages.get(key);
    if (!pending) {
      pending = Language.load(key).catch((error: unknown) => {
        TreeSitterAnalyzer.languages.delete(key);
        throw error;
      });
      TreeSitterAnalyzer.languages.set(key, pending);
    }
    return pending;
  }

}

function languageForFile(file: string): SupportedLanguage {
  const language = EXTENSION_LANGUAGES[extname(file).toLowerCase()];
  if (!language) {
    throw new Error(`Tree-sitter language is not configured for ${file}`);
  }
  return language;
}

/**
 * Iterative depth-first walk over the WHOLE tree via TreeCursor: recursion
 * depth would otherwise scale with source nesting, and a ~50 KB adversarial
 * file overflows the JS stack long before the byte cap triggers. The cursor
 * getters (nodeIsNamed/nodeType) avoid materializing a Node per visit; the
 * full Node is only built for the rare declaration matches.
 *
 * Returns true when a resource bound stopped the walk early.
 */
function collectSymbols(
  tree: Tree,
  declarations: ReadonlySet<string>,
  output: SyntaxSymbol[],
  source: string,
): boolean {
  const cursor = tree.walk();
  try {
    let visited = 0;
    while (true) {
      visited += 1;
      if (visited > MAX_SCANNED_NODES || output.length >= MAX_OUTLINE_SYMBOLS) {
        return true;
      }
      if (cursor.nodeIsNamed) {
        const type = cursor.nodeType;
        if (declarations.has(type)) {
          const node = cursor.currentNode;
          const name = declarationName(node);
          if (name) output.push(toSymbol(node, name, source));
        } else if (type === "variable_declarator") {
          // JS/TS-only shape: `const f = () => {}` counts as a function declaration.
          const node = cursor.currentNode;
          const value = node.childForFieldName("value");
          const name = node.childForFieldName("name");
          if (
            name &&
            value &&
            (value.type === "arrow_function" || value.type === "function_expression")
          ) {
            output.push(toSymbol(value, name, source, "variable_function"));
          }
        }
      }
      if (cursor.gotoFirstChild()) continue;
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return false;
      }
    }
  } finally {
    cursor.delete();
  }
}

/**
 * Depth-first, document-order search for ERROR and MISSING nodes that only
 * descends into subtrees reporting an error. Iterative for the same reason as
 * collectSymbols: nesting depth must not decide whether the stack survives.
 */
function collectErrorSites(root: Node, limit: number): SyntaxErrorSite[] {
  const sites: SyntaxErrorSite[] = [];
  const pending: Node[] = [root];
  let visited = 0;
  while (pending.length > 0 && sites.length < limit && visited < MAX_SCANNED_NODES) {
    const node = pending.pop()!;
    visited += 1;
    if (node.isMissing) {
      sites.push({ kind: "missing", range: syntaxRange(node), expected: node.type });
      continue;
    }
    if (node.isError) {
      sites.push({ kind: "error", range: syntaxRange(node) });
      continue;
    }
    if (!node.hasError) continue;
    const children = node.children;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) pending.push(child);
    }
  }
  return sites;
}

/** Node types that can stand in for a missing "name" field (e.g. Kotlin). */
const IDENTIFIER_TYPES = new Set([
  "identifier",
  "simple_identifier",
  "type_identifier",
  "field_identifier",
  "word",
  "name",
]);

/**
 * Most grammars expose a "name" field. The C family nests the identifier in
 * a declarator chain (`int *foo(...)`); grammars without name fields (Kotlin)
 * fall back to the first direct identifier-like child.
 */
function declarationName(node: Node): Node | null {
  const direct = node.childForFieldName("name");
  if (direct) return direct;
  let declarator = node.childForFieldName("declarator");
  while (declarator) {
    const next = declarator.childForFieldName("declarator");
    if (!next) {
      // A Java field lands on `variable_declarator`, whose text also covers
      // the initializer: the name is the child, not the node.
      return declarator.childForFieldName("name") ?? declarator;
    }
    declarator = next;
  }
  return (
    namedChildrenOf(node).find((child) => IDENTIFIER_TYPES.has(child.type)) ??
    null
  );
}

/** Parameters usually sit on the declaration; in C they sit on the declarator. */
function parametersNodeFor(node: Node): Node | null {
  const direct = node.childForFieldName("parameters");
  if (direct) return direct;
  let declarator = node.childForFieldName("declarator");
  while (declarator) {
    const parameters = declarator.childForFieldName("parameters");
    if (parameters) return parameters;
    declarator = declarator.childForFieldName("declarator");
  }
  return null;
}

function toSymbol(
  node: Node,
  nameNode: Node,
  source: string,
  kind = node.type,
): SyntaxSymbol {
  const parametersNode = parametersNodeFor(node);
  const allParameters = parametersNode ? namedChildrenOf(parametersNode) : [];
  const parameters = allParameters
    .slice(0, MAX_PARAMETERS_PER_SYMBOL)
    .map((parameter) => {
      const parameterName =
        parameter.childForFieldName("pattern") ??
        parameter.childForFieldName("name") ??
        parameter.firstNamedChild ??
        parameter;
      return {
        name: boundedText(nodeText(source, parameterName), 120),
        text: boundedText(nodeText(source, parameter), 300),
        range: syntaxRange(parameter),
      };
    });
  const body = node.childForFieldName("body");
  const declarationText = nodeText(source, node);
  const signature = body
    ? declarationText
        .slice(0, Math.max(0, declarationText.length - nodeText(source, body).length))
        .trim()
    : firstLine(declarationText);
  return {
    name: boundedText(nodeText(source, nameNode), 200),
    kind,
    range: syntaxRange(node),
    ...(body ? { bodyRange: syntaxRange(body) } : {}),
    nameRange: syntaxRange(nameNode),
    signature: boundedText(signature, 600),
    parameters,
    totalParameters: allParameters.length,
    hasError: node.hasError,
  };
}

/** web-tree-sitter 0.25 types array entries as nullable; drop the holes once. */
function namedChildrenOf(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null);
}

/**
 * Parser indices use the same UTF-16 string units as String.slice, so source
 * slicing is exact — and cheaper than SyntaxNode.text, which round-trips
 * through the wasm heap.
 */
function nodeText(source: string, node: Node): string {
  return source.slice(node.startIndex, node.endIndex);
}

function syntaxRange(node: Node): SyntaxRange {
  return {
    start: syntaxPosition(node.startPosition),
    end: syntaxPosition(node.endPosition),
  };
}

/**
 * web-tree-sitter parses JS strings as UTF-16, so Point.column is already a
 * UTF-16 code-unit offset — exactly what VS Code and LSP positions expect.
 * (Verified empirically: "è" advances the column by 1, not by its UTF-8 byte
 * count.) No re-encoding is needed or correct here.
 */
function syntaxPosition(point: Point): SyntaxPosition {
  return { line: point.row, character: point.column };
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

function boundedText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
