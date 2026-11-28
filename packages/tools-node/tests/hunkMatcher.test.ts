import { describe, expect, it } from "vitest";
import { applyUpdateChunks, type UpdateChunk } from "../src/editing/patch/hunks.js";

describe("hunk matcher", () => {
  it("keeps 100 ordered hunks on the forward cursor path in a large file", () => {
    const lineCount = 100_000;
    const hunkCount = 100;
    const lines = Array.from(
      { length: lineCount },
      (_, index) => `line_${index.toString().padStart(6, "0")}`,
    );
    const chunks: UpdateChunk[] = [];
    const changed = new Map<number, string>();
    for (let hunk = 0; hunk < hunkCount; hunk += 1) {
      const index = Math.floor(((hunk + 1) * (lineCount - 1)) / (hunkCount + 1));
      const replacement = `${lines[index]}_changed`;
      chunks.push({
        oldLines: [lines[index]!],
        newLines: [replacement],
        endOfFile: false,
      });
      changed.set(index, replacement);
    }

    const result = applyUpdateChunks(`${lines.join("\n")}\n`, chunks, "large.ts");
    const resultLines = result.split("\n");

    for (const [index, replacement] of changed) {
      expect(resultLines[index]).toBe(replacement);
    }
    expect(resultLines).toHaveLength(lineCount + 1);
  });

  it("still accepts one unique earlier match after the forward search misses", () => {
    const result = applyUpdateChunks(
      "first\nsecond\nthird\n",
      [
        { oldLines: ["third"], newLines: ["THIRD"], endOfFile: false },
        { oldLines: ["first"], newLines: ["FIRST"], endOfFile: false },
      ],
      "out-of-order.ts",
    );

    expect(result).toBe("FIRST\nsecond\nTHIRD\n");
  });

  it("still rejects an ambiguous earlier match", () => {
    expect(() =>
      applyUpdateChunks(
        "repeat\nrepeat\nlast\n",
        [
          { oldLines: ["last"], newLines: ["LAST"], endOfFile: false },
          { oldLines: ["repeat"], newLines: ["changed"], endOfFile: false },
        ],
        "ambiguous.ts",
      ),
    ).toThrow(/occur 2 times earlier/);
  });
});

// A 65-line hunk wrong in one line came back as its own 65 lines
// followed by the 65 nearest lines of the file. The model did not find the
// line that differed, blamed line endings, and replaced the file wholesale.
describe("what a long hunk that misses is told", () => {
  const service = Array.from({ length: 70 }, (_, index) => `  step${index}(): void { this.log(${index}); }`);
  const file = `${["export class Service {", ...service, "}"].join("\n")}\n`;

  function failure(oldLines: string[], content = file): string {
    try {
      applyUpdateChunks(content, [{ oldLines, newLines: oldLines, endOfFile: false }], "service.ts");
    } catch (error) {
      return String((error as Error).message);
    }
    throw new Error("the hunk applied");
  }

  it("names the one line that differs instead of quoting hunk and region", () => {
    const hunk = ["export class Service {", ...service.slice(0, 64)];
    hunk[40] = "  step39(): void { this.logger(39); }";
    const message = failure(hunk);

    expect(message).toContain("a hunk of 65 lines that begins:\nexport class Service {");
    expect(message).toContain("The closest region is lines 1-65: 64 of the hunk's 65 lines match it");
    expect(message).toContain("departs from the file in 1 place(s)");
    // The file's line, numbered and ready to copy, then what the hunk wrote.
    expect(message).toContain(
      "41\t  step39(): void { this.log(39); }\n   the hunk has:   step39(): void { this.logger(39); }",
    );
    // Neither side is replayed line by line.
    expect(message).not.toContain("step20()");
    expect(message.split("\n").length).toBeLessThan(15);
    // 65 of 72 lines is a rewrite of the file, and is told so.
    expect(message).toContain("This hunk restates 65 of the file's 72 lines: send small hunks");
  });

  it("says when the hunk skips a line the file has, and when it has one too many", () => {
    const skipped = ["export class Service {", ...service.slice(0, 30)];
    skipped.splice(11, 1);
    expect(failure(skipped)).toContain(
      "12\t  step10(): void { this.log(10); }\n   the hunk has no such line here.",
    );

    const extra = ["export class Service {", ...service.slice(0, 30)];
    extra.splice(11, 0, "  invented(): void {}");
    expect(failure(extra)).toContain(
      "after line 11 the file has no line for the hunk's:   invented(): void {}",
    );
  });

  it("pairs a wrong first and last line with the file lines that stand there", () => {
    const hunk = ["export class Servizio {", ...service.slice(0, 30)];
    hunk[30] = "  step29(): void { this.warn(29); }";
    const message = failure(hunk);

    expect(message).toContain("1\texport class Service {\n   the hunk has: export class Servizio {");
    expect(message).toContain(
      "31\t  step29(): void { this.log(29); }\n   the hunk has:   step29(): void { this.warn(29); }",
    );
    expect(message).toContain("The closest region is lines 1-31: 29 of the hunk's 31 lines match it");
    expect(message).toContain("Prefer several small hunks");
  });

  it("falls back to a bounded region when the differences are too many to list", () => {
    const hunk = ["export class Service {", ...service.slice(0, 50)].map((line, index) =>
      index % 3 === 1 ? line.replace("this.log", "this.trace") : line,
    );
    const message = failure(hunk);

    expect(message).toContain("The closest region is lines");
    expect(message).toContain("more line(s) of the region not shown");
    expect(message).toContain("differs from that region in too many places to list");
    expect(message.split("\n").length).toBeLessThan(50);
  });

  it("keeps the full region for a short hunk, where it is the quickest thing to copy", () => {
    const message = failure(["  step3(): void { this.log(3); }", "  step4(): void { this.logger(4); }"]);

    expect(message).toContain("service.ts:\n  step3(): void { this.log(3); }");
    expect(message).toContain("6\t  step4(): void { this.log(4); }");
    expect(message).toContain("Copy those current lines verbatim into the hunk");
  });
});
