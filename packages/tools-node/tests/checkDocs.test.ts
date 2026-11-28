/**
 * The documentation gate's pure checks: link resolution (spaces, anchors,
 * escapes, code examples). The gate runs in CI; these tests fix its rules.
 */

import { describe, expect, it } from "vitest";
import { checkLocalLink, extractLinkTargets } from "../../../scripts/check-docs.mjs";

const tracked = new Set([
  "README.md",
  "docs/ARCHITECTURE.md",
  "docs/guide with spaces.md",
]);
const texts: Record<string, string> = {
  "README.md": "# LocalHarness\n\n## Architecture\n",
  "docs/ARCHITECTURE.md": "# Architettura\n\n## Flusso\n",
  "docs/guide with spaces.md": "# Guide\n\n## Setup steps\n",
};
const readText = (file: string): string => texts[file] ?? "";

describe("check-docs link rules", () => {
  it("accepts a link with spaces wrapped in <...> when the file exists", () => {
    const targets = extractLinkTargets("[guide](<docs/guide with spaces.md>)");
    expect(targets).toEqual(["docs/guide with spaces.md"]);
    expect(checkLocalLink("README.md", targets[0]!, tracked, readText)).toBeUndefined();
  });

  it("fails a link toward an ignored or missing file", () => {
    expect(checkLocalLink("README.md", "evidence/ignored.md", tracked, readText)).toContain(
      "broken or untracked",
    );
  });

  it("fails a path that tries to leave the repository", () => {
    expect(checkLocalLink("README.md", "../outside.md", tracked, readText)).toContain(
      "escapes the repository",
    );
  });

  it("fails a nonexistent anchor", () => {
    expect(
      checkLocalLink("README.md", "docs/ARCHITECTURE.md#no-such-heading", tracked, readText),
    ).toContain("no heading anchor");
  });

  it("accepts an existing anchor", () => {
    expect(
      checkLocalLink("README.md", "docs/ARCHITECTURE.md#flusso", tracked, readText),
    ).toBeUndefined();
  });

  it("ignores example links inside code fences and inline code", () => {
    const text =
      "```\n[example](missing/inside-fence.md)\n```\nand `[example](missing/inline.md)`.";
    expect(extractLinkTargets(text)).toEqual([]);
  });
});

