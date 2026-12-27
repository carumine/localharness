import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runGit: vi.fn() }));

vi.mock("../src/git/runGit.js", () => ({ runGit: mocks.runGit }));

import { gitDiffTool } from "../src/git/tools.js";

describe("git_diff numstat fallback", () => {
  it("keeps the bounded text when numstat fails", async () => {
    const diff = `diff --git a/a.txt b/a.txt\n${"x".repeat(33 * 1024)}\n`;
    mocks.runGit.mockImplementation(async (_root: string, args: readonly string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "", stderr: "numstat unavailable", exitCode: 1 };
      }
      return { stdout: diff, stderr: "", exitCode: 0 };
    });

    const raw = await gitDiffTool("/workspace").execute({});

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message).toBe(diff);
    expect(mocks.runGit).toHaveBeenCalledTimes(2);
  });
});
