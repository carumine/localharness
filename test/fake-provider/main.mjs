#!/usr/bin/env node
/**
 * Run the scripted provider as a standalone process.
 *
 * The contract suite imports `startFakeProvider` directly, but the Extension
 * Host E2E cannot: VS Code runs the extension in its own process, so the
 * endpoint has to be a real server somebody else started. This entry point is
 * that somebody. It also lets an operator point a hand-driven host at a
 * predictable model when investigating a report without burning a real one.
 *
 *   node test/fake-provider/main.mjs --script <your-script>.mjs \
 *     --port 0 --port-file .tmp/provider-port.json
 *
 * The script is a module you write: it exports `turns` (an array) or
 * `createTurns()` returning one, built with the helpers in `scripts.mjs`. A
 * JSON file holding the array works too. The chosen port is printed as one
 * JSON line on stdout and, with --port-file, written where a parent process
 * can read it without parsing output.
 */

import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { startFakeProvider } from "./server.mjs";

function valueAfter(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function loadTurns(scriptPath) {
  if (scriptPath === undefined) return [];
  if (scriptPath.endsWith(".json")) {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(scriptPath, "utf8"));
  }
  const module = await import(pathToFileURL(scriptPath).href);
  if (Array.isArray(module.turns)) return module.turns;
  if (typeof module.createTurns === "function") return module.createTurns();
  if (Array.isArray(module.default)) return module.default;
  throw new Error(`${scriptPath} exports neither turns nor createTurns()`);
}

const args = process.argv.slice(2);
const provider = await startFakeProvider({
  turns: await loadTurns(valueAfter(args, "--script")),
  repeatLast: args.includes("--repeat-last"),
  port: Number(valueAfter(args, "--port") ?? 0),
  ...(valueAfter(args, "--model") ? { model: valueAfter(args, "--model") } : {}),
  ...(args.includes("--no-props") ? { props: false } : {}),
  ...(args.includes("--vision") ? { supportsImages: true } : {}),
});

const announcement = {
  port: provider.port,
  baseUrl: provider.baseUrl,
  apiBase: provider.apiBase,
};
const portFile = valueAfter(args, "--port-file");
if (portFile !== undefined) {
  await writeFile(portFile, `${JSON.stringify(announcement)}\n`, "utf8");
}
process.stdout.write(`${JSON.stringify(announcement)}\n`);

// A scripted endpoint that outlives its test is a stray listener on a
// developer's machine: honour both shutdown signals and the parent hanging up.
const close = () => {
  void provider.close().then(() => process.exit(0));
};
process.on("SIGINT", close);
process.on("SIGTERM", close);
process.stdin.on("end", close);
process.stdin.resume();
