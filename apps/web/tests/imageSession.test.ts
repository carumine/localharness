import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSession } from "../src/host/session.js";
import { markAiGenerated } from "../src/images/imageService.js";

/**
 * A request to the image service, through a real session and a service that
 * answers over HTTP.
 *
 * What is pinned here is the record: a request is two transcript events and a
 * file, `succeeded` exists only next to a picture that is on disk, and the chat
 * model is not part of the exchange at any point — the model endpoint in these
 * tests answers nothing but its model list, and every request still completes.
 */

/** Signature plus IHDR: enough of a PNG for its size to be read back. */
/** Signature, IHDR, one IDAT and IEND: enough for the host to read the size and mark the file. */
function png(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(69);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer.writeUInt32BE(12, 33);
  buffer.write("IDAT", 37, "ascii");
  buffer.writeUInt32BE(0, 57);
  buffer.write("IEND", 61, "ascii");
  return buffer;
}

const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;

type Behaviour = "draw" | "fail" | "hang";

describe("a request to the image service", () => {
  const servers: Server[] = [];
  let root: string | undefined;
  let session: WebSession | undefined;

  afterEach(async () => {
    await session?.dispose();
    session = undefined;
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    root = undefined;
  });

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  async function sessionWith(options: {
    behaviour?: Behaviour;
    mode?: "chat" | "workspace";
    declareService?: boolean;
    /** Declare the image service at the chat model's own host and port. */
    sameAddress?: boolean;
  } = {}) {
    const behaviour = options.behaviour ?? "draw";
    const requests: { url: string; contentType: string; body: Buffer }[] = [];
    const service = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        if (request.url === "/sdcpp/v1/capabilities") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: [{ id: "sd-cpp-local" }] }));
          return;
        }
        requests.push({
          url: request.url ?? "",
          contentType: request.headers["content-type"] ?? "",
          body: Buffer.concat(chunks),
        });
        if (behaviour === "hang") return;
        if (behaviour === "fail") {
          response.writeHead(500, { "content-type": "text/plain" });
          response.end("CUDA out of memory in C:\\models\\secret.gguf");
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ b64_json: png(1216, 832).toString("base64") }] }));
      });
    });
    const servicePort = await listen(service);
    // The chat model: it lists itself and answers nothing else. No test below
    // would pass if a request to the image service needed it.
    const model = createServer((request, response) => {
      response.writeHead(request.url?.endsWith("/models") ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
    });
    const modelPort = await listen(model);

    root = join(tmpdir(), `localharness-web-images-${randomUUID()}`);
    const home = join(root, "home");
    const storage = join(root, "storage");
    const config = join(home, ".localharness", "config.yaml");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(storage, { recursive: true });
    await writeFile(
      config,
      [
        "defaultProfile: local",
        "profiles:",
        "  local:",
        "    model:",
        `      apiBase: http://127.0.0.1:${modelPort}/v1`,
        "      model: test-model",
        ...(options.declareService === false
          ? []
          : ["    images:", `      apiBase: http://127.0.0.1:${options.sameAddress ? modelPort : servicePort}`, "      timeoutMs: 5000"]),
        "",
      ].join("\n"),
      "utf8",
    );
    const published: any[] = [];
    session = await WebSession.create(
      {
        workspaceRoot: storage,
        mode: options.mode ?? "chat",
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" },
      },
      (message) => published.push(message),
    );
    return { session, storage, requests, published };
  }

  /** Wait for the turn the request started to end, as the page would. */
  async function done(published: any[]): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (published.some((message) => message.type === "turn_done")) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("the request never finished");
  }

  const imageEvents = (current: WebSession) =>
    current.snapshot().events.filter((event) => event.type === "image_request" || event.type === "image_result");

  it("is offered only where the profile declares the service", async () => {
    const declared = await sessionWith();
    expect(declared.session.snapshot().images).toEqual({});
    await declared.session.dispose();
    const absent = await sessionWith({ declareService: false });
    expect(absent.session.snapshot().images).toBeUndefined();
    expect(absent.session.submitImage("a cat")).toEqual({ accepted: false, reason: "no_service" });
  });

  it("is not offered over someone's project, where a file is written only by a ruled tool", async () => {
    const { session: project } = await sessionWith({ mode: "workspace" });
    expect(project.snapshot().images).toBeUndefined();
    expect(project.submitImage("a cat")).toEqual({ accepted: false, reason: "no_service" });
  });

  it("says when the service and the chat model take turns at one address", async () => {
    const apart = await sessionWith();
    expect(apart.session.snapshot().images?.shared).toBeUndefined();
    await apart.session.dispose();
    const together = await sessionWith({ sameAddress: true });
    expect(together.session.snapshot().images).toEqual({ shared: true });
  });

  it("reports the service's health with the model's own probe", async () => {
    const { session: current } = await sessionWith();
    await current.refreshCapabilities();
    expect(current.snapshot().images).toEqual({ available: true });
  });

  it("takes a picture as proof the service is up, and tells the page at once", async () => {
    // No probe has run: the session does not know whether the service answers.
    const { session: current, published } = await sessionWith();
    expect(current.snapshot().images).toEqual({});
    expect(current.submitImage("un faro")).toEqual({ accepted: true });
    await done(published);
    expect(current.snapshot().images).toEqual({ available: true });
    const told = published.filter((message) => message.type === "session_state").at(-1);
    expect(told?.state.images).toEqual({ available: true });
  });

  it("refuses words that are missing and pictures that are not pictures", async () => {
    const { session: current, requests } = await sessionWith();
    expect(current.submitImage("   ")).toEqual({ accepted: false, reason: "empty" });
    expect(current.submitImage("x".repeat(5_000))).toEqual({ accepted: false, reason: "too_long" });
    expect(current.submitImage("make it blue", ["data:image/png;base64,QUJDRA=="])).toEqual({
      accepted: false,
      reason: "unreadable_image",
    });
    // One readable picture and one that is not: refused whole, not sent as half.
    expect(current.submitImage("merge them", [dataUrl(png(64, 64)), "https://example.test/cat.png"])).toEqual({
      accepted: false,
      reason: "unreadable_image",
    });
    expect(requests).toHaveLength(0);
    expect(imageEvents(current)).toHaveLength(0);
  });

  it("records a new picture as a request, a file, and then a result", async () => {
    const { session: current, storage, requests, published } = await sessionWith();
    expect(current.submitImage("un faro al tramonto")).toEqual({ accepted: true });
    expect(current.busy).toBe(true);
    expect(current.submitImage("un'altra")).toEqual({ accepted: false, reason: "busy" });
    await done(published);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("/v1/images/generations");
    const [request, result] = imageEvents(current) as any[];
    expect(request).toMatchObject({ type: "image_request", prompt: "un faro al tramonto" });
    expect(request.images).toBeUndefined();
    expect(result).toMatchObject({
      type: "image_result",
      requestId: request.requestId,
      status: "succeeded",
      width: 1216,
      height: 832,
    });
    expect(result.path).toMatch(/^images\/[0-9T-]+-[0-9a-f]{8}\.png$/);
    // The file on disk is the service's picture with the AI-generated marking (EU AI Act, Article 50(2)).
    expect((await readFile(join(storage, result.path))).equals(markAiGenerated(png(1216, 832), "generated")!)).toBe(true);
    expect(await current.downloadableArtifact(result.path)).toBeDefined();
    expect(current.busy).toBe(false);
  });

  it("sends the pictures to edit and keeps them with the request", async () => {
    const { session: current, requests, published } = await sessionWith();
    const source = dataUrl(png(640, 480));
    expect(current.submitImage("rendila blu", [source])).toEqual({ accepted: true });
    await done(published);
    expect(requests[0]!.url).toBe("/v1/images/edits");
    expect(requests[0]!.contentType).toMatch(/^multipart\/form-data/);
    expect(requests[0]!.body.includes(png(640, 480))).toBe(true);
    expect(requests[0]!.body.toString("latin1")).toContain("640x480");
    expect((imageEvents(current)[0] as any).images).toEqual([source]);
  });

  it("works against a model that cannot see, because the model is not asked", async () => {
    const { session: current, published } = await sessionWith();
    expect(current.acceptsImages).toBe(false);
    expect(current.submitImage("rendila blu", [dataUrl(png(64, 64))])).toEqual({ accepted: true });
    await done(published);
    expect((imageEvents(current)[1] as any).status).toBe("succeeded");
  });

  it("says a failure without repeating what the service said", async () => {
    const { session: current, storage, published } = await sessionWith({ behaviour: "fail" });
    expect(current.submitImage("a cat")).toEqual({ accepted: true });
    await done(published);
    const result = imageEvents(current)[1] as any;
    expect(result.status).toBe("failed");
    expect(result.path).toBeUndefined();
    expect(result.detail).toBe("the image service did not answer with a picture");
    expect(JSON.stringify(current.snapshot().events)).not.toContain("secret.gguf");
    await expect(readFile(join(storage, "images"))).rejects.toBeDefined();
  });

  it("is stopped by Stop, and records that it was", async () => {
    const { session: current, published } = await sessionWith({ behaviour: "hang" });
    expect(current.submitImage("a cat")).toEqual({ accepted: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    current.cancel();
    await done(published);
    expect(imageEvents(current)[1]).toMatchObject({ status: "cancelled" });
    expect(current.busy).toBe(false);
  });
});
