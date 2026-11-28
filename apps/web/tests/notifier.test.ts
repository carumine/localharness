import { createECDH, randomBytes } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile, chmod } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HostNotifier,
  type HostNotification,
  type NotificationChannel,
  NotificationRateLimiter,
  WebhookChannel,
  WebPushChannel,
} from "../src/notify/notifier.js";
import { MAX_SUBSCRIPTIONS, PushStore, PushStoreError, validateSubscription } from "../src/notify/pushStore.js";
import { decryptPushPayload, parseVapidAuthorization } from "../src/notify/webPush.js";

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A push service (or ntfy) on loopback that records every POST and answers with `status`. */
async function fakeService(status: (path: string) => number = () => 201) {
  const received: Received[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ path: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks) });
      response.writeHead(status(request.url ?? ""));
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  servers.push(server);
  return { received, origin: `http://127.0.0.1:${address.port}` };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

function browser() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    auth,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
  };
}

async function store(options: { allowHttp?: boolean } = { allowHttp: true }) {
  const directory = await mkdtemp(join(tmpdir(), "lh-push-"));
  return { directory, store: new PushStore({ directory, ...options }) };
}

describe("push store", () => {
  it("creates the VAPID key on first use, private, and reuses it", async () => {
    const { directory, store: first } = await store();
    const keys = await first.keys();
    const file = join(directory, "vapid.json");
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(directory)).mode & 0o077).toBe(0);
    }
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(keys);
    expect(await new PushStore({ directory }).keys()).toEqual(keys);
  });

  it.skipIf(process.platform === "win32")("refuses a key file other users can read", async () => {
    const { directory, store: first } = await store();
    await first.keys();
    await chmod(join(directory, "vapid.json"), 0o644);
    await expect(new PushStore({ directory }).keys()).rejects.toThrow(/chmod 600/);
  });

  it("refuses a key file whose halves do not belong together", async () => {
    const { directory } = await store();
    const keyFile = join(directory, "keys.json");
    const a = await new PushStore({ directory: join(directory, "a") }).keys();
    const b = await new PushStore({ directory: join(directory, "b") }).keys();
    await writeFile(keyFile, JSON.stringify({ publicKey: a.publicKey, privateKey: b.privateKey }), { mode: 0o600 });
    await expect(new PushStore({ directory, vapidKeyFile: keyFile }).keys()).rejects.toThrow(PushStoreError);
  });

  it("adds, deduplicates by endpoint, lists without endpoints or keys, and removes", async () => {
    const { directory, store: push } = await store();
    const device = browser();
    const added = await push.add({ endpoint: "https://push.example/a", keys: device.keys }, "iPhone · Safari app");
    await push.add({ endpoint: "https://push.example/a", keys: device.keys }, "renamed\u0007");
    await push.add({ endpoint: "https://other.example/b", keys: browser().keys }, undefined);
    const list = await push.list();
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({ id: added.id, label: "renamed", createdAt: added.createdAt, service: "push.example" });
    expect(JSON.stringify(list)).not.toContain(device.keys.auth);
    if (process.platform !== "win32") {
      expect((await stat(join(directory, "subscriptions.json"))).mode & 0o777).toBe(0o600);
    }
    expect(await push.remove(added.id)).toBe(true);
    expect(await push.remove("https://other.example/b")).toBe(true);
    expect(await push.remove("missing")).toBe(false);
    expect(await new PushStore({ directory, allowHttp: true }).list()).toEqual([]);
  });

  it("validates what a page posts, with reasons fit for the page", () => {
    const device = browser();
    const bad = (value: unknown) => {
      try {
        validateSubscription(value);
      } catch (error) {
        return { status: (error as PushStoreError).statusCode, message: (error as Error).message };
      }
      return undefined;
    };
    expect(bad({ endpoint: "http://push.example/a", keys: device.keys })).toEqual({ status: 400, message: expect.stringMatching(/https/) });
    expect(bad({ endpoint: "https://user:pw@push.example/a", keys: device.keys })?.status).toBe(400);
    expect(bad({ endpoint: "https://web.push.apple.com/a", keys: { p256dh: "AAAA", auth: device.keys.auth } })?.message).toMatch(/p256dh/);
    expect(bad({ endpoint: "https://web.push.apple.com/a", keys: { p256dh: device.keys.p256dh, auth: "AA" } })?.message).toMatch(/auth/);
    expect(bad("nothing")?.status).toBe(400);
    expect(bad({ endpoint: "https://web.push.apple.com/a", keys: device.keys })).toBeUndefined();
    expect(bad({ endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: device.keys })).toBeUndefined();
    // An endpoint is an URL the host POSTs to: only the browsers' push services.
    for (const endpoint of ["https://push.example/a", "https://192.168.1.10/a", "https://127.0.0.1/a", "https://host.example.ts.net/a", "https://web.push.apple.com:8443/a", "https://push.apple.com.evil.example/a"]) {
      expect(bad({ endpoint, keys: device.keys })?.message).toMatch(/known push service/);
    }
  });

  it("holds at most a bounded number of devices", async () => {
    const { store: push } = await store();
    for (let index = 0; index < MAX_SUBSCRIPTIONS; index += 1) {
      await push.add({ endpoint: `https://push.example/${index}`, keys: browser().keys }, `d${index}`);
    }
    await expect(push.add({ endpoint: "https://push.example/extra", keys: browser().keys }, "x")).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("Web Push channel against a fake push service", () => {
  it("POSTs an encrypted, VAPID-signed message the browser can open, with no chat text in it", async () => {
    const service = await fakeService();
    const { store: push } = await store();
    const device = browser();
    await push.add({ endpoint: `${service.origin}/push/device-1`, keys: device.keys }, "test device");
    const channel = new WebPushChannel(push, { subject: "mailto:a@example.com", log: () => undefined });

    expect(await channel.send({ kind: "approval", profile: "qwen-local" })).toEqual({ delivered: 1, failed: 0 });

    expect(service.received).toHaveLength(1);
    const [request] = service.received;
    expect(request!.path).toBe("/push/device-1");
    expect(request!.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "900",
      urgency: "high",
      topic: "approval",
    });
    const vapid = parseVapidAuthorization(String(request!.headers.authorization));
    expect(vapid?.valid).toBe(true);
    expect(vapid?.publicKey).toBe((await push.keys()).publicKey);
    expect(vapid?.claims.aud).toBe(service.origin);
    expect(vapid?.claims.sub).toBe("mailto:a@example.com");
    const payload = JSON.parse(decryptPushPayload(request!.body, device.privateKey, device.auth).toString("utf8"));
    expect(payload).toEqual({ v: 1, kind: "approval", profile: "qwen-local" });
  });

  it("drops a subscription the push service says is gone (410) and keeps the others", async () => {
    const service = await fakeService((path) => (path.endsWith("/gone") ? 410 : 201));
    const { store: push } = await store();
    await push.add({ endpoint: `${service.origin}/gone`, keys: browser().keys }, "old phone");
    await push.add({ endpoint: `${service.origin}/live`, keys: browser().keys }, "new phone");
    const lines: string[] = [];
    const channel = new WebPushChannel(push, { subject: "mailto:a@example.com", log: (line) => lines.push(line) });

    expect(await channel.send({ kind: "finished", profile: "p" })).toEqual({ delivered: 1, failed: 1 });
    expect((await push.list()).map((entry) => entry.label)).toEqual(["new phone"]);
    expect(lines.join("\n")).toMatch(/old phone.*expired/);
  });

  it("sends nothing, and needs no key, when no device is subscribed", async () => {
    const { directory, store: push } = await store();
    const channel = new WebPushChannel(push, { subject: "mailto:a@example.com" });
    expect(await channel.send({ kind: "finished", profile: "p" })).toEqual({ delivered: 0, failed: 0 });
    await expect(stat(join(directory, "vapid.json"))).rejects.toThrow();
  });
});

describe("webhook channel against a fake ntfy", () => {
  it("POSTs the minimal text with ntfy's headers", async () => {
    const service = await fakeService(() => 200);
    const channel = new WebhookChannel(`${service.origin}/localharness-topic`, { log: () => undefined });
    expect(await channel.send({ kind: "approval", profile: "qwen-local" })).toEqual({ delivered: 1, failed: 0 });
    const [request] = service.received;
    expect(request!.path).toBe("/localharness-topic");
    expect(request!.headers).toMatchObject({ title: "LocalHarness", priority: "high", tags: "question" });
    expect(request!.body.toString("utf8")).toBe("LocalHarness: approval requested (qwen-local)");
  });

  it("logs a refusal by status, without the URL's path", async () => {
    const service = await fakeService(() => 403);
    const lines: string[] = [];
    const channel = new WebhookChannel(`${service.origin}/secret-topic`, { log: (line) => lines.push(line) });
    expect(await channel.send({ kind: "finished", profile: "p" })).toEqual({ delivered: 0, failed: 1 });
    expect(lines.join("\n")).toMatch(/answered 403/);
    expect(lines.join("\n")).not.toContain("secret-topic");
  });
});

describe("rate limit", () => {
  it("allows one per kind per gap and a bounded number per window", () => {
    let now = 0;
    const limiter = new NotificationRateLimiter({ gapMs: 30_000, windowMs: 600_000, max: 3, now: () => now });
    expect(limiter.allow("finished")).toBe(true);
    expect(limiter.allow("finished")).toBe(false);
    expect(limiter.allow("approval")).toBe(true);
    now += 30_000;
    expect(limiter.allow("finished")).toBe(true);
    now += 30_000;
    expect(limiter.allow("error")).toBe(false); // three in the window already
    now += 600_000;
    expect(limiter.allow("error")).toBe(true);
  });
});

describe("host notifier", () => {
  function recorder() {
    const sent: HostNotification[] = [];
    const channel: NotificationChannel = {
      name: "recorder",
      send: async (notification) => {
        sent.push(notification);
        return { delivered: 1, failed: 0 };
      },
    };
    return { sent, channel };
  }

  it("notifies the four outcomes only while no client is active", async () => {
    const { sent, channel } = recorder();
    let idle = false;
    const notifier = new HostNotifier({
      channels: [channel],
      isIdle: () => idle,
      profile: () => "qwen-local",
      limiter: new NotificationRateLimiter({ gapMs: 0, windowMs: 1, max: 100 }),
    });
    notifier.observe({ type: "turn_done", outcome: "completed" });
    expect(sent).toEqual([]);
    idle = true;
    notifier.observe({ type: "turn_started" });
    notifier.observe({ type: "delta", text: "secret answer" });
    notifier.observe({ type: "turn_done", outcome: "completed" });
    notifier.observe({ type: "decision_requested", decision: { tool: "run_command", detail: "rm -rf secret" } });
    notifier.observe({ type: "turn_done", outcome: "stopped" });
    notifier.observe({ type: "turn_started" });
    notifier.observe({ type: "notice", level: "error", text: "boom" });
    notifier.observe({ type: "turn_done" });
    notifier.observe({ type: "turn_done", outcome: "failed" });
    await notifier.settle();
    expect(sent.map((entry) => entry.kind)).toEqual(["finished", "approval", "stopped", "error", "error"]);
    expect(JSON.stringify(sent)).not.toMatch(/secret|rm -rf|boom/);
    expect(sent.every((entry) => entry.profile === "qwen-local")).toBe(true);
  });

  it("applies the rate limit, and the page's test bypasses it and presence", async () => {
    const { sent, channel } = recorder();
    const notifier = new HostNotifier({ channels: [channel], isIdle: () => false, profile: () => "p" });
    expect(await notifier.test()).toEqual({ delivered: 1, failed: 0 });
    expect(sent.map((entry) => entry.kind)).toEqual(["test"]);

    const limited = recorder();
    const idleNotifier = new HostNotifier({ channels: [limited.channel], isIdle: () => true, profile: () => "p" });
    for (let index = 0; index < 5; index += 1) idleNotifier.observe({ type: "turn_done", outcome: "completed" });
    await idleNotifier.settle();
    expect(limited.sent).toHaveLength(1);
  });

  it("keeps going when one channel throws", async () => {
    const { sent, channel } = recorder();
    const lines: string[] = [];
    const broken: NotificationChannel = { name: "broken", send: async () => Promise.reject(new Error("down")) };
    const notifier = new HostNotifier({ channels: [broken, channel], isIdle: () => true, profile: () => "p", log: (line) => lines.push(line) });
    notifier.observe({ type: "turn_done", outcome: "completed" });
    await notifier.settle();
    expect(sent).toHaveLength(1);
    expect(lines).toEqual(["Notification via broken failed: down"]);
  });
});
