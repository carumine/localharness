import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveRemoteAuthToken } from "../src/remote/remoteAuth.js";
import { RemoteChatController } from "../src/remote/remoteChat.js";
import { RemoteHostClient, type RemoteConnection } from "../src/remote/remoteClient.js";
import { parseRemoteUrl, type RemoteTarget } from "../src/remote/remoteUrl.js";
import { FakeWebHost, until } from "./remoteFakeHost.js";

const FIRST = "first-remote-token-0123456789";
const SECOND = "second-remote-token-987654321";

function targetFor(origin: string): RemoteTarget {
  const parsed = parseRemoteUrl(origin);
  if (!parsed?.ok) throw new Error(`bad origin ${origin}`);
  return parsed.target;
}

describe("remote.authTokenFile credential selection", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-remote-auth-file-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("lets the manually stored key win without reading the file", async () => {
    const target = targetFor("https://one.example");
    const file = { url: target.origin, authTokenFile: join(root, "missing") };
    await expect(resolveRemoteAuthToken(target, file, FIRST)).resolves.toBe(FIRST);
  });

  it("does not use the file for a different setting origin", async () => {
    const fileTarget = targetFor("https://one.example");
    const otherTarget = targetFor("https://two.example");
    const file = { url: fileTarget.origin, authTokenFile: join(root, "missing") };
    await expect(resolveRemoteAuthToken(otherTarget, file, undefined)).resolves.toBeUndefined();
  });

  it("reads a new file value on each connection and never echoes a bad token", async () => {
    const target = targetFor("https://one.example");
    const path = join(root, "token");
    const file = { url: target.origin, authTokenFile: path };
    await writeFile(path, `${FIRST}\n`, { mode: 0o600 });
    await chmod(path, 0o600);
    await expect(resolveRemoteAuthToken(target, file, undefined)).resolves.toBe(FIRST);
    await writeFile(path, `${SECOND}\n`);
    await expect(resolveRemoteAuthToken(target, file, undefined)).resolves.toBe(SECOND);

    await writeFile(path, "short-secret-value");
    const failure = await resolveRemoteAuthToken(target, file, undefined).catch((error: Error) => error);
    expect(String(failure)).toContain(path);
    expect(String(failure)).toMatch(/at least 24 characters/u);
    expect(String(failure)).not.toContain("short-secret-value");
  });

  it("reports a missing or too-open file by path and rule", async () => {
    const target = targetFor("https://one.example");
    const missing = join(root, "missing");
    const file = { url: target.origin, authTokenFile: missing };
    const missingFailure = await resolveRemoteAuthToken(target, file, undefined).catch((error: Error) => error);
    expect(String(missingFailure)).toContain(missing);
    expect(String(missingFailure)).toMatch(/cannot be read/u);

    if (process.platform !== "win32") {
      const open = join(root, "open");
      await writeFile(open, FIRST, { mode: 0o644 });
      await chmod(open, 0o644);
      const openFailure = await resolveRemoteAuthToken(target, { url: target.origin, authTokenFile: open }, undefined).catch(
        (error: Error) => error,
      );
      expect(String(openFailure)).toContain(open);
      expect(String(openFailure)).toMatch(/chmod 600/u);
      expect(String(openFailure)).not.toContain(FIRST);
    }
  });
});

describe("remote client with a changing token file", () => {
  let host: FakeWebHost | undefined;
  let client: RemoteHostClient | undefined;
  let root: string | undefined;

  afterEach(async () => {
    client?.dispose();
    client = undefined;
    await host?.close();
    host = undefined;
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    root = undefined;
  });

  it("uses the new key on the next connection", async () => {
    host = new FakeWebHost();
    await host.start();
    root = await mkdtemp(join(tmpdir(), "lh-remote-auth-connection-"));
    const path = join(root, "token");
    await writeFile(path, FIRST, { mode: 0o600 });
    await chmod(path, 0o600);
    const target = targetFor(host.origin);
    const file = { url: host.origin, authTokenFile: path };
    const messages: unknown[] = [];
    const states: RemoteConnection[] = [];
    client = new RemoteHostClient({
      target,
      authToken: () => resolveRemoteAuthToken(target, file, undefined),
      onMessage: (message) => messages.push(message),
      onConnection: (state) => states.push(state),
      backoffMs: () => 10,
    });
    client.start();
    await until(() => messages.length > 0, 3_000, "first bootstrap");
    await writeFile(path, SECOND);
    client.reconnectNow();
    await until(
      () => host!.requests.filter((request) => request.path === "/api/events" && request.headers.authorization === `Bearer ${SECOND}`).length > 0,
      3_000,
      "second connection with new token",
    );
    expect(host.requests.some((request) => request.headers.authorization === `Bearer ${FIRST}`)).toBe(true);
    expect(JSON.stringify(states)).not.toContain(FIRST);
    expect(JSON.stringify(states)).not.toContain(SECOND);
  });

  it("shows the path and violated rule in chat without making a request", async () => {
    host = new FakeWebHost();
    await host.start();
    root = await mkdtemp(join(tmpdir(), "lh-remote-auth-error-"));
    const path = join(root, "missing");
    const target = targetFor(host.origin);
    const posted: Array<Record<string, unknown>> = [];
    const controller = new RemoteChatController(
      target,
      {
        post: (message) => posted.push(message as Record<string, unknown>),
        copyToClipboard: () => undefined,
        notifyWarning: () => undefined,
        confirmWarning: async () => false,
      },
      {
        authToken: () => resolveRemoteAuthToken(target, { url: host!.origin, authTokenFile: path }, undefined),
        backoffMs: () => 10,
      },
    );
    try {
      controller.handleWebviewMessage({ type: "webview_ready" });
      await until(
        () => posted.some((message) => message.type === "remote_state" && message.state === "reconnecting"),
        3_000,
        "chat auth error",
      );
      const state = posted.find((message) => message.type === "remote_state" && message.state === "reconnecting");
      expect(String(state?.text)).toContain(path);
      expect(String(state?.text)).toMatch(/cannot be read/u);
      expect(String(state?.text)).not.toContain(FIRST);
      expect(host.requests).toEqual([]);
    } finally {
      controller.dispose();
    }
  });
});
