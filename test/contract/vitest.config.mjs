import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * The contract suite runs outside the workspaces: it drives both hosts at
 * once and must not belong to any of them.
 *
 * The VS Code arm needs the `vscode` module, which only exists inside the
 * Extension Host. It resolves to the extension's own stub — the same one its
 * unit tests use — so the extension code under test is the shipped code and
 * only the editor API is standing in.
 *
 * Scenarios are serial by construction: each one binds real sockets, spawns
 * real processes and swaps HOME for the hosts it starts.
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
    // Scoped to this directory: the live smoke is a different gate, needs a
    // real server, and must not ride along as a silent skip in this count.
    include: ["test/contract/**/*.test.mjs"],
    pool: "forks",
    maxWorkers: 1,
    isolate: false,
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
