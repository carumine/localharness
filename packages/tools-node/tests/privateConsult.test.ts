/**
 * consult_expert in the private (abstract) mode: the contract of the tool
 * itself. A fake transport stands in for the Anthropic API: nothing here
 * reaches the network.
 *
 * What is pinned: the schema has the fixed form and nothing else; the bytes
 * the user approves are the bytes the transport receives; the audit record is
 * on disk before the transport is called and nothing is sent without it; a
 * refused preview sends nothing; placeholders come back as names; a blocked
 * question goes back to the model, at most twice in a row.
 */

import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { defaultPrivacy, validateConfig, type ConsultConfig, type PrivacyConfig } from "@localharness/core";
import { createConsultAudit, type ConsultAudit } from "../src/consult/audit.js";
import {
  formatConsultPreview,
  privateConsultTool,
  sha256Text,
  type ConsultPreview,
  type ConsultTransport,
} from "../src/consult/private.js";
import { keyId, type StorageKeys } from "../src/storage/keyring.js";
import { encryptedCodec } from "../src/storage/lineCipher.js";

const config = validateConfig({
  consult: { mode: "abstract", apiKeyEnv: "TEST_CONSULT_KEY", retention: "30 days (test)" },
}).consult as ConsultConfig;

interface Harness {
  previews: ConsultPreview[];
  sent: Array<{ body: string; sha256: string; auditAtSend: string }>;
  auditPath: string;
  audit: ConsultAudit;
}

let workspace: string;
let home: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "lh-private-ws-"));
  home = await mkdtemp(join(tmpdir(), "lh-private-home-"));
  await mkdir(join(workspace, "src", "main", "java", "com", "zorvex", "ledger"), { recursive: true });
  await writeFile(join(workspace, "src", "main", "java", "com", "zorvex", "ledger", "QuillardReconciler.java"), "class X {}\n");
});

function harness(
  options: {
    privacy?: PrivacyConfig;
    approve?: boolean;
    transport?: ConsultTransport;
    hasKey?: boolean;
    recording?: boolean;
    audit?: ConsultAudit;
    answer?: string;
  } = {},
) {
  const state: Harness = {
    previews: [],
    sent: [],
    auditPath: join(home, "audit", "consult.jsonl"),
    audit: options.audit ?? createConsultAudit({ path: join(home, "audit", "consult.jsonl") }),
  };
  const transport: ConsultTransport =
    options.transport ??
    (async (request) => {
      const auditAtSend = await readFile(state.auditPath, "utf8").catch(() => "");
      state.sent.push({ body: request.body, sha256: request.sha256, auditAtSend });
      return { text: options.answer ?? "Use <IDENT_1> as the boundary.", stopReason: "end_turn", model: "claude-opus-5-5", usage: { inputTokens: 10, outputTokens: 5 } };
    });
  const tool = privateConsultTool(workspace, config, {
    privacy: options.privacy ?? defaultPrivacy("internal"),
    approve: async (preview) => {
      state.previews.push(preview);
      return { approved: options.approve ?? true, surface: "test" };
    },
    transport,
    audit: state.audit,
    hasKey: () => options.hasKey ?? true,
    profile: "work",
    recording: () => options.recording ?? false,
  });
  return { tool, state };
}

const auditRecords = async (path: string) =>
  (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

describe("schema", () => {
  it("is the fixed form: no context, no paths, nothing else", () => {
    const { tool } = harness();
    const parameters = tool.spec.parameters as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    expect(Object.keys(parameters.properties)).toEqual(["problem", "constraints", "alternatives", "question"]);
    expect(parameters.required).toEqual(["problem", "question"]);
    expect(parameters.additionalProperties).toBe(false);
    expect(tool.spec.category).toBe("network");
  });

  it("refuses a context or paths argument instead of dropping it", async () => {
    const { tool, state } = harness();
    for (const extra of [{ context: "x" }, { paths: ["a.ts"] }]) {
      const raw = await tool.execute({ problem: "p", question: "q", ...extra });
      expect(raw.error?.code).toBe("INVALID_ARGS");
    }
    expect(state.previews).toHaveLength(0);
    expect(state.sent).toHaveLength(0);
  });
});

describe("preview and send", () => {
  it("sends exactly the approved bytes, with the hash the user saw", async () => {
    const { tool, state } = harness();
    const raw = await tool.execute({
      problem: "The QuillardReconciler of a payments system double-counts refunds under retries.",
      constraints: "Java 21, Spring Boot 3, Kafka.",
      question: "Where should idempotency be enforced?",
    });
    expect(raw.error).toBeUndefined();
    expect(state.previews).toHaveLength(1);
    expect(state.sent).toHaveLength(1);
    const [preview] = state.previews;
    const [sent] = state.sent;
    expect(sent!.body).toBe(preview!.body);
    expect(sent!.sha256).toBe(preview!.sha256);
    expect(sha256Text(sent!.body)).toBe(preview!.sha256);
    expect(preview!.bytes).toBe(Buffer.byteLength(sent!.body, "utf8"));
    // The workspace's class name was masked; the answer has it back.
    expect(sent!.body).not.toContain("Quillard");
    expect(preview!.text).toContain("<IDENT_1>");
    expect(raw.observations[0]!.message).toContain("Use QuillardReconciler as the boundary.");
    // One request: no tools, no files, the fixed system prompt.
    const body = JSON.parse(sent!.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "system"]);
    expect(body.model).toBe("claude-opus-5-5");
  });

  it("shows recipient, retention, hash and the whole body in the preview text", async () => {
    const { tool, state } = harness();
    await tool.execute({ problem: "A saga loses a compensation when a broker restarts.", question: "Outbox or two-phase commit?" });
    const text = formatConsultPreview(state.previews[0]!);
    expect(text).toContain("api.anthropic.com/v1/messages");
    expect(text).toContain("30 days (test)");
    expect(text).toContain(state.previews[0]!.sha256);
    expect(text).toContain(state.previews[0]!.body);
    expect(text).toContain("data class: internal");
  });

  it("sends nothing when the user does not approve", async () => {
    const { tool, state } = harness({ approve: false });
    const raw = await tool.execute({ problem: "A cache stampede at midnight.", question: "Which lock?" });
    expect(raw.error?.code).toBe("CONSULT_DECLINED");
    expect(state.sent).toHaveLength(0);
    const records = await auditRecords(state.auditPath);
    expect(records).toMatchObject([{ phase: "request", approved: false, sent: false }]);
  });

  it("asks nothing and sends nothing without the key variable", async () => {
    const { tool, state } = harness({ hasKey: false });
    const raw = await tool.execute({ problem: "p", question: "q" });
    expect(raw.error?.code).toBe("CONSULT_NO_KEY");
    expect(raw.error?.message).toContain("TEST_CONSULT_KEY");
    expect(state.previews).toHaveLength(0);
  });

  it("stops at consult.maxCalls", async () => {
    const { tool } = harness();
    for (let i = 0; i < config.maxCalls; i += 1) {
      expect((await tool.execute({ problem: `p${i} about caching`, question: "q?" })).error).toBeUndefined();
    }
    expect((await tool.execute({ problem: "one more", question: "q?" })).error?.code).toBe("CONSULT_LIMIT");
  });
});

describe("blocked questions", () => {
  it("returns the reasons to the model, sends nothing, and gives up after two rewrites", async () => {
    const { tool, state } = harness({ privacy: { ...defaultPrivacy("client"), blockedTerms: ["Halcyon"] } });
    const leaky = { problem: "Halcyon wants the QuillardReconciler faster.", question: "How?" };
    for (let round = 1; round <= 3; round += 1) {
      const raw = await tool.execute(leaky);
      expect(raw.error?.code).toBe("CONSULT_BLOCKED");
      expect(raw.error?.message).toContain(`round ${round} of 3`);
    }
    expect((await tool.execute(leaky)).error?.message).toContain("blocked 3 questions in a row");
    expect(state.previews).toHaveLength(0);
    expect(state.sent).toHaveLength(0);
  });

  it("blocks code even when the profile masks", async () => {
    const { tool, state } = harness();
    const raw = await tool.execute({ problem: "```java\nint x = load();\n```", question: "why?" });
    expect(raw.error?.code).toBe("CONSULT_BLOCKED");
    expect(raw.error?.message).toContain("code");
    expect(state.sent).toHaveLength(0);
  });
});

describe("audit", () => {
  it("is on disk, 0600, before the request leaves, and records the outcome after", async () => {
    const { tool, state } = harness();
    await tool.execute({ problem: "Retries amplify load during an outage.", question: "Backoff or a circuit breaker?" });
    expect(state.sent).toHaveLength(1);
    // What the transport could already read when it was called:
    const before = state.sent[0]!.auditAtSend.trim().split("\n").map((line) => JSON.parse(line));
    expect(before).toMatchObject([{ phase: "request", approved: true, sha256: state.previews[0]!.sha256, dataClass: "internal", profile: "work", surface: "test" }]);
    const records = await auditRecords(state.auditPath);
    expect(records.map((record) => record.phase)).toEqual(["request", "outcome"]);
    expect(records[1]).toMatchObject({ outcome: "answered", id: records[0]!.id, responseSha256: expect.any(String) });
    expect(records[0]!.body).toBeUndefined();
    if (process.platform !== "win32") expect((await stat(state.auditPath)).mode & 0o777).toBe(0o600);
  });

  it("keeps the text only when the chat is recorded", async () => {
    const { tool, state } = harness({ recording: true });
    await tool.execute({ problem: "Two writers race on one row.", question: "Optimistic or pessimistic locking?" });
    const records = await auditRecords(state.auditPath);
    expect(records[0]!.body).toBe(state.previews[0]!.body);
  });

  it("sends nothing when the record cannot be written", async () => {
    const broken: ConsultAudit = { path: "/nowhere", append: async () => Promise.reject(new Error("disk full")) };
    const { tool, state } = harness({ audit: broken });
    const raw = await tool.execute({ problem: "p about queues", question: "q?" });
    expect(raw.error?.code).toBe("CONSULT_AUDIT");
    expect(state.sent).toHaveLength(0);
  });

  it("records a failed send", async () => {
    const { tool, state } = harness({ transport: async () => Promise.reject(new Error("HTTP 529 overloaded")) });
    const raw = await tool.execute({ problem: "p about queues", question: "q?" });
    expect(raw.error?.code).toBe("CONSULT_FAILED");
    const records = await auditRecords(state.auditPath);
    expect(records).toMatchObject([{ phase: "request" }, { phase: "outcome", outcome: "failed", error: "HTTP 529 overloaded" }]);
  });

  const keySet = (): StorageKeys => {
    const key = randomBytes(32);
    return { active: keyId(key), byKid: new Map([[keyId(key), key]]) };
  };
  const decodeAll = async (path: string, keys: StorageKeys) => {
    const decode = encryptedCodec(keys, "audit").decoder();
    const records: Array<Record<string, unknown>> = [];
    for (const line of (await readFile(path, "utf8")).split("\n")) {
      if (line.trim() === "") continue;
      const record = decode(line);
      if (record !== undefined) records.push(JSON.parse(record));
    }
    return records;
  };

  it("stays readable with two writers on one encrypted file (A-B-A)", async () => {
    const keys = keySet();
    const path = join(home, "audit", "two.jsonl");
    const a = createConsultAudit({ path, codec: () => encryptedCodec(keys, "audit") });
    const b = createConsultAudit({ path, codec: () => encryptedCodec(keys, "audit") });
    await a.append({ at: "t1", phase: "request", id: "a1" });
    await b.append({ at: "t2", phase: "request", id: "b1" });
    await a.append({ at: "t3", phase: "outcome", id: "a1" });
    expect((await decodeAll(path, keys)).map((record) => record.id)).toEqual(["a1", "b1", "a1"]);
  });

  it("stays readable after a failed write followed by a good one", async () => {
    const keys = keySet();
    const dir = join(home, "blocked");
    const path = join(dir, "consult.jsonl");
    // The folder is a file: the first write fails after its record was encoded.
    await writeFile(dir, "not a folder");
    const audit = createConsultAudit({ path, codec: () => encryptedCodec(keys, "audit") });
    await expect(audit.append({ at: "t1", phase: "request", id: "lost" })).rejects.toThrow();
    await rm(dir);
    await audit.append({ at: "t2", phase: "request", id: "kept" });
    expect((await decodeAll(path, keys)).map((record) => record.id)).toEqual(["kept"]);
  });

  it("is encrypted with the storage's codec", async () => {
    const key = randomBytes(32);
    const keys: StorageKeys = { active: keyId(key), byKid: new Map([[keyId(key), key]]) };
    const path = join(home, "audit", "enc.jsonl");
    const audit = createConsultAudit({ path, codec: () => encryptedCodec(keys, "audit") });
    const { tool } = harness({ audit });
    await tool.execute({ problem: "Retries amplify load.", question: "Which backoff?" });
    const text = await readFile(path, "utf8");
    expect(text.split("\n")[0]).toMatch(/^\{"lhenc":1/);
    expect(text).not.toContain("request");
    expect(text).not.toContain("anthropic");
  });
});
