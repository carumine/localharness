import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed.catch(() => undefined);
      }
    }),
  );
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function start(retiredArgs: readonly string[]): Promise<{
  child: ChildProcess;
  output: { stdout: string; stderr: string };
  sentinel: string;
  sentinelContents: string;
}> {
  const dir = await mkdtemp(join(process.cwd(), ".retired-web-startup-"));
  directories.push(dir);
  const home = join(dir, "home");
  const config = join(home, ".localharness", "config.yaml");
  await mkdir(dirname(config), { recursive: true });
  await writeFile(
    config,
    [
      "webHost:",
      "  mirror:",
      "    tokenFile: [not, a, path]",
      "defaultProfile: local",
      "profiles:",
      "  local:",
      "    model:",
      "      apiBase: http://127.0.0.1:1/v1",
      "      model: test-model",
      "",
    ].join("\n"),
    "utf8",
  );
  const sentinelDirectory = join(home, ".localharness", "web-mirror");
  await mkdir(sentinelDirectory, { recursive: true });
  const sentinel = join(sentinelDirectory, "saved.jsonl");
  const sentinelContents = "saved copy sentinel\n";
  await writeFile(sentinel, sentinelContents, "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALHARNESS_CONFIG: config,
    LOCALHARNESS_WORKSPACE: dir,
    LOCALHARNESS_RECORDING: "off",
  };
  delete env.LOCALHARNESS_API_BASE;
  delete env.LOCALHARNESS_PROFILE;
  for (const key of Object.keys(env)) {
    if (key.startsWith("LOCALHARNESS_MIRROR_")) delete env[key];
  }

  const child = spawn(
    process.execPath,
    [
      join(repo, "apps/web/dist/main.js"),
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      ...retiredArgs,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(child);
  const output = { stdout: "", stderr: "" };
  child.stdout!.on("data", (chunk: Buffer) => {
    output.stdout += chunk.toString("utf8");
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    output.stderr += chunk.toString("utf8");
  });
  return { child, output, sentinel, sentinelContents };
}

async function waitForReady(child: ChildProcess, output: { stdout: string; stderr: string }): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!output.stdout.includes("LocalHarness Web is ready.")) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`web host exited before ready: ${output.stdout}${output.stderr}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`web host did not become ready: ${output.stdout}${output.stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("retired receiver startup compatibility", () => {
  it("starts with retired options, serves the page and leaves saved copies untouched", async () => {
    const retiredArgs = [
      "--mirror-token-file",
      "/does/not/exist",
      "--mirror-retention-days",
      "not-a-number",
      "--mirror-max-mb=8",
    ];
    const { child, output, sentinel, sentinelContents } = await start(retiredArgs);
    try {
      await waitForReady(child, output);
      expect(output.stderr.match(/Retired CLI options are ignored/g)).toHaveLength(1);
      for (const option of ["--mirror-token-file", "--mirror-retention-days", "--mirror-max-mb"]) {
        expect(output.stderr).toContain(option);
      }

      const origin = /Open (http:\/\/[^\s]+)/.exec(output.stdout)![1]!;
      const page = await fetch(origin);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).not.toContain("otherDevices");
      expect(html).not.toContain("Other devices");
      expect(html.toLowerCase()).not.toContain("altri dispositivi");
      expect(await readFile(sentinel, "utf8")).toBe(sentinelContents);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        await closed;
      }
    }
  }, 30_000);
});
