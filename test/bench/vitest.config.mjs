import { defineConfig } from "vitest/config";

/**
 * Direct tests of the Tree-sitter benchmark (KAT-TS-01). Like the contract
 * suite they run outside the workspaces: the benchmark is repository
 * tooling, not product code of any package.
 *
 * Prerequisite: `npm run build -w @localharness/syntax-tree`, because the
 * quick-run contract test drives the real controller/worker pair against
 * the built package.
 */
export default defineConfig({
  test: {
    include: ["test/bench/**/*.test.mjs"],
    pool: "forks",
    maxWorkers: 1,
    isolate: false,
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 240_000,
  },
});
