#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunJsonl } from "@localharness/protocol";
import { say } from "../fake-provider/scripts.mjs";
import { startFakeProvider } from "../fake-provider/server.mjs";

const ROOT = resolve(join(fileURLToPath(new URL(".", import.meta.url)), "..", ".."));
const CLI = join(ROOT, "apps", "cli", "dist", "main.js");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const IMAGE_LIMIT = 4 * 1024 * 1024;

async function scenario(name, options, check) {
  const root = await mkdtemp(join(tmpdir(), `localharness-headless-${name}-`));
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const config = join(home, ".localharness", "config.yaml");
  const prompt = join(root, "prompt.txt");
  const transcript = join(root, "run.jsonl");
  const provider = await startFakeProvider({
    turns: [say("ok")],
    supportsImages: options.supportsImages ?? true,
    props: options.props ?? true,
  });

  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(dirname(config), { recursive: true });
    for (const [path, contents] of Object.entries(options.files ?? {})) {
      const absolute = join(workspace, path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, contents);
    }
    if (options.outside) await writeFile(join(root, "outside.png"), PNG);
    await writeFile(prompt, options.prompt, "utf8");
    await writeFile(config, [
      "defaultProfile: alpha",
      "profiles:",
      "  alpha:",
      "    model:",
      `      apiBase: ${provider.apiBase}`,
      "      model: fake-model",
      "      maxOutputTokens: 128",
      "      reasoningEffort: none",
      "      preserveThinking: true",
      ...(options.declaredImages === undefined
        ? []
        : [`      supportsImages: ${options.declaredImages}`]),
      "    tools:",
      "      fileWritesPolicy: deny",
      "      terminalPolicy: deny",
      "    agent:",
      "      maxIdenticalCalls: 6",
      "",
    ].join("\n"), "utf8");

    let stdout = "";
    let stderr = "";
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALHARNESS_CONFIG: config,
      LOCALHARNESS_WORKSPACE: workspace,
    };
    delete env.LOCALHARNESS_API_BASE;
    delete env.LOCALHARNESS_PROFILE;
    const child = spawn(process.execPath, [
      CLI,
      "run",
      "--profile", "alpha",
      "--input", prompt,
      "--format", "jsonl",
      "--transcript", transcript,
    ], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exitCode = await new Promise((resolveExit, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolveExit(signal === null ? code : 99));
    });
    assert.equal(exitCode, 0, `${name}: ${stderr}\n${stdout}`);

    const events = parseRunJsonl(stdout);
    const disk = await readFile(transcript, "utf8");
    assert.deepEqual(parseRunJsonl(disk), events, `${name}: stdout and transcript differ`);
    assert.equal(events.at(-1)?.outcome, "succeeded", `${name}: run did not succeed`);
    assert(events.some((event) => event.type === "message" && event.role === "assistant" && event.text === "ok"), `${name}: ${JSON.stringify(events)}`);
    assert.equal(provider.chatRequests().length, 1, `${name}: expected one generation`);
    const message = provider.chatRequests()[0].body.messages.at(-1);
    const userEvent = events.find((event) => event.type === "message" && event.role === "user");
    assert(userEvent, `${name}: user message missing`);
    const imageBase64 = PNG.toString("base64");
    assert(!stdout.includes("data:image") && !stdout.includes(imageBase64), `${name}: image bytes leaked to stdout`);
    assert(!disk.includes("data:image") && !disk.includes(imageBase64), `${name}: image bytes leaked to transcript`);
    assert(!stderr.includes("data:image") && !stderr.includes(imageBase64), `${name}: image bytes leaked to stderr`);

    await check({ message, userEvent, stderr, provider });
  } finally {
    await provider.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

function textContent(message) {
  assert.equal(typeof message.content, "string");
  return message.content;
}

await scenario("vision", {
  prompt: "Inspect @sketch.png",
  files: { "sketch.png": PNG },
}, async ({ message, userEvent, stderr }) => {
  assert(Array.isArray(message.content));
  const image = message.content.find((part) => part.type === "image_url");
  assert.equal(image?.image_url?.url, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.deepEqual(userEvent.mentions.attached, [
    { kind: "image", label: "sketch.png", bytes: PNG.length },
  ]);
  assert.match(stderr, new RegExp(`\\+ Context  image sketch\\.png · ${PNG.length} bytes`));
});

await scenario("text-only", {
  prompt: "Inspect @sketch.png",
  files: { "sketch.png": PNG },
  supportsImages: false,
}, async ({ message, userEvent, stderr }) => {
  assert.equal(textContent(message), "Inspect @sketch.png");
  assert.deepEqual(userEvent.mentions.skipped, [
    { kind: "image", label: "sketch.png", reason: "server is text-only", bytes: PNG.length },
  ]);
  assert.match(stderr, /! Skipped  image sketch\.png .*server is text-only/);
});

await scenario("text-file", {
  prompt: "Read @notes.md",
  files: { "notes.md": "the attached text" },
}, async ({ message, userEvent, stderr }) => {
  const text = textContent(message);
  assert(text.includes("[file: notes.md]"));
  assert(text.includes("the attached text"));
  assert.deepEqual(userEvent.mentions.attached, [
    { kind: "file", label: "notes.md", bytes: "the attached text".length },
  ]);
  assert.match(stderr, /\+ Context  notes\.md · 17 bytes/);
});

await scenario("plain-mentions", {
  prompt: "Handle @KafkaListener and @types/node; mail foo@bar.com or @https://example.com",
}, async ({ message, userEvent }) => {
  assert.equal(textContent(message), "Handle @KafkaListener and @types/node; mail foo@bar.com or @https://example.com");
  assert.deepEqual(userEvent.mentions.attached, []);
  assert.deepEqual(userEvent.mentions.skipped.map((note) => note.label), [
    "KafkaListener",
    "types/node",
    "https://example.com",
  ]);
});

await scenario("oversized-image", {
  prompt: "Inspect @huge.png",
  files: { "huge.png": Buffer.alloc(IMAGE_LIMIT + 1) },
}, async ({ message, userEvent, stderr }) => {
  assert.equal(textContent(message), "Inspect @huge.png");
  assert.deepEqual(userEvent.mentions.skipped, [{
    kind: "file",
    label: "huge.png",
    reason: "not a readable file in the workspace",
    bytes: IMAGE_LIMIT + 1,
  }]);
  assert.match(stderr, new RegExp(`! Skipped  huge\\.png · ${IMAGE_LIMIT + 1} bytes`));
});

await scenario("outside-workspace", {
  prompt: "Inspect @../outside.png",
  outside: true,
}, async ({ message, userEvent }) => {
  assert.equal(textContent(message), "Inspect @../outside.png");
  assert.deepEqual(userEvent.mentions.skipped, [{
    kind: "file",
    label: "../outside.png",
    reason: "not a readable file in the workspace",
  }]);
});

await scenario("probe-fallback", {
  prompt: "Inspect @sketch.png",
  files: { "sketch.png": PNG },
  supportsImages: false,
  props: false,
  declaredImages: true,
}, async ({ message }) => {
  assert(Array.isArray(message.content));
  assert(message.content.some((part) => part.type === "image_url"));
});

await scenario("mcp-remains-text", {
  prompt: "Read @mcp:docs:file://a",
}, async ({ message, userEvent }) => {
  assert.equal(textContent(message), "Read @mcp:docs:file://a");
  assert.equal(userEvent.mentions, undefined);
});

process.stdout.write("headless mentions: PASS (8 scenarios)\n");
