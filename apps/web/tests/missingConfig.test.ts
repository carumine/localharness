import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSession } from "../src/host/session.js";

/*
 * Without ~/.localharness/config.yaml the built-in defaults run, and the
 * snapshot carries the path the file was looked for at, so the page can say
 * where to write it instead of showing only "offline".
 */
describe("web session without a configuration file", () => {
  let root: string | undefined;
  let session: WebSession | undefined;
  let model: Server | undefined;

  afterEach(async () => {
    await session?.dispose();
    session = undefined;
    if (model) {
      model.closeAllConnections();
      await new Promise<void>((resolve) => model?.close(() => resolve()));
      model = undefined;
    }
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    root = undefined;
  });

  async function start(withFile: boolean) {
    model = createServer((request, response) => {
      response.writeHead(request.url?.endsWith("/models") ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
    });
    await new Promise<void>((resolve) => model?.listen(0, "127.0.0.1", resolve));
    const apiBase = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    root = join(tmpdir(), `localharness-web-noconfig-${randomUUID()}`);
    const home = join(root, "home");
    const storage = join(root, "storage");
    const config = join(home, ".localharness", "config.yaml");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(storage, { recursive: true });
    if (withFile) {
      await writeFile(
        config,
        ["defaultProfile: local", "profiles:", "  local:", "    model:", `      apiBase: ${apiBase}`, ""].join("\n"),
        "utf8",
      );
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALHARNESS_CONFIG: config,
      LOCALHARNESS_API_BASE: apiBase,
    };
    delete env.LOCALHARNESS_PROFILE;
    session = await WebSession.create({ workspaceRoot: storage, mode: "workspace", env }, () => undefined);
    return { session, config };
  }

  it("says where the file was looked for", async () => {
    const { session, config } = await start(false);
    expect(session.snapshot().missingConfig).toBe(config);
  });

  it("says nothing when the file exists", async () => {
    const { session } = await start(true);
    expect(session.snapshot().missingConfig).toBeUndefined();
  });
});
