import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The extension host is not available under vitest: route the `vscode`
      // module to an in-process stub with the same runtime semantics.
      vscode: fileURLToPath(new URL("./src/test/vscodeStub.ts", import.meta.url)),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // Keeps every mkdtemp() and ~/.localharness write of this run inside one
    // directory that teardown removes — see test/tempRoot.ts.
    globalSetup: "../../test/tempRoot.ts",
    setupFiles: ["../../test/redirectTemp.ts"],
  },
});
