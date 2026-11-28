import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * The live smoke runs the same VS Code composition as the contract suite — so
 * it needs the same `vscode` stub — but against a real model on a real server.
 * Turns take as long as a model takes; the timeouts here are minutes, not
 * seconds, and everything is serial because one GPU answers one turn at a time.
 */
export default defineConfig({
  resolve: {
    alias: {
      vscode: fileURLToPath(
        new URL("../../apps/vscode-extension/src/test/vscodeStub.ts", import.meta.url),
      ),
    },
  },
  test: {
    // Scoped to this directory: the contract suite is a different gate and
    // must not be dragged in — nor charged to a GPU it does not need.
    include: ["test/live-smoke/**/*.test.mjs"],
    pool: "forks",
    maxWorkers: 1,
    isolate: false,
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 300_000,
  },
});
