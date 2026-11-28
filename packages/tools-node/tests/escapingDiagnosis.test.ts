import { describe, expect, it } from "vitest";
import { applyUpdateChunks } from "../src/editing/patch/hunks.js";

const COMMANDS = [
  "export function parse(line: string) {",
  "  switch (line) {",
  '    case "diagnostics":',
  '      return { kind: "diagnostics" };',
  "  }",
  "}",
  "",
].join("\n");

function failure(content: string, oldLines: string[], newLines: string[] = oldLines): string {
  try {
    applyUpdateChunks(content, [{ oldLines, newLines, endOfFile: false }], "src/commands.ts");
  } catch (error) {
    return String((error as Error).message);
  }
  throw new Error("the hunk applied");
}

describe("a hunk escaped like a string literal", () => {
  it("is told which escape made it miss (the commands.ts hunk seen in a session)", () => {
    const message = failure(COMMANDS, ['    case \\"diagnostics\\":', '      return { kind: \\"diagnostics\\" };']);
    expect(message).toContain("No file was changed.");
    expect(message).toContain('the hunk writes `\\"` where the file has `"`');
    expect(message).toContain("with no backslash escaping");
    // The nearest region still follows, so the lines can be copied at once.
    expect(message).toContain("The closest region is lines");
  });

  it("names doubled backslashes, and both escapes when both are needed", () => {
    const windows = 'const root = "C:\\Users";\n';
    expect(failure(windows, ['const root = "C:\\\\Users";'])).toContain(
      "the hunk writes `\\\\` where the file has `\\`",
    );
    expect(failure(windows, ['const root = \\"C:\\\\Users\\";'])).toContain(
      'the hunk writes `\\"` where the file has `"` and `\\\\` where the file has `\\`',
    );
  });

  it("stays silent when unescaping would not make the lines match either", () => {
    const message = failure(COMMANDS, ['    case \\"verbose\\":']);
    expect(message).not.toContain("escaping is undone");
    expect(message).toContain("The closest region is lines");
  });

  it("changes nothing for a hunk whose escapes are really in the file", () => {
    const source = 'const quote = "\\"";\n';
    expect(applyUpdateChunks(source, [{ oldLines: ['const quote = "\\"";'], newLines: ["const quote = '\"';"], endOfFile: false }], "q.ts"))
      .toBe("const quote = '\"';\n");
  });
});
