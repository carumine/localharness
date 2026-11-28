import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  SUPPORTED_GRAMMARS,
  TreeSitterAnalyzer,
  VENDORED_GRAMMARS,
} from "../src/index.js";

let analyzer: TreeSitterAnalyzer;

beforeAll(async () => {
  const root = resolve(__dirname, "../../..");
  const packageRoot = resolve(__dirname, "..");
  const assets = await mkdtemp(join(tmpdir(), "localharness-tree-sitter-"));
  // Same sourcing rules as scripts/copy-wasm.mjs: this test exercises the
  // exact asset set the package ships, for EVERY declared grammar.
  await copyFile(
    resolve(root, "node_modules/web-tree-sitter/tree-sitter.wasm"),
    join(assets, "web-tree-sitter.wasm"),
  );
  for (const grammar of SUPPORTED_GRAMMARS) {
    const source = VENDORED_GRAMMARS.includes(grammar)
      ? resolve(packageRoot, `vendor/tree-sitter-${grammar}.wasm`)
      : resolve(root, `node_modules/tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`);
    await copyFile(source, join(assets, `tree-sitter-${grammar}.wasm`));
  }
  analyzer = new TreeSitterAnalyzer(assets);
});

describe("TreeSitterAnalyzer", () => {
  /**
   * One smoke row per shipped grammar (the JS/TS family expands to three
   * languages over two grammar files). A grammar that fails to load, parse
   * or extract MUST fail here — being listed in SUPPORTED_GRAMMARS is the
   * claim under test.
   */
  it.each([
    {
      file: "greeter.js",
      language: "javascript",
      source: "function greet(name) { return name; }\nclass Greeter { hello(x) { return x; } }",
      names: ["greet", "Greeter", "hello"],
    },
    {
      file: "greeter.ts",
      language: "typescript",
      source: "export function greet(name: string): string { return name; }",
      names: ["greet"],
    },
    {
      file: "widget.tsx",
      language: "tsx",
      source: "export function Widget(props: { label: string }) { return <div>{props.label}</div>; }",
      names: ["Widget"],
    },
    {
      file: "greeter.py",
      language: "python",
      source: "class Greeter:\n    def greet(self, name):\n        return name",
      names: ["Greeter", "greet"],
    },
    {
      file: "main.go",
      language: "go",
      source: "package main\ntype Server struct{}\nfunc main() {}",
      names: ["Server", "main"],
    },
    {
      file: "lib.rs",
      language: "rust",
      source: "struct Point { x: i32 }\nfn distance(a: &Point) -> f64 { 0.0 }",
      names: ["Point", "distance"],
    },
    {
      file: "Greeter.java",
      language: "java",
      source: "public class Greeter { public String greet(String name) { return name; } }",
      names: ["Greeter", "greet"],
    },
    {
      file: "math.c",
      language: "c",
      source: "int add(int a, int b) { return a + b; }",
      names: ["add"],
    },
    {
      file: "greeter.cpp",
      language: "cpp",
      source: "namespace demo { class Greeter { public: int greet() { return 0; } }; }",
      names: ["demo", "Greeter", "greet"],
    },
    {
      file: "Greeter.cs",
      language: "c_sharp",
      source: "namespace Demo { public class Greeter { public string Greet(string name) => name; } }",
      names: ["Demo", "Greeter", "Greet"],
    },
    {
      file: "greeter.rb",
      language: "ruby",
      source: "def greet(x)\n  x\nend\nclass Greeter\n  def hello(y)\n    y\n  end\nend",
      names: ["greet", "Greeter", "hello"],
    },
    {
      file: "greeter.php",
      language: "php",
      source: "<?php\nfunction greet($name) { return $name; }\nclass Greeter { public function hello($x) { return $x; } }",
      names: ["greet", "Greeter", "hello"],
    },
    {
      file: "Greeter.kt",
      language: "kotlin",
      source: "class Greeter\nfun greet(name: String): String = name\nobject Main",
      names: ["Greeter", "greet", "Main"],
    },
    {
      file: "Greeter.swift",
      language: "swift",
      source: "struct Greeter { func greet(name: String) -> String { name } }",
      names: ["Greeter", "greet"],
    },
    {
      file: "Greeter.scala",
      language: "scala",
      source: "class Greeter { def greet(name: String): String = name }\nobject Main",
      names: ["Greeter", "greet", "Main"],
    },
    {
      file: "greeter.lua",
      language: "lua",
      source: "local function greet(name) return name end",
      names: ["greet"],
    },
    {
      file: "greeter.sh",
      language: "bash",
      source: "greet() { echo hello; }",
      names: ["greet"],
    },
    {
      file: "greeter.zig",
      language: "zig",
      source: "pub fn greet(name: []const u8) []const u8 { return name; }",
      names: ["greet"],
    },
  ])("extracts $language declarations", async ({ file, language, source, names }) => {
    const result = await analyzer.analyze(file, source);
    expect(result.language).toBe(language);
    expect(result.hasErrors).toBe(false);
    expect(result.scanTruncated).toBe(false);
    expect(result.symbols.map((symbol) => symbol.name)).toEqual(
      expect.arrayContaining(names),
    );
  });

  it("extracts TypeScript parameters with names", async () => {
    const result = await analyzer.analyze(
      "sample.ts",
      "export function greet(name: string, count = 1) { return name.repeat(count); }",
    );
    expect(result.symbols[0]).toMatchObject({
      name: "greet",
      kind: "function_declaration",
      totalParameters: 2,
    });
    expect(result.symbols[0]?.parameters.map((parameter) => parameter.name)).toEqual([
      "name",
      "count",
    ]);
  });

  it("keeps lua clean across repeated parses on the shared grammar", async () => {
    // Regression gate for the tree-sitter-wasms@0.1.13 lua build (ABI 13):
    // under web-tree-sitter 0.25 its Language state went bad after the first
    // parse, and every later scanner-free source came back full of ERROR
    // nodes. The vendored ABI-15 build must stay clean on repeated use.
    const sources = [
      "local function first(a) return a end\n",
      "local x = 1\n",
      "local function second(b) return b end",
    ];
    for (const [index, source] of sources.entries()) {
      const result = await analyzer.analyze(`repeat${index}.lua`, source);
      expect(result.hasErrors).toBe(false);
    }
  });

  it("reports recoverable syntax errors", async () => {
    const result = await analyzer.analyze("broken.ts", "function broken( {");
    expect(result.hasErrors).toBe(true);
  });

  it("survives adversarial nesting without exhausting the call stack", async () => {
    // ~50 KB of nested blocks: the recursive collector this replaces threw
    // RangeError (stack overflow) here despite the upstream 2 MB byte cap.
    const depth = 5_000;
    const source = `function deep() { ${"if (x) { ".repeat(depth)}return 1;${" }".repeat(depth)} }`;
    const result = await analyzer.analyze("deep.ts", source);
    expect(result.symbols.map((symbol) => symbol.name)).toContain("deep");
  });

  it("caps parameters per symbol while reporting the real count", async () => {
    const parameters = Array.from({ length: 100 }, (_, index) => `p${index}`).join(", ");
    const result = await analyzer.analyze("wide.ts", `function wide(${parameters}) {}`);
    const symbol = result.symbols[0]!;
    expect(symbol.parameters).toHaveLength(32);
    expect(symbol.totalParameters).toBe(100);
    expect(symbol.parameters[0]?.name).toBe("p0");
  });

  it("stops scanning at the outline symbol cap and flags the truncation", async () => {
    const source = Array.from(
      { length: 5_100 },
      (_, index) => `function s${index}() {}`,
    ).join("\n");
    const result = await analyzer.analyze("huge.ts", source);
    expect(result.scanTruncated).toBe(true);
    expect(result.scanned).toBe(5_000);
  });

  it("bounds unfiltered results while reporting the real totals", async () => {
    const source = Array.from(
      { length: 30 },
      (_, index) => `function g${index}() {}`,
    ).join("\n");
    const result = await analyzer.analyze("bounded.ts", source, { maxSymbols: 5 });
    expect(result.symbols).toHaveLength(5);
    expect(result.scanned).toBe(30);
    expect(result.total).toBe(30);
    expect(result.truncated).toBe(true);
  });

  it("returns the identifier position separately from the declaration range", async () => {
    const source = "export function pick(a: number) { return a; }";
    const result = await analyzer.analyze("name-range.ts", source);
    const symbol = result.symbols[0]!;
    expect(symbol.nameRange.start).toEqual({
      line: 0,
      character: source.indexOf("pick"),
    });
    expect(symbol.nameRange.end.character).toBe(
      source.indexOf("pick") + "pick".length,
    );
    expect(symbol.range.start.character).toBeLessThan(
      symbol.nameRange.start.character,
    );
  });

  it("returns the grammar-defined body range for structural editing", async () => {
    const source = "export function greet(name: string) { return name; }\n";
    const result = await analyzer.analyze("body-range.ts", source, {
      symbol: "greet",
    });
    const body = result.symbols[0]!.bodyRange;
    expect(body).toBeDefined();
    expect(source.slice(body!.start.character, body!.end.character)).toBe(
      "{ return name; }",
    );
  });

  it("reports UTF-16 character offsets on non-ASCII CRLF sources", async () => {
    // "è" is 1 UTF-16 unit (2 UTF-8 bytes); "🚀" is 2 UTF-16 units. VS Code
    // and LSP positions count UTF-16 units, so these must match indexOf.
    const lineTwo = 'const y = "🚀"; function razzo() {}';
    const source = `const caffè = 1; function caffèLatte() {}\r\n${lineTwo}\r\n`;
    const result = await analyzer.analyze("unicode.ts", source);
    const first = result.symbols.find((symbol) => symbol.name === "caffèLatte")!;
    expect(first.nameRange.start).toEqual({
      line: 0,
      character: source.indexOf("caffèLatte"),
    });
    const second = result.symbols.find((symbol) => symbol.name === "razzo")!;
    expect(second.nameRange.start).toEqual({
      line: 1,
      character: lineTwo.indexOf("razzo"),
    });
  });

  it("extracts Python parameters through the matrix grammar", async () => {
    const source = [
      "class Greeter:",
      "    def greet(self, name: str, count: int = 1) -> str:",
      "        return name * count",
    ].join("\n");
    const result = await analyzer.analyze("params.py", source);
    const greet = result.symbols.find((symbol) => symbol.name === "greet")!;
    expect(greet.parameters.map((parameter) => parameter.name)).toEqual([
      "self",
      "name",
      "count",
    ]);
  });

  it("extracts C functions through the declarator chain", async () => {
    const source = [
      "struct point { int x; int y; };",
      "int *scale(struct point *p, int factor) { return 0; }",
    ].join("\n");
    const result = await analyzer.analyze("geometry.c", source);
    const names = result.symbols.map((symbol) => symbol.name);
    expect(names).toContain("point");
    expect(names).toContain("scale");
    const scale = result.symbols.find((symbol) => symbol.name === "scale")!;
    expect(scale.parameters.length).toBe(2);
  });

  it("never hides a filtered symbol behind the maxSymbols bound", async () => {
    const source = Array.from(
      { length: 120 },
      (_, index) => `function f${index}() { return ${index}; }`,
    ).join("\n");
    const result = await analyzer.analyze("many.ts", source, {
      maxSymbols: 10,
      symbol: "f119",
    });
    expect(result.scanned).toBe(120);
    expect(result.total).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.symbols).toHaveLength(1);
    expect(result.symbols[0]?.name).toBe("f119");
  });

  it("retries a grammar load after a transient failure", async () => {
    // A rejected Language.load must be evicted from the shared cache:
    // otherwise one transient miss (asset copied late) poisons the language
    // for the whole host lifetime.
    const root = resolve(__dirname, "../../..");
    const assets = await mkdtemp(join(tmpdir(), "localharness-retry-"));
    await copyFile(
      resolve(root, "node_modules/web-tree-sitter/tree-sitter.wasm"),
      join(assets, "web-tree-sitter.wasm"),
    );
    const lateAnalyzer = new TreeSitterAnalyzer(assets);
    await expect(
      lateAnalyzer.analyze("late.go", "package main\nfunc main() {}"),
    ).rejects.toThrow();
    await copyFile(
      resolve(root, "node_modules/tree-sitter-wasms/out/tree-sitter-go.wasm"),
      join(assets, "tree-sitter-go.wasm"),
    );
    const retried = await lateAnalyzer.analyze("late.go", "package main\nfunc main() {}");
    expect(retried.symbols.map((symbol) => symbol.name)).toContain("main");
  });

  it("reports class fields only when asked, cache included", async () => {
    // The outline must stay methods-only by default: fields are opt-in because
    // on a field-heavy class they would eat the symbol bound. The two answers
    // are different outlines of the SAME source, so the flag has to be part of
    // the cache key — otherwise whichever call runs first wins for both.
    const source = [
      "class Repo {",
      "    private final Long tenantId;",
      "    private final Client client;",
      "",
      "    public void purge(Integer id) {",
      "        client.delete(id, tenantId);",
      "    }",
      "}",
    ].join("\n");

    const outline = await analyzer.analyze("Repo.java", source);
    expect(outline.symbols.map((symbol) => symbol.name)).toEqual(["Repo", "purge"]);

    const withFields = await analyzer.analyze("Repo.java", source, { includeFields: true });
    expect(withFields.symbols.map((symbol) => symbol.name)).toEqual([
      "Repo",
      "tenantId",
      "client",
      "purge",
    ]);

    // Back to the default: the field-bearing entry must not have replaced it.
    const again = await analyzer.analyze("Repo.java", source);
    expect(again.symbols.map((symbol) => symbol.name)).toEqual(["Repo", "purge"]);
  });

  it("keeps the name filter per-call on top of the outline cache", async () => {
    // Identical content analyzed twice: the second call hits the cache and
    // must still apply ITS OWN filter, not the first call's.
    const source = "function alpha() {}\nfunction beta() {}";
    const first = await analyzer.analyze("cached.ts", source, { symbol: "alpha" });
    expect(first.symbols.map((symbol) => symbol.name)).toEqual(["alpha"]);
    const second = await analyzer.analyze("cached.ts", source, { symbol: "beta" });
    expect(second.symbols.map((symbol) => symbol.name)).toEqual(["beta"]);
    const unfiltered = await analyzer.analyze("cached.ts", source);
    expect(unfiltered.symbols).toHaveLength(2);
    expect(unfiltered.scanned).toBe(2);
  });

  it("finds no error sites in a file that parses", async () => {
    expect(await analyzer.syntaxErrors("fine.ts", "export const value = 1;\n")).toEqual([]);
  });

  it("locates the first parse failure in document order", async () => {
    const source = [
      "export const ok = 1;",
      "export function broken() {",
      "  return value +;",
      "}",
      "export const later = (;",
    ].join("\n");
    const sites = await analyzer.syntaxErrors("broken.ts", source, 2);
    expect(sites.length).toBeGreaterThan(0);
    expect(sites.length).toBeLessThanOrEqual(2);
    expect(sites[0]!.range.start.line).toBe(2);
    // Document order: nothing reported before the first one.
    for (const site of sites.slice(1)) {
      expect(site.range.start.line).toBeGreaterThanOrEqual(sites[0]!.range.start.line);
    }
  });

  // Seen in a real session: a CSS comment with backticks, inside a template
  // literal. The first backtick closes the string; the parse fails after it.
  it("puts a template literal closed early on the line that closed it", async () => {
    const source = [
      "export const styles = `",
      ".a { color: red; }",
      "/* the size below wins: `grid-column: 2` */",
      ".b { color: blue; }",
      "`;",
    ].join("\n");
    const [site] = await analyzer.syntaxErrors("assets.ts", source, 1);
    expect(site?.kind).toBe("error");
    // Right after the backtick that ended the string early.
    expect(site?.range.start).toEqual({ line: 2, character: 25 });
  });

  it("names the token a MISSING node stands in for", async () => {
    const [site] = await analyzer.syntaxErrors("sum.js", "const a = (1 + 2;\n", 1);
    expect(site).toEqual({
      kind: "missing",
      expected: ")",
      range: { start: { line: 0, character: 16 }, end: { line: 0, character: 16 } },
    });
  });
});
