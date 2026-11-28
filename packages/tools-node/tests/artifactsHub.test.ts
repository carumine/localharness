/**
 * The hub half of publishing: what leaves the machine, what is retried, and
 * which address `artifact_publish` hands out when the hub takes the copy or
 * does not. No network: the transport is a fake that answers what a hub would.
 */

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArtifactObservation, type PublishedArtifact } from "@localharness/protocol";
import {
  ArtifactHubClient,
  encodeArtifactPush,
  hubOriginLabel,
  type ArtifactHubPushResult,
  type HubFetch,
  type HubFetchInit,
} from "../src/artifacts/hubClient.js";
import { readArtifactIndex, sha256Hex } from "../src/artifacts/store.js";
import { createArtifactTools } from "../src/artifacts/tools.js";
import type { RawExecution } from "@localharness/protocol";

const PAGE = "<!doctype html><html><head><title>Bench GPU</title></head><body><p>ok</p></body></html>";
const TOKEN = "0123456789abcdef0123456789abcdef";

const artifact: PublishedArtifact = {
  id: "0123456789ab",
  name: "bench-gpu",
  title: "Bench GPU",
  kind: "html",
  version: 2,
  file: "2026-11-24/bench-gpu-0123456789ab.html",
  publishedAt: "2026-11-24T10:00:00.000Z",
  sizeBytes: Buffer.byteLength(PAGE),
  url: "http://192.0.2.10:8087/2026-11-24/bench-gpu-0123456789ab.html",
};

interface Reply {
  status: number;
  body?: string;
}

/** A transport that answers from a list, repeating the last entry forever. */
function fakeFetch(replies: Reply[], errorAfter = Number.POSITIVE_INFINITY) {
  const calls: { url: string; init: HubFetchInit }[] = [];
  const fetchImpl: HubFetch = async (url, init) => {
    calls.push({ url, init });
    if (calls.length > errorAfter || replies.length === 0) {
      throw new Error("connect ECONNREFUSED 192.0.2.20:443");
    }
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    return { status: reply.status, text: async () => reply.body ?? "" };
  };
  return { calls, fetchImpl };
}

function client(fetchImpl: HubFetch, extra: { retries?: number; backoffMs?: number[] } = {}) {
  return new ArtifactHubClient({
    url: "https://chat.example.org/api/published",
    token: TOKEN,
    origin: "workstation",
    fetchImpl,
    timeoutMs: 1_000,
    retries: 0,
    ...extra,
  });
}

describe("the push body", () => {
  it("carries the publish, the bytes and the hash, and no address of this machine", () => {
    const push = encodeArtifactPush(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)), "workstation");
    expect(push.schemaVersion).toBe(1);
    expect(push.origin).toBe("workstation");
    expect(push.artifact).toEqual({ ...artifact, url: undefined });
    expect(push.sha256).toBe(sha256Hex(Buffer.from(PAGE)));
    expect(Buffer.from(push.contentBase64, "base64").toString("utf8")).toBe(PAGE);
    // The hub parses what the client writes, with the hub's own strict reader.
    expect(JSON.parse(JSON.stringify(push))).toMatchObject({ schemaVersion: 1 });
  });
});

describe("the origin label", () => {
  it("cuts a host name to what the push accepts, and drops one with nothing left", () => {
    expect(hubOriginLabel("workstation")).toBe("workstation");
    expect(hubOriginLabel("Marco's MacBook Pro.local")).toBe("MarcosMacBookPro.local");
    expect(hubOriginLabel("_leading-underscore")).toBe("leading-underscore");
    expect(hubOriginLabel("x".repeat(70))).toHaveLength(60);
    expect(hubOriginLabel("'!?'")).toBeUndefined();
    expect(hubOriginLabel("")).toBeUndefined();
  });

  it("is applied to the name the client is given, so an awkward host name still pushes", async () => {
    const { calls, fetchImpl } = fakeFetch([{ status: 201, body: "{}" }]);
    const awkward = new ArtifactHubClient({
      url: "https://chat.example.org/api/published",
      token: TOKEN,
      origin: "Marco's MacBook Pro",
      fetchImpl,
    });
    await awkward.pushOnce(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)));
    expect(JSON.parse(calls[0]!.init.body).origin).toBe("MarcosMacBookPro");
  });
});

describe("ArtifactHubClient", () => {
  it("posts to the hub's route with the bearer token and reports the address", async () => {
    const { calls, fetchImpl } = fakeFetch([
      { status: 200, body: JSON.stringify({ ok: true, url: "https://chat.example.org/a/x.html" }) },
    ]);
    const result = await client(fetchImpl).push(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)));
    expect(result).toEqual({ status: "published", url: "https://chat.example.org/a/x.html" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://chat.example.org/api/published");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.init.headers["content-type"]).toBe("application/json");
  });

  it("reads a second delivery of the same id as a duplicate, not an error", async () => {
    const { fetchImpl } = fakeFetch([{ status: 200, body: JSON.stringify({ ok: true, duplicate: true }) }]);
    const result = await client(fetchImpl).push(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)));
    expect(result.status).toBe("duplicate");
  });

  it("stops pushing once the hub refuses the token", async () => {
    const { calls, fetchImpl } = fakeFetch([{ status: 401, body: JSON.stringify({ error: "bad token" }) }]);
    const hub = client(fetchImpl);
    const first = await hub.push(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)));
    expect(first.status).toBe("unauthorized");
    expect(hub.refusedByHub).toBe(true);
    const second = await hub.push(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)));
    expect(second.status).toBe("unauthorized");
    expect(calls).toHaveLength(1);
  });

  it("refuses a body the hub rejects without retrying it", async () => {
    for (const status of [400, 409, 413, 507]) {
      const { calls, fetchImpl } = fakeFetch([
        { status, body: JSON.stringify({ code: "PUSH_TOO_LARGE", message: "no room" }) },
      ]);
      const result = await client(fetchImpl).push(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)));
      expect(result).toMatchObject({ status: "rejected", code: "PUSH_TOO_LARGE", message: "no room" });
      expect(calls).toHaveLength(1);
    }
  });

  it("retries a hub that does not answer, then says it is unreachable", async () => {
    const { calls, fetchImpl } = fakeFetch([], Number.POSITIVE_INFINITY);
    const result = await client(fetchImpl, { retries: 2, backoffMs: [1, 1] }).push(
      artifact,
      Buffer.from(PAGE),
      sha256Hex(Buffer.from(PAGE)),
    );
    expect(result.status).toBe("unreachable");
    expect(calls).toHaveLength(3);
  });

  it("retries a 5xx and keeps a 507 as a refusal", async () => {
    const failing = fakeFetch([{ status: 502, body: "" }, { status: 200, body: JSON.stringify({ ok: true }) }]);
    expect(
      (
        await client(failing.fetchImpl, { retries: 1, backoffMs: [1] }).push(
          artifact,
          Buffer.from(PAGE),
          sha256Hex(Buffer.from(PAGE)),
        )
      ).status,
    ).toBe("published");
    expect(failing.calls).toHaveLength(2);

    const full = fakeFetch([{ status: 507, body: JSON.stringify({ message: "the hub is full" }) }]);
    const result = await client(full.fetchImpl, { retries: 2 }).push(
      artifact,
      Buffer.from(PAGE),
      sha256Hex(Buffer.from(PAGE)),
    );
    expect(result).toMatchObject({ status: "rejected", message: "the hub is full" });
    expect(full.calls).toHaveLength(1);
  });

  it("never throws out of a detached push, and reports the outcome", async () => {
    const seen: ArtifactHubPushResult[] = [];
    const { fetchImpl } = fakeFetch([], Number.POSITIVE_INFINITY);
    const hub = new ArtifactHubClient({
      url: "https://chat.example.org/api/published",
      token: TOKEN,
      fetchImpl,
      timeoutMs: 1_000,
      retries: 0,
      onResult: (_artifact, result) => seen.push(result),
    });
    expect(hub.pushDetached(artifact, Buffer.from(PAGE), sha256Hex(Buffer.from(PAGE)))).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.status).toBe("unreachable");
  });
});

/* ─────────────────────────── the tool with a hub ─────────────────────────── */

function dirs(): { workspace: string; artifacts: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "artifacts-hub-")));
  const workspace = join(root, "ws");
  const artifacts = join(root, "store");
  mkdirSync(workspace);
  return { workspace, artifacts };
}

function published(raw: RawExecution) {
  const line = raw.observations.find((o) => o.source === "system")?.message ?? "";
  return parseArtifactObservation(line);
}

describe("artifact_publish with a hub", () => {
  it("gives the hub's address and starts no local server", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "report.html"), PAGE);
    const pushed: string[] = [];
    let serverAsked = 0;
    const [tool] = createArtifactTools({
      workspaceRoot: workspace,
      directory: artifacts,
      serverUrl: () => {
        serverAsked += 1;
        return Promise.resolve("http://127.0.0.1:8087");
      },
      hub: {
        publicBaseUrl: "https://chat.example.org/a",
        push: async (a) => {
          pushed.push(a.file);
          return { status: "published" };
        },
      },
    });
    const raw = await tool!.execute({ path: "report.html" });
    const record = published(raw);
    expect(record!.url).toBe(`https://chat.example.org/a/${record!.file.split("/").map(encodeURIComponent).join("/")}`);
    expect(pushed).toHaveLength(1);
    expect(serverAsked).toBe(0);
    expect(raw.observations.map((o) => o.message).join("\n")).toContain(`open ${record!.url}`);
    expect((await tool!.verify({ path: "report.html" }, raw)).status).toBe("success");
  });

  it("writes the copy and the index even when the hub does not take it, and gives no address", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "report.html"), PAGE);
    const [tool] = createArtifactTools({
      workspaceRoot: workspace,
      directory: artifacts,
      hub: {
        publicBaseUrl: "https://chat.example.org/a",
        push: async () => ({ status: "unreachable", message: "connect ECONNREFUSED" }),
      },
    });
    const raw = await tool!.execute({ path: "report.html" });
    const record = published(raw);
    expect(record).toBeDefined();
    expect(record!.url).toBeUndefined();
    const text = raw.observations.map((o) => o.message).join("\n");
    expect(text).toContain("the artifact hub did not take the copy");
    expect(text).toContain("retried in the background");
    expect(text).not.toContain("open http");
    const index = await readArtifactIndex(artifacts);
    expect(index.artifacts).toHaveLength(1);
    expect((await tool!.verify({ path: "report.html" }, raw)).status).toBe("success");
  });

  it("treats a duplicate as a copy the hub has, so the address stands", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "report.html"), PAGE);
    const [tool] = createArtifactTools({
      workspaceRoot: workspace,
      directory: artifacts,
      hub: { publicBaseUrl: "https://chat.example.org/a", push: async () => ({ status: "duplicate" }) },
    });
    const raw = await tool!.execute({ path: "report.html" });
    expect(published(raw)!.url).toContain("https://chat.example.org/a/");
  });

  it("sends the bytes the store holds, with the hash the index records", async () => {
    const { workspace, artifacts } = dirs();
    writeFileSync(join(workspace, "report.html"), PAGE);
    const sent: { bytes: Buffer; sha256: string }[] = [];
    const [tool] = createArtifactTools({
      workspaceRoot: workspace,
      directory: artifacts,
      hub: {
        publicBaseUrl: "https://chat.example.org/a",
        push: async (_a, content, sha256) => {
          sent.push({ bytes: Buffer.from(content), sha256 });
          return { status: "published" };
        },
      },
    });
    await tool!.execute({ path: "report.html" });
    const index = await readArtifactIndex(artifacts);
    expect(sent[0]!.bytes.toString("utf8")).toBe(PAGE);
    expect(sent[0]!.sha256).toBe(index.artifacts[0]!.sha256);
  });
});
