import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { searchTextTool } from "../src/filesystem/searchText.js";

async function fixture(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-search-"));
  await mkdir(join(workspace, "src", "nested"), { recursive: true });
  await mkdir(join(workspace, "node_modules", "pkg"), { recursive: true });
  await writeFile(
    join(workspace, "src", "alpha.ts"),
    "// TODO: refactor greeting\nexport function greet() { return 'Hello'; }\n",
    "utf8",
  );
  await writeFile(
    join(workspace, "src", "nested", "beta.py"),
    "def hello():\n    return 'hello world'  # TODO cleanup\n",
    "utf8",
  );
  await writeFile(
    join(workspace, "node_modules", "pkg", "ignored.ts"),
    "// TODO: this must never be found\n",
    "utf8",
  );
  await writeFile(
    join(workspace, "binary.bin"),
    Buffer.from([0x54, 0x4f, 0x44, 0x4f, 0x00, 0x01, 0x02]), // "TODO" + NULs
  );
  return workspace;
}

describe("searchTextTool", () => {
  it("finds case-insensitive literal matches with positions and verifies", async () => {
    const workspace = await fixture();
    const tool = searchTextTool(workspace);
    const args = { query: "todo" };
    const raw = await tool.execute(args);
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.results.map((match: { file: string }) => match.file)).toEqual([
      "src/alpha.ts",
      "src/nested/beta.py",
    ]);
    expect(result.results[0]).toMatchObject({
      line: 1,
      character: 3,
      text: "// TODO: refactor greeting",
    });
    expect(result.totalMatches).toBe(2);
    expect(result.filesMatched).toBe(2);
    expect(result.scanTruncated).toBe(false);
    expect((await tool.verify!(args, raw)).status).toBe("success");
  });

  it("skips a file over the size cap without matching inside it", async () => {
    const workspace = await fixture();
    // 1 MiB of padding after the needle: over MAX_FILE_BYTES by one line.
    await writeFile(
      join(workspace, "src", "huge.log"),
      `TODO inside a huge file\n${"x".repeat(1024 * 1024)}\n`,
      "utf8",
    );
    const raw = await searchTextTool(workspace).execute({ query: "TODO" });
    const files = JSON.parse(raw.observations[0]!.message).results.map(
      (match: { file: string }) => match.file,
    );
    expect(files).not.toContain("src/huge.log");
    expect(files).toContain("src/alpha.ts");
  });

  it("skips dependency directories and binary files", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({ query: "TODO" });
    const result = JSON.parse(raw.observations[0]!.message);
    const files = result.results.map((match: { file: string }) => match.file);
    expect(files).not.toContain("node_modules/pkg/ignored.ts");
    expect(files).not.toContain("binary.bin");
  });

  it("skips LocalHarness temporary artifact directories", async () => {
    const workspace = await fixture();
    await mkdir(join(workspace, ".tmp", "editor-download"), { recursive: true });
    await writeFile(
      join(workspace, ".tmp", "editor-download", "noise.ts"),
      "// TODO: generated artifact\n",
      "utf8",
    );
    const raw = await searchTextTool(workspace).execute({ query: "TODO" });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(
      result.results.map((match: { file: string }) => match.file),
    ).not.toContain(".tmp/editor-download/noise.ts");
  });

  it("supports regex queries and extension filters", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "return\\s+'[Hh]ello",
      regex: true,
      extensions: ["py"],
    });
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].file).toBe("src/nested/beta.py");
  });

  describe("exclude", () => {
    /** src/alpha.ts, src/nested/beta.py, plus a tests/ tree and a bundle. */
    async function wider(): Promise<string> {
      const workspace = await fixture();
      await mkdir(join(workspace, "src", "tests"), { recursive: true });
      await writeFile(
        join(workspace, "src", "tests", "alpha.test.ts"),
        "// TODO: assert greet\n",
        "utf8",
      );
      await writeFile(
        join(workspace, "src", "bundle.min.js"),
        "// TODO generated\n",
        "utf8",
      );
      return workspace;
    }

    const filesOf = (raw: { observations: Array<{ message: string }> }) =>
      JSON.parse(raw.observations[0]!.message).results.map(
        (match: { file: string }) => match.file,
      );

    it("drops a directory by bare name, wherever it sits", async () => {
      const workspace = await wider();
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["tests"],
      });
      expect(raw.error).toBeUndefined();
      expect(filesOf(raw)).not.toContain("src/tests/alpha.test.ts");
      expect(filesOf(raw)).toContain("src/alpha.ts");
    });

    it("drops files by name glob", async () => {
      const workspace = await wider();
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["*.min.js", "*.test.ts"],
      });
      const files = filesOf(raw);
      expect(files).not.toContain("src/bundle.min.js");
      expect(files).not.toContain("src/tests/alpha.test.ts");
      expect(files).toContain("src/alpha.ts");
    });

    it("matches the whole path once the pattern contains a slash", async () => {
      const workspace = await wider();
      // "src/*" stops at one segment: the nested file survives it.
      const shallow = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["src/*"],
      });
      expect(filesOf(shallow)).toEqual(["src/nested/beta.py", "src/tests/alpha.test.ts"]);
      // "src/**" crosses them.
      const deep = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["src/**"],
      });
      expect(filesOf(deep)).toEqual([]);
    });

    it("lets **/ match zero directories without matching a name suffix", async () => {
      const workspace = await wider();
      await writeFile(join(workspace, "notes.md"), "TODO top level\n", "utf8");
      await writeFile(join(workspace, "mynotes.md"), "TODO decoy\n", "utf8");
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["**/notes.md"],
      });
      const files = filesOf(raw);
      expect(files).not.toContain("notes.md");
      // The decoy shares the suffix but not the segment: it must survive.
      expect(files).toContain("mynotes.md");
    });

    it("counts what it skipped instead of shrinking the scope in silence", async () => {
      const workspace = await wider();
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["tests", "*.min.js"],
      });
      const result = JSON.parse(raw.observations[0]!.message);
      // The bundle one by one; src/tests whole, without being entered.
      expect(result.filesExcluded).toBe(1);
      expect(result.directoriesExcluded).toBe(1);
    });

    it("does not spend the walk on a directory excluded by name", async () => {
      const workspace = await wider();
      // Deep enough that entering it would cost more entries than the rest.
      const deep = join(workspace, "src", "tests", "a", "b", "c");
      await mkdir(deep, { recursive: true });
      await writeFile(join(deep, "deep.ts"), "// TODO deep\n", "utf8");
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["tests"],
      });
      const result = JSON.parse(raw.observations[0]!.message);
      expect(filesOf(raw)).not.toContain("src/tests/a/b/c/deep.ts");
      expect(result.directoriesExcluded).toBe(1);
      expect(result.filesExcluded).toBe(0);
    });

    it("leaves a PLACE pattern to the file test instead of pruning with it", async () => {
      const workspace = await wider();
      // "src/*" names the directory src/nested but not the file below it.
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["src/*"],
      });
      const result = JSON.parse(raw.observations[0]!.message);
      expect(filesOf(raw)).toContain("src/nested/beta.py");
      expect(result.directoriesExcluded).toBe(0);
    });

    it("says so in the hints when an empty result was filtered, not proven", async () => {
      const workspace = await wider();
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["**"],
      });
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.totalMatches).toBe(0);
      expect(result.hints.join(" ")).toContain('"exclude" filter');
    });

    it("keeps absence honest: skipped files prove nothing either way", async () => {
      const workspace = await wider();
      const raw = await searchTextTool(workspace).execute({
        query: "zzz-absent",
        exclude: ["tests"],
      });
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.hints.join(" ")).toContain(
        '1 whole director(ies) were skipped by "exclude"',
      );
    });

    it("omits the counter entirely when no exclusion was asked for", async () => {
      const workspace = await wider();
      const raw = await searchTextTool(workspace).execute({ query: "TODO" });
      expect(JSON.parse(raw.observations[0]!.message)).not.toHaveProperty(
        "filesExcluded",
      );
    });

    it("reports a search path that is not there as ENOENT", async () => {
      const workspace = await fixture();
      const raw = await searchTextTool(workspace).execute({ query: "TODO", path: "src/absent.ts" });
      expect(raw.error?.code).toBe("ENOENT");
      expect(raw.error?.message).toContain("src/absent.ts");
    });

    it("rejects a malformed or oversized exclude list", async () => {
      const workspace = await fixture();
      const tool = searchTextTool(workspace);
      expect((await tool.execute({ query: "TODO", exclude: "tests" })).error?.code).toBe(
        "INVALID_ARGS",
      );
      expect((await tool.execute({ query: "TODO", exclude: [7] })).error?.code).toBe(
        "INVALID_ARGS",
      );
      const tooMany = Array.from({ length: 33 }, (_, index) => `p${index}`);
      expect(
        (await tool.execute({ query: "TODO", exclude: tooMany })).error?.message,
      ).toContain("at most 32");
    });

    it("treats an empty or whitespace-only list as no filter at all", async () => {
      const workspace = await wider();
      const raw = await searchTextTool(workspace).execute({
        query: "TODO",
        exclude: ["", "   "],
      });
      expect(raw.error).toBeUndefined();
      expect(JSON.parse(raw.observations[0]!.message)).not.toHaveProperty(
        "filesExcluded",
      );
    });
  });

  it("accepts a single file as the search path", async () => {
    const workspace = await fixture();
    const tool = searchTextTool(workspace);
    const args = { query: "greet", path: "src/alpha.ts" };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.filesScanned).toBe(1);
    expect(result.results).toHaveLength(2);
    expect(
      result.results.every(
        (match: { file: string }) => match.file === "src/alpha.ts",
      ),
    ).toBe(true);
    expect((await tool.verify!(args, raw)).status).toBe("success");
  });

  it("rejects an invalid regex as INVALID_ARGS", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "([unclosed",
      regex: true,
    });
    expect(raw.error?.code).toBe("INVALID_ARGS");
  });

  it("kills a catastrophically backtracking regex with REGEX_TIMEOUT", async () => {
    const workspace = await fixture();
    // (a+)+$ against a long run of 'a' followed by 'b' is exponential: an
    // unguarded exec would hang this process indefinitely.
    await writeFile(join(workspace, "bait.txt"), `${"a".repeat(600)}b\n`, "utf8");
    const raw = await searchTextTool(workspace, { regexBudgetMs: 400 }).execute({
      query: "(a+)+$",
      regex: true,
    });
    expect(raw.error?.code).toBe("REGEX_TIMEOUT");
    expect(raw.error?.message).toContain("budget");
  }, 15_000);

  it("keeps answering ordinary regex queries after the worker refactor", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "^def\\s+hello",
      regex: true,
    });
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      file: "src/nested/beta.py",
      line: 1,
      character: 0,
    });
  });

  it("bounds matches by max_results and reports the real total", async () => {
    const workspace = await fixture();
    const lines = Array.from({ length: 30 }, (_, i) => `const needle${i} = 1;`).join("\n");
    await writeFile(join(workspace, "many.ts"), lines, "utf8");
    const raw = await searchTextTool(workspace).execute({
      query: "needle",
      max_results: 5,
    });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.results).toHaveLength(5);
    expect(result.totalMatches).toBe(30);
    expect(result.truncated).toBe(true);
  });

  // Regression: in a benchmark campaign an agent burned its whole
  // turn budget re-issuing "interface.*Repository" style searches. A literal
  // miss now retries the same bounded scan as a regex in the same call.
  it("retries a metacharacter query as a regex after a literal miss", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "def.*hello",
    });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.totalMatches).toBe(1);
    expect(result.regex).toBe(true);
    expect(result.hints.join(" ")).toContain(
      "No line contains this text literally, so the query was read as a regular expression: these are its matches.",
    );
    // Explicit regex searches keep their existing result and hints.
    const withRegex = await searchTextTool(workspace).execute({
      query: "def.*hello",
      regex: true,
    });
    const found = JSON.parse(withRegex.observations[0]!.message);
    expect(found.totalMatches).toBe(1);
    expect(found.hints).toBeUndefined();
  });

  describe("automatic regex fallback", () => {
    const matchHint =
      "No line contains this text literally, so the query was read as a regular expression: these are its matches.";
    const emptyHint =
      "No line contains this text literally, and the query did not match as a regular expression either.";

    async function workspaceWith(files: Record<string, string>): Promise<string> {
      const workspace = await mkdtemp(join(tmpdir(), "localharness-search-regex-"));
      for (const [name, content] of Object.entries(files)) {
        await writeFile(join(workspace, name), content, "utf8");
      }
      return workspace;
    }

    it("falls back for alternation with regex omitted or false", async () => {
      const workspace = await workspaceWith({ "alternation.txt": "alpha\nbeta\n" });
      for (const query of ["a|b", "(a|b)"]) {
        for (const regex of [undefined, false]) {
          const raw = await searchTextTool(workspace).execute({
            query,
            ...(regex === undefined ? {} : { regex }),
          });
          expect(raw.error).toBeUndefined();
          const result = JSON.parse(raw.observations[0]!.message);
          expect(result.regex).toBe(true);
          expect(result.totalMatches).toBe(2);
          expect(result.results.map((match: { text: string }) => match.text)).toEqual([
            "alpha",
            "beta",
          ]);
          expect(result.hints).toContain(matchHint);
          expect(result.filesScanned).toBe(1);
        }
      }
    });

    it("keeps a literal alternation match literal", async () => {
      const workspace = await workspaceWith({
        "literal.txt": "a|b\nalpha\nbeta\n",
      });
      const raw = await searchTextTool(workspace).execute({ query: "a|b" });
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.regex).toBe(false);
      expect(result.totalMatches).toBe(1);
      expect(result.results).toHaveLength(1);
      expect(result.results[0].text).toBe("a|b");
      expect(result.hints).toBeUndefined();
    });

    it.each([
      ["foo\\.bar", "foo.bar"],
      ["^import", "import { value } from 'pkg';"],
      ["[A-Z]+Service", "ABCService"],
    ] as const)("falls back for %s", async (query, expected) => {
      const workspace = await workspaceWith({
        "syntax.txt": "foo.bar\nimport { value } from 'pkg';\nABCService\n",
      });
      const raw = await searchTextTool(workspace).execute({ query });
      expect(raw.error).toBeUndefined();
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.regex).toBe(true);
      expect(result.totalMatches).toBe(1);
      expect(result.results[0].text).toBe(expected);
      expect(result.hints).toContain(matchHint);
    });

    it.each([
      ["call\\(", "call("],
      ["\\[abc\\]", "[abc]"],
      ["\\{foo\\}", "{foo}"],
      ["a\\|b", "a|b"],
      ["(?:call)", "call("],
      ["(?=call)call", "call("],
      ["(?!foo)call", "call("],
    ] as const)("falls back for escaped metacharacters and groups %s", async (query, expected) => {
      const workspace = await workspaceWith({
        "escaped.txt": "call(\n[abc]\n{foo}\na|b\n",
      });
      const raw = await searchTextTool(workspace).execute({ query });
      expect(raw.error).toBeUndefined();
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.regex).toBe(true);
      expect(result.totalMatches).toBe(1);
      expect(result.results[0].text).toBe(expected);
      expect(result.hints).toContain(matchHint);
    });

    it.each([
      "x || y",
      "(x || y)",
      "a||b",
      "(|a)",
      "(a|)",
      "call(",
      "call()",
      "a.b",
      "[]",
    ] as const)(
      "does not fall back for %s",
      async (query) => {
        const workspace = await workspaceWith({ "negative.txt": "axb\nnothing\n" });
        const raw = await searchTextTool(workspace).execute({ query });
        expect(raw.error).toBeUndefined();
        const result = JSON.parse(raw.observations[0]!.message);
        expect(result.regex).toBe(false);
        expect(result.totalMatches).toBe(0);
        expect(result.hints.join(" ")).not.toContain(matchHint);
        expect(result.hints.join(" ")).not.toContain(
          "Retry the same query with regex: true",
        );
      },
    );

    it("leaves an invalid regex query as a literal miss", async () => {
      const workspace = await workspaceWith({ "invalid.txt": "nothing\n" });
      const raw = await searchTextTool(workspace).execute({ query: "foo(|" });
      expect(raw.error).toBeUndefined();
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.regex).toBe(false);
      expect(result.totalMatches).toBe(0);
      expect(result.hints.join(" ")).not.toContain(
        "Retry the same query with regex: true",
      );
    });

    it("reports a double miss with one-pass counts and respects filters", async () => {
      const workspace = await workspaceWith({
        "keep.ts": "nothing\n",
        "wrong.py": "alpha\n",
        "excluded.ts": "beta\n",
      });
      const raw = await searchTextTool(workspace).execute({
        query: "a|b",
        extensions: ["ts"],
        exclude: ["excluded.ts"],
      });
      expect(raw.error).toBeUndefined();
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.regex).toBe(true);
      expect(result.totalMatches).toBe(0);
      expect(result.results).toEqual([]);
      expect(result.filesScanned).toBe(1);
      expect(result.filesExcluded).toBe(1);
      expect(result.hints).toContain(emptyHint);
    });

    it("returns the literal result when the regex fallback times out", async () => {
      const workspace = await workspaceWith({
        "bait.txt": `${"a".repeat(600)}b\n`,
      });
      const raw = await searchTextTool(workspace, { regexBudgetMs: 400 }).execute({
        query: "(a+)+$",
      });
      expect(raw.error).toBeUndefined();
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.regex).toBe(false);
      expect(result.totalMatches).toBe(0);
      expect(result.filesScanned).toBe(1);
      expect(result.hints.join(" ")).toContain("timed out");
      expect(result.hints.join(" ")).toContain("literal search result");
    }, 15_000);

    it("does not run conceptual retrieval after a successful regex fallback", async () => {
      const workspace = await workspaceWith({ "conceptual.txt": "alpha beta\n" });
      const raw = await searchTextTool(workspace).execute({
        query: "alpha beta|gamma delta",
      });
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.totalMatches).toBe(1);
      expect(result.conceptualFallback).toBeUndefined();
    });

    it("allows conceptual retrieval after a regex fallback miss", async () => {
      const workspace = await workspaceWith({ "conceptual.txt": "unrelated\n" });
      const raw = await searchTextTool(workspace).execute({
        query: "alpha beta|gamma delta",
      });
      const result = JSON.parse(raw.observations[0]!.message);
      expect(result.totalMatches).toBe(0);
      expect(result.conceptualFallback).toBeDefined();
    });
  });

  it("does not cry regex for an ordinary literal code query", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "greet(missingArgument)",
    });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.totalMatches).toBe(0);
    expect(result.hints.join(" ")).not.toContain("regex: true");
  });

  it("states that literal absence is proven and names the scanned scope", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "InventoryProjectionRepository",
      path: "src",
    });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.scanTruncated).toBe(false);
    const hint = result.hints.join(" ");
    expect(hint).toContain("Literal absence is proven");
    expect(hint).toContain(`${result.filesScanned} readable file(s)`);
    expect(hint).toContain('"src"');
  });

  it("falls back to bilingual conceptual retrieval after a natural-language miss", async () => {
    const workspace = await fixture();
    await writeFile(
      join(workspace, "src", "workspaceBoundary.ts"),
      [
        'import { realpath } from "node:fs/promises";',
        "export async function resolveSafePath(root: string, candidate: string) {",
        "  const physical = await realpath(candidate);",
        '  if (!physical.startsWith(root)) throw new Error("symlink resolves outside workspace");',
        "  return physical;",
        "}",
      ].join("\n"),
      "utf8",
    );
    const tool = searchTextTool(workspace);
    const args = {
      query: "dove impedisce ai collegamenti simbolici di uscire dal workspace",
    };
    const raw = await tool.execute(args);
    const result = JSON.parse(raw.observations[0]!.message);

    expect(result.totalMatches).toBe(0);
    expect(result.conceptualFallback.engine).toBe("local-code-bm25-v1");
    expect(result.conceptualFallback.results[0].file).toBe(
      "src/workspaceBoundary.ts",
    );
    expect(result.hints.join(" ")).toContain("conceptual fallback found");
    expect((await tool.verify!(args, raw)).status).toBe("success");

    await writeFile(
      join(workspace, "src", "workspaceBoundary.ts"),
      "export const changed = true;\n",
      "utf8",
    );
    await expect(tool.verify!(args, raw)).resolves.toMatchObject({
      status: "failure",
      details: expect.stringContaining("became stale"),
    });
  });

  it("does not run conceptual retrieval for identifier-shaped misses", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "InventoryProjectionRepository",
    });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.conceptualFallback).toBeUndefined();
  });

  it("reports an extension filter that excluded every file", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "greet",
      extensions: ["rs"],
    });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.filesScanned).toBe(0);
    expect(result.hints.join(" ")).toContain('"extensions" filter');
  });

  it("never advises regex=true for a pattern that would not compile", async () => {
    const workspace = await fixture();
    const raw = await searchTextTool(workspace).execute({
      query: "totally([unclosed.*",
    });
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.totalMatches).toBe(0);
    expect(result.hints.join(" ")).not.toContain("regex: true");
  });

  it("confines the search path and never follows symlinks out", async () => {
    const base = await mkdtemp(join(tmpdir(), "localharness-search-escape-"));
    const workspace = join(base, "ws");
    const outside = join(base, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.ts"), "const SECRET = 'TODO';\n", "utf8");
    await symlink(outside, join(workspace, "vault"), "junction");
    const tool = searchTextTool(workspace);
    const escaped = await tool.execute({ query: "TODO", path: "../outside" });
    expect(escaped.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    const viaLink = await tool.execute({ query: "SECRET" });
    const result = JSON.parse(viaLink.observations[0]!.message);
    expect(result.results).toEqual([]);
  });
});
