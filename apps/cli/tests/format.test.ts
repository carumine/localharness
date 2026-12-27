import { afterEach, describe, expect, it } from "vitest";
import { colourEnabled, describeArguments, humanBytes, paint } from "../src/terminal/format.js";

const original = { ...process.env };
afterEach(() => {
  process.env.NO_COLOR = original.NO_COLOR;
  process.env.FORCE_COLOR = original.FORCE_COLOR;
  if (original.NO_COLOR === undefined) delete process.env.NO_COLOR;
  if (original.FORCE_COLOR === undefined) delete process.env.FORCE_COLOR;
});

describe("colour on a TTY only", () => {
  it("emits no escapes when the stream is not a terminal", () => {
    // This is the contract with scripts: in a pipe, in a redirect and in CI
    // the output must stay identical to what it was before colour existed.
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    expect(colourEnabled({ isTTY: false })).toBe(false);
    expect(paint("succeeded", "green", { isTTY: false })).toBe("succeeded");
  });

  it("emits escapes on a terminal", () => {
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    expect(colourEnabled({ isTTY: true })).toBe(true);
    expect(paint("succeeded", "green", { isTTY: true })).toContain("succeeded");
    expect(paint("succeeded", "green", { isTTY: true })).not.toBe("succeeded");
  });

  it("NO_COLOR wins over the terminal", () => {
    process.env.NO_COLOR = "1";
    expect(colourEnabled({ isTTY: true })).toBe(false);
  });

  it("FORCE_COLOR wins over the pipe", () => {
    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = "1";
    expect(colourEnabled({ isTTY: false })).toBe(true);
  });
});

describe("readable arguments instead of the whole JSON", () => {
  it("names the file a single-file edit touches, never its content", () => {
    const content = "export const RETRIES = 5;\n";
    const written = describeArguments("write_file", { path: "src/config.ts", content });
    expect(written).toBe(`src/config.ts, ${content.length} characters`);
    expect(written).not.toContain("RETRIES");

    const edit = { path: "src/config.ts", old_string: "RETRIES = 3", new_string: "RETRIES = 5" };
    expect(describeArguments("edit_file", edit)).toBe("src/config.ts");
    expect(describeArguments("edit_file", { ...edit, replace_all: true })).toBe(
      "src/config.ts, every occurrence",
    );
  });

  it("tells a literal search apart from a regex one", () => {
    expect(describeArguments("search_text", { query: "ORDER_TIMEOUT" })).toBe('"ORDER_TIMEOUT"');
    expect(describeArguments("search_text", { query: "a.+b", regex: true })).toBe("/a.+b/ (regex)");
  });

  it("shows the line range when there is one", () => {
    expect(describeArguments("read_file", { path: "src/a.ts" })).toBe("src/a.ts");
    expect(describeArguments("read_file", { path: "src/a.ts", start_line: 10, end_line: 40 }))
      .toBe("src/a.ts:10-40");
  });

  it("degrades readably on a tool it does not know", () => {
    // A tool added tomorrow must produce neither an empty line nor a wall.
    const rendered = describeArguments("tool_ignoto", { alpha: "x".repeat(400) });
    expect(rendered.length).toBeLessThanOrEqual(121);
    expect(rendered).toContain("alpha");
  });

  it("uses the generic argument shape for retired tool names", () => {
    expect(describeArguments("git_status", { path: "src" })).toBe('{"path":"src"}');
    expect(describeArguments("get_dependencies", { file: "src/a.ts" })).toBe(
      '{"file":"src/a.ts"}',
    );
  });

  it("truncates long values instead of dumping them", () => {
    const rendered = describeArguments("run_command", {
      command: `echo ${"a".repeat(200)}`,
    });
    expect(rendered.length).toBeLessThan(70);
    expect(rendered.endsWith("…")).toBe(true);
  });
});

describe("cost in bytes", () => {
  it("scales the units and uses a decimal separator", () => {
    expect(humanBytes(812)).toBe("812 B");
    expect(humanBytes(3789)).toBe("3,7 KB");
    expect(humanBytes(1_258_291)).toBe("1,2 MB");
  });

  it("does not invent a number when the datum is missing", () => {
    expect(humanBytes(Number.NaN)).toBe("?");
  });
});
