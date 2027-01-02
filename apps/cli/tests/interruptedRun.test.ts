import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { say } from "../../../test/fake-provider/scripts.mjs";
import { createEnvironment, writeConfig } from "../../../test/contract/harness/environment.mjs";

const CLI_ENTRY = fileURLToPath(new URL("../dist/main.js", import.meta.url));

it("localharness run exits nonzero when empty answers interrupt the turn", async () => {
  const environment = await createEnvironment({ id: "interrupted-run" });
  const provider = await startFakeProvider({
    model: "fake-model",
    turns: [say(""), say(""), say(""), say("")],
  });
  try {
    await writeConfig(environment, [
      { name: "alpha", apiBase: provider.apiBase, model: "fake-model" },
    ]);
    const prompt = join(environment.workspace, "prompt.txt");
    await writeFile(prompt, "start", "utf8");
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, "run", "--input", prompt, "--format", "jsonl", "--profile", "alpha"],
      {
        cwd: environment.workspace,
        env: { ...environment.env, LOCALHARNESS_API_BASE: provider.apiBase },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });

    expect(code).not.toBeNull();
    expect(code).not.toBe(0);
    const events = stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toContainEqual(expect.objectContaining({
      type: "run_finished",
      reason: "interrupted",
      exitCode: code,
    }));
  } finally {
    await provider.close();
    await environment.cleanup();
  }
}, 30_000);
