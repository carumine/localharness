import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ startWebServer: vi.fn() }));
vi.mock("../src/host/server.js", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, startWebServer: server.startWebServer };
});

import { startWeb } from "../src/main.js";

const roots: string[] = [];

afterEach(async () => {
  server.startWebServer.mockReset();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0).reverse()) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("localharness-web workspace startup", () => {
  it("rejects a bad project before opening a listener", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-web-cli-"));
    roots.push(root);
    const file = join(root, "file.txt");
    await writeFile(file, "not a directory", "utf8");
    vi.stubEnv("LOCALHARNESS_CONFIG", join(root, "missing-config.yaml"));

    for (const [target, message] of [
      [join(root, "missing"), /does not exist/],
      [file, /not a directory/],
      [parse(root).root, /filesystem root/],
      [homedir(), /home directory/],
    ] as const) {
      await expect(startWeb(["--workspace", target, "--port", "0"])).rejects.toThrow(message);
    }
    expect(server.startWebServer).not.toHaveBeenCalled();
  });
});
