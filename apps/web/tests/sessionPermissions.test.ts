import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSession } from "../src/host/session.js";

/*
 * Session permissions on the web host, shared by every connected device:
 * a deny written in the profile is never lifted by a session mode, and a new
 * or reopened chat or a profile switch starts again from the profile.
 */
describe("web session permissions", () => {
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

  async function start(retired = false) {
    model = createServer((request, response) => {
      response.writeHead(request.url?.endsWith("/models") ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
    });
    await new Promise<void>((resolve) => model?.listen(0, "127.0.0.1", resolve));
    const port = (model.address() as AddressInfo).port;
    root = join(tmpdir(), `localharness-web-permissions-${randomUUID()}`);
    const home = join(root, "home");
    const storage = join(root, "storage");
    const config = join(home, ".localharness", "config.yaml");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(storage, { recursive: true });
    const profile = (name: string, terminal: string) => [
      `  ${name}:`,
      "    model:",
      `      apiBase: http://127.0.0.1:${port}/v1`,
      "      model: test-model",
      ...(retired && name === "guarded" ? ["      maxOutputTokens: old"] : []),
      "    tools:",
      `      terminalPolicy: ${terminal}`,
      ...(retired && name === "guarded"
        ? [
            "    agent:",
            "      maxIdenticalCalls: old",
            "    editing:",
            "      maxReadFileChars: old",
          ]
        : []),
    ];
    const contents = [
      "defaultProfile: guarded",
      "profiles:",
      ...profile("guarded", "deny"),
      ...profile("open", "ask"),
      "",
    ].join("\n");
    await writeFile(config, contents, "utf8");
    const published: any[] = [];
    session = await WebSession.create(
      {
        workspaceRoot: storage,
        mode: "workspace",
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "guarded" },
      },
      (message) => published.push(message),
    );
    return { session, published, configPath: config, configText: contents };
  }

  it("keeps the profile's deny under allow and ask", async () => {
    const { session } = await start();
    for (const mode of ["allow", "ask"] as const) {
      expect(session.setPermissionMode(mode)).toBe(true);
      const state = session.snapshot();
      expect(state.permissionMode).toBe(mode);
      expect(state.policies.terminal).toBe("deny");
      expect(state.policies.files).toBe(mode);
    }
    expect(session.setPermissionMode("deny")).toBe(true);
    expect(session.snapshot().policies).toMatchObject({ files: "deny", terminal: "deny", mcp: "deny" });
  });

  it("returns to the profile on a new chat", async () => {
    const { session, published } = await start();
    session.setPermissionMode("allow");
    session.setSshPolicy("allow");
    expect(await session.newChat()).toBe(true);
    const state = session.snapshot();
    expect(state.permissionMode).toBe("profile");
    expect(state.sshMode).toBe("profile");
    expect(published.some((message) => message.type === "notice" && /back to the profile/.test(message.text))).toBe(true);
  });

  it("returns to the profile on a profile switch", async () => {
    const { session } = await start();
    session.setPermissionMode("allow");
    expect(await session.switchProfile("open")).toBe(true);
    const state = session.snapshot();
    expect(state.permissionMode).toBe("profile");
    expect(state.policies.terminal).toBe("ask");
  });

  it("returns to the profile when another chat is reopened, notice after the bootstrap", async () => {
    const { session, published } = await start();
    const first = session.snapshot().chatId;
    await session.newChat();
    session.setPermissionMode("allow");
    published.length = 0;
    expect(await session.resumeChat(first)).toBe(true);
    expect(session.snapshot().permissionMode).toBe("profile");
    const bootstrap = published.findIndex((message) => message.type === "bootstrap");
    const notice = published.findIndex((message) => message.type === "notice" && /back to the profile/.test(message.text));
    expect(bootstrap).toBeGreaterThanOrEqual(0);
    expect(notice).toBeGreaterThan(bootstrap);
  });

  it("declares to its clients that the profile's denies hold", async () => {
    const { session } = await start();
    expect(session.snapshot().deniesHold).toBe(true);
  });

  it("says nothing when the session already follows the profile", async () => {
    const { session, published } = await start();
    await session.newChat();
    expect(published.some((message) => message.type === "notice" && /back to the profile/.test(message.text))).toBe(false);
  });

  it("leaves retired user entries untouched when the interface changes session permissions", async () => {
    const { session, configPath, configText } = await start(true);

    expect(session.setPermissionMode("allow")).toBe(true);
    expect(session.setSshPolicy("allow")).toBe(true);

    expect(await readFile(configPath, "utf8")).toBe(configText);
  });

  it("does not write retired entries into a clean file from the interface", async () => {
    const { session, configPath, configText } = await start();

    expect(session.setPermissionMode("allow")).toBe(true);
    expect(session.setSshPolicy("allow")).toBe(true);

    const after = await readFile(configPath, "utf8");
    expect(after).toBe(configText);
    expect(after).not.toMatch(/^ {4}(agent|editing):/m);
    expect(after).not.toContain("maxOutputTokens");
  });
});
