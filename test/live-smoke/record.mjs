#!/usr/bin/env node
/**
 * Record what a real llama-server is, for the live smoke manifest.
 *
 * The live smoke is a person's job: install the VSIX, open a workspace, work
 * with a real model, see whether it holds up. What a person should not have to
 * do by hand is copy version strings out of a terminal — and a manifest that
 * says "qwen, latest" is not evidence. So this asks the server what it is and
 * prints a block to paste under the run.
 *
 * It generates nothing: two GETs, no tokens, no spend, no remote endpoint
 * unless the operator names one.
 *
 *   node test/live-smoke/record.mjs [--api-base http://127.0.0.1:8080/v1]
 */

const args = process.argv.slice(2);
const index = args.indexOf("--api-base");
const apiBase = (index >= 0 ? args[index + 1] : undefined) ??
  process.env.LOCALHARNESS_API_BASE ??
  "http://127.0.0.1:8080/v1";
const nativeBase = apiBase.replace(/\/v1\/?$/, "");

/** The file name of a gguf, without the directories that lead to it. */
function modelName(id) {
  return String(id).split(/[\\/]/).pop() ?? String(id);
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.json();
}

try {
  const models = await getJson(`${apiBase}/models`);
  let props = {};
  try {
    props = await getJson(`${nativeBase}/props`);
  } catch {
    // A remote OpenAI-compatible catalog has no /props; say so rather than
    // inventing a context size.
  }
  const settings = props.default_generation_settings ?? {};
  const capabilities = props.chat_template_caps ?? {};
  const lines = [
    `- endpoint: \`${apiBase}\``,
    `- server build: ${props.build_info ?? "not reported"}`,
    // llama-server reports the gguf's full path as the model id. The manifest
    // is published, so it carries the file name and not somebody's home
    // directory.
    `- model: ${(models.data ?? []).map((entry) => modelName(entry.id)).join(", ") || "none reported"}`,
    `- context (n_ctx): ${settings.n_ctx ?? "not reported"}`,
    `- tool calling reported: ${capabilities.supports_tool_calls ?? "not reported"}`,
    `- vision reported: ${props.modalities?.vision ?? "not reported"}`,
    `- recorded at: ${new Date().toISOString()}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
} catch (error) {
  process.stderr.write(
    `could not read ${apiBase}: ${error instanceof Error ? error.message : String(error)}\n` +
      "Start llama-server (or pass --api-base) and run again. Nothing was recorded.\n",
  );
  process.exit(1);
}
