import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runGit: vi.fn(), nestedRepositories: vi.fn() }));

vi.mock("../src/git/runGit.js", () => ({ runGit: mocks.runGit }));
vi.mock("../src/git/repositories.js", () => ({
  nestedRepositories: mocks.nestedRepositories,
}));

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

  it("prefixes and round-trips both paths of a nested rename", async () => {
    mocks.nestedRepositories.mockResolvedValue(["/workspace/project"]);
    mocks.runGit.mockImplementation(async (root: string, args: readonly string[]) => {
      if (root === "/workspace") {
        return { stdout: "", stderr: "not a git repository", exitCode: 1 };
      }
      if (args.includes("--numstat")) {
        return {
          stdout: ["40\t40\t", "old.txt", "new.txt", "2\t1\tmain.ts", ""].join("\0"),
          stderr: "",
          exitCode: 0,
        };
      }
      const pathspec = args[args.length - 1] ?? "";
      return pathspec === "."
        ? { stdout: "x".repeat(33 * 1024), stderr: "", exitCode: 0 }
        : { stdout: `diff --git a/${pathspec} b/${pathspec}\n`, stderr: "", exitCode: 0 };
    });

    const raw = await gitDiffTool("/workspace").execute({ path: "project" });

    expect(raw.error).toBeUndefined();
    const message = raw.observations[0]?.message ?? "";
    expect(message).toContain("project/old.txt -> project/new.txt: +40 -40");
    expect(message).toContain("project/main.ts: +2 -1");
    const listedPaths = message.split("\n").flatMap((line) => {
      const match = /^(.*): (?:\+\d+ -\d+|binary)$/.exec(line);
      return match ? match[1]!.split(" -> ") : [];
    });
    expect(listedPaths).toHaveLength(3);
    expect(listedPaths).toEqual(
      expect.arrayContaining(["project/old.txt", "project/new.txt", "project/main.ts"]),
    );

    for (const path of listedPaths) {
      const relativePath = path.slice("project/".length);
      const fileDiff = await gitDiffTool("/workspace").execute({ path });
      expect(fileDiff.error).toBeUndefined();
      expect(fileDiff.observations[0]?.message).toBe(
        `diff --git a/${relativePath} b/${relativePath}\n`,
      );
    }
  });
});
