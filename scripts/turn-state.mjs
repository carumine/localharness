#!/usr/bin/env node
/**
 * Generate — and, in CI, verify — the turn statechart reference.
 *
 * The same contract as `error-codes.mjs`, over a different source: the
 * transition table in `packages/core/src/turn/stateMachine.ts`. That table is
 * executable — `TurnPhaseMachine` rejects any transition absent from it — so
 * the diagram this renders is not an illustration drawn beside the code, it is
 * the code's own content in another form, and it cannot describe a transition
 * the machine would refuse.
 *
 * Reads the built core package; a missing build exits 2 rather than passing.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const output = resolve(root, "packages", "core", "TURN-STATE.md");
const moduleUrl = pathToFileURL(
  resolve(root, "packages", "core", "dist", "turn", "stateMachine.js"),
).href;

let transitions;
try {
  ({ TURN_PHASE_TRANSITIONS: transitions } = await import(moduleUrl));
} catch (error) {
  console.error(`turn-state: build @localharness/core first (${String(error)})`);
  process.exit(2);
}

const edges = transitions.map(
  ({ from, event, to }) => `    ${from} --> ${to}: ${event}`,
);
const rows = transitions.map(
  ({ from, event, to, meaning }) =>
    `| ${from} | \`${event}\` | ${to} | ${meaning.replaceAll("|", "\\|")} |`,
);
const text = [
  "# Turn state machine",
  "",
  "Generated from `packages/core/src/turn/stateMachine.ts` by `npm run turn-state`.",
  "The table is executable: `TurnPhaseMachine` rejects transitions absent here.",
  "Budget, warning and recovery policy remains in the orchestrator; this model",
  "documents the coarse host-owned lifecycle rather than pretending every counter",
  "is a separate state.",
  "",
  "```mermaid",
  "stateDiagram-v2",
  "    [*] --> idle",
  ...edges,
  "    stopped --> [*]",
  "```",
  "",
  "| From | Event | To | Meaning |",
  "|---|---|---|---|",
  ...rows,
  "",
].join("\n");

if (process.argv.includes("--write")) {
  writeFileSync(output, text, "utf8");
  console.log(`turn-state: wrote ${output}`);
  process.exit(0);
}

let current = "";
try {
  current = readFileSync(output, "utf8");
} catch {}
if (current !== text) {
  console.error("turn-state: packages/core/TURN-STATE.md is stale; run npm run turn-state -- --write");
  process.exit(1);
}
console.log(`turn-state: ${transitions.length} executable transitions verified`);
