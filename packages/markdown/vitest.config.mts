import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // The renderer builds real elements, so its tests run in a real DOM; the
    // parser and highlighter tests need none but lose nothing by having one.
    environment: "happy-dom",
    // Keeps every mkdtemp() and ~/.localharness write of this run inside one
    // directory that teardown removes — see test/tempRoot.ts.
    globalSetup: "../../test/tempRoot.ts",
    setupFiles: ["../../test/redirectTemp.ts"],
  },
});
