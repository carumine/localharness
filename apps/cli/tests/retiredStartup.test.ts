import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function start(retiredArgs: readonly string[] = []): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "lh-retired-startup-"));
  directories.push(dir);
  const config = join(dir, "config.yaml");
  await writeFile(
    config,
    [
      "mirror:",
      "  url: [not, a, url]",
      "profiles:",
      "  default:",
      "    model:",
      "      apiBase: http://127.0.0.1:9/v1",
      "    storage:",
      "      recording: off",
      "",
    ].join("\n"),
    "utf8",
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    LOCALHARNESS_CONFIG: config,
    LOCALHARNESS_WORKSPACE: dir,
    LOCALHARNESS_RECORDING: "off",
    LOCALHARNESS_MIRROR_URL: "https://hub.example",
    LOCALHARNESS_MIRROR_TOKEN_FILE: "/token",
    LOCALHARNESS_MIRROR_HOST: "host-a",
    LOCALHARNESS_MIRROR_REDACT: "on",
  };
  delete env.LOCALHARNESS_API_BASE;
  delete env.LOCALHARNESS_PROFILE;
  const child = spawn(
    process.execPath,
    [join(repo, "apps/cli/dist/main.js"), dir, "--no-record", ...retiredArgs],
    { env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  child.stdin.end("/exit\n");
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  clearTimeout(timer);
  return { code, stdout, stderr };
}

function occurrences(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

describe("retired sender startup compatibility", () => {
  it("loads mirror: and starts with one configuration warning", async () => {
    const result = await start();
    const output = `${result.stdout}${result.stderr}`;
    expect(result.code).toBe(0);
    expect(occurrences(output, /Configuration:/g)).toBe(1);
    expect(output).toMatch(/mirror/u);
    expect(occurrences(output, /Retired CLI options are ignored/g)).toBe(0);
  });

  it("starts with each retired option and emits one combined warning", async () => {
    const cases = [
      ["--mirror-to", "https://hub.example"],
      ["--mirror-token-file", "/token"],
      ["--mirror-host", "host-a"],
      ["--mirror-redact"],
      ["--no-mirror"],
    ];
    for (const args of cases) {
      const result = await start(args);
      const output = `${result.stdout}${result.stderr}`;
      expect(result.code, args.join(" ")).toBe(0);
      expect(occurrences(output, /Retired CLI options are ignored/g), args.join(" ")).toBe(1);
      expect(occurrences(output, /Configuration:/g), args.join(" ")).toBe(1);
    }
  });
});
