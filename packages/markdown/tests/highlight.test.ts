import { describe, expect, it } from "vitest";
import { highlight, languageOf, MAX_HIGHLIGHT_CHARS, type Token } from "../src/highlight.js";

/**
 * Colour for code blocks. The contract that matters is the first one: the
 * tokens always add back up to the code, so the worst a wrong guess can do is
 * colour something wrongly — never drop or duplicate a character.
 */

// The samples are source code in other languages, where `${…}` is their own
// interpolation syntax rather than a forgotten template literal.
// biome-ignore-start lint/suspicious/noTemplateCurlyInString: code samples
const SAMPLES: Record<string, string> = {
  javascript: "const answer = await fetch(`/api/${id}`); // commento\nif (x > 1) { console.log('ok', 0x1f); }",
  typescript: "interface A { b: string }\nexport function f(a: number): Promise<void> { return run(a); }",
  python: 'def f(x: int) -> int:\n    """doc"""\n    return len([x]) # note\n@decorator\nclass A: pass',
  bash: 'for f in *.log; do echo "$f ${HOME}" | grep -c x; done # fine\nexport PATH=$PATH:/opt/bin',
  powershell: "Get-ChildItem -Path $env:USERPROFILE | Where-Object { $_.Length -gt 1KB } # note",
  sql: "SELECT id, count(*) FROM users WHERE name = 'a' -- note\nGROUP BY id;",
  json: '{"name": "localharness", "ok": true, "n": 12.5, "list": [null]}',
  yaml: "profiles:\n  laptop:\n    apiBase: http://x:8080/v1 # note\n    enabled: true",
  toml: "[section]\nkey = \"value\" # c",
  html: '<div class="a" data-x=\'1\'><!-- note --><br/>text</div>',
  css: ".a:hover { color: #fff; margin: 4px 2rem !important; } /* c */",
  diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n unchanged",
  c: "#include <stdio.h>\nint main(void) { printf(\"%d\\n\", 42); return 0; }",
  rust: "fn main() { let v: Vec<u8> = vec![1]; println!(\"{}\", v.len()); }",
  go: "func main() { fmt.Println(len(\"x\")) } // c",
  java: "@Override public String toString() { return \"A\"; }",
};
// biome-ignore-end lint/suspicious/noTemplateCurlyInString: code samples

const join = (tokens: Token[]): string => tokens.map((token) => token.text).join("");
const kinds = (tokens: Token[], kind: Token["kind"]): string[] =>
  tokens.filter((token) => token.kind === kind).map((token) => token.text.trim());

describe("highlighting", () => {
  it("never loses or adds a character, in any language", () => {
    for (const [language, code] of Object.entries(SAMPLES)) {
      expect(join(highlight(code, language)), language).toBe(code);
    }
  });

  it("tells keywords, strings, comments and numbers apart", () => {
    const js = highlight(SAMPLES.javascript!, "js");
    expect(kinds(js, "keyword")).toEqual(expect.arrayContaining(["const", "await", "if"]));
    expect(kinds(js, "comment")).toContain("// commento");
    expect(kinds(js, "string")).toContain("'ok'");
    expect(kinds(js, "number")).toContain("0x1f");
    expect(kinds(js, "builtin")).toContain("fetch");
    expect(kinds(js, "function")).toContain("log");
  });

  it("reads Python docstrings, decorators and builtins", () => {
    const py = highlight(SAMPLES.python!, "python");
    expect(kinds(py, "string")).toContain('"""doc"""');
    expect(kinds(py, "meta")).toContain("@decorator");
    expect(kinds(py, "builtin")).toContain("len");
    expect(kinds(py, "comment")).toContain("# note");
  });

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: shell syntax, not template literals
  it("reads shell variables without taking ${#x} for a comment", () => {
    const sh = highlight("echo ${#arr} $HOME # davvero", "sh");
    expect(kinds(sh, "variable")).toEqual(expect.arrayContaining(["${#arr}", "$HOME"]));
    expect(kinds(sh, "comment")).toEqual(["# davvero"]);
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: shell syntax, not template literals

  it("matches SQL keywords whatever their case", () => {
    const sql = highlight("select * From t WHERE a", "sql");
    expect(kinds(sql, "keyword")).toEqual(["select", "From", "WHERE"]);
  });

  it("marks JSON and YAML keys as properties, not strings", () => {
    expect(kinds(highlight(SAMPLES.json!, "json"), "property")).toEqual(['"name"', '"ok"', '"n"', '"list"']);
    expect(kinds(highlight(SAMPLES.yaml!, "yml"), "property")).toEqual(
      expect.arrayContaining(["profiles", "laptop", "apiBase", "enabled"]),
    );
  });

  it("colours diff lines by what they do", () => {
    const diff = highlight(SAMPLES.diff!, "diff");
    expect(kinds(diff, "inserted")).toEqual(["+new"]);
    expect(kinds(diff, "deleted")).toEqual(["-old"]);
  });

  it("reads markup tags, attributes and comments", () => {
    const html = highlight(SAMPLES.html!, "html");
    expect(kinds(html, "tag")).toEqual(expect.arrayContaining(["<div", "<br/>", "</div>"]));
    expect(kinds(html, "attr")).toEqual(expect.arrayContaining(["class", "data-x"]));
    expect(kinds(html, "comment")).toEqual(["<!-- note -->"]);
  });

  it("shows an unknown language, and an oversized block, as plain text", () => {
    expect(highlight("qualcosa", "klingon")).toEqual([{ kind: "plain", text: "qualcosa" }]);
    const big = "a".repeat(MAX_HIGHLIGHT_CHARS + 1);
    expect(highlight(big, "js")).toEqual([{ kind: "plain", text: big }]);
  });

  it("resolves the aliases models put on fences", () => {
    expect(languageOf("TS")).toBe("typescript");
    expect(languageOf("py")).toBe("python");
    expect(languageOf("shell")).toBe("bash");
    expect(languageOf("ps1")).toBe("powershell");
    expect(languageOf("yml")).toBe("yaml");
    expect(languageOf("")).toBe("");
  });
});
