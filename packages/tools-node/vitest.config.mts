import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Many files spawn PowerShell, Git or child Node processes. Vitest's CPU-
    // sized default can flood Windows process creation and make a sub-second
    // command miss the 5 s test timeout. Keep real parallelism, but bound it.
    maxWorkers: process.platform === "win32" ? 4 : undefined,
    // Keeps every mkdtemp() of this run inside one directory that teardown
    // removes — see test/tempRoot.ts.
    globalSetup: "../../test/tempRoot.ts",
    setupFiles: ["../../test/redirectTemp.ts"],
  },
});
