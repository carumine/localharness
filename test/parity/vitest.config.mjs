import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Adapter parity: one scenario, two real hosts, two files on disk.
 *
 * Like the contract suite, the VS Code arm needs the `vscode` module, which
 * exists only inside the Extension Host; it resolves to the extension's own
 * stub, so the extension code under test is the shipped code and only the
 * editor API stands in. Everything else is real, including the CLI child
 * process and the sockets both hosts cross.
 *
 * Serial by construction: each scenario binds a socket, spawns a process and
 * swaps HOME for the in-process host.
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
    include: ["test/parity/**/*.test.mjs"],
    pool: "forks",
    maxWorkers: 1,
    isolate: false,
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
