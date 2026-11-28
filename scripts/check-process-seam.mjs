#!/usr/bin/env node

/**
 * Nothing that runs a tool's process may import node:child_process directly.
 *
 * The process seam is only as strong as its narrowest path. `run_tests` and
 * every Git read used to call `execFile` themselves, which meant two tools —
 * one of them executing whatever a project's test script executes — never
 * entered the restricted token or the Job Object. Rewiring them fixed today;
 * this gate is what stops the next one.
 *
 * The allowlist below is the whole exception surface, and each entry says why
 * it is one. A file that needs to spawn something and is not on the list is a
 * decision for a person to make, in a diff, with a reason — not something that
 * happens by adding an import.
 *
 * Exit codes: 0 clean, 1 unauthorized import found.
 */

import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Directories whose sources must go through the seam. */
const GUARDED = [
  join("packages", "tools-node", "src"),
  join("packages", "host", "src"),
  join("packages", "core", "src"),
  join("apps", "cli", "src"),
  join("apps", "vscode-extension", "src"),
];

/**
 * The only modules allowed to touch node:child_process, and the reason each
 * one is allowed to.
 */
const ALLOWED = new Map([
  [
    join("packages", "tools-node", "src", "execution", "process", "spawnToolProcess.ts"),
    "the seam itself: this is the module that spawns, so that nothing else has to",
  ],
  [
    join("packages", "tools-node", "src", "execution", "process", "execToolProcess.ts"),
    "the bounded execFile equivalent, built on the seam",
  ],
  [
    join("packages", "tools-node", "src", "execution", "process", "manager.ts"),
    "type-only: it holds ChildProcess handles the seam produced",
  ],
  [
    join("packages", "tools-node", "src", "execution", "runCommand.ts"),
    "type-only: ChildProcess for the kill helper it shares with the background tools",
  ],
  [
    join("packages", "tools-node", "src", "lsp", "stdio", "client.ts"),
    "type-only: ChildProcess for a server it launched through the seam",
  ],
  [
    join("packages", "tools-node", "src", "mcp", "client", "client.ts"),
    "type-only: ChildProcess for a server it launched through the seam",
  ],
]);

const IMPORT = /(?:^|\n)\s*(?:import|export)[^;\n]*["']node:child_process["']/u;
const REQUIRE = /require\(\s*["']node:child_process["']\s*\)/u;
/** A type-only import cannot start a process. */
const TYPE_ONLY = /(?:^|\n)\s*import\s+type\s[^;]*["']node:child_process["']/u;

async function* sources(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      yield* sources(full);
      continue;
    }
    if (/\.(?:ts|mts|js|mjs)$/u.test(entry.name)) yield full;
  }
}

const violations = [];
let allowedSeen = 0;

for (const guarded of GUARDED) {
  for await (const file of sources(join(ROOT, guarded))) {
    const key = relative(ROOT, file).split("/").join(sep);
    const text = await readFile(file, "utf8");
    const imports = IMPORT.test(text) || REQUIRE.test(text);
    if (!imports) continue;
    if (ALLOWED.has(key)) {
      allowedSeen += 1;
      continue;
    }
    // A type-only import is reported with its own wording: it is not a bypass,
    // but it does mean the file should probably be on the list.
    violations.push({
      file: key,
      kind: TYPE_ONLY.test(text) && !REQUIRE.test(text) ? "type-only" : "runtime",
    });
  }
}

if (violations.length === 0) {
  process.stdout.write(
    `check-process-seam: OK (${allowedSeen} authorized module(s), no other source imports node:child_process)\n`,
  );
  process.exit(0);
}

process.stderr.write("check-process-seam: unauthorized use of node:child_process\n\n");
for (const { file, kind } of violations) {
  process.stderr.write(
    kind === "runtime"
      ? `  ${file}\n    a tool process must be launched through spawnToolProcess/execToolProcess,\n    or the module must be added to the allowlist in scripts/check-process-seam.mjs\n    with the reason it is an exception.\n`
      : `  ${file}\n    type-only import: harmless in itself, but add it to the allowlist in\n    scripts/check-process-seam.mjs so the exception surface stays explicit.\n`,
  );
}
process.exit(1);
