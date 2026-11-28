import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keeps every mkdtemp() of this run inside one directory that teardown
    // removes — see test/tempRoot.ts.
    globalSetup: "../../test/tempRoot.ts",
    setupFiles: ["../../test/redirectTemp.ts"],
  },
});
