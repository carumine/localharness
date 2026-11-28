#!/usr/bin/env node
/**
 * Generate — and, in CI, verify — the host error-code reference.
 *
 * The registry in `packages/protocol/src/errorCodes.ts` is the single source:
 * this script renders it to Markdown, and with no `--write` it re-renders and
 * compares, failing when the committed table has drifted. A reference table
 * maintained by hand is a second place the truth can live, and the moment it
 * diverges it becomes a document that describes a product that does not exist.
 *
 * It reads the BUILT protocol package, so a stale `dist` would verify a stale
 * registry; the missing-build case exits 2 — "not verified" — rather than
 * passing quietly, because a gate that cannot run has not run.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const output = resolve(root, "packages", "protocol", "ERROR-CODES.md");
const protocol = pathToFileURL(
  resolve(root, "packages", "protocol", "dist", "index.js"),
).href;

let registry;
try {
  ({ HOST_ERROR_CODES: registry } = await import(protocol));
} catch (error) {
  console.error(`error-codes: build @localharness/protocol first (${String(error)})`);
  process.exit(2);
}

const escape = (value) => value.replaceAll("|", "\\|").replaceAll("\n", " ");
const rows = Object.entries(registry)
  .sort(([left], [right]) => left.localeCompare(right))
  .map(
    ([code, meta]) =>
      `| \`${code}\` | ${meta.category} | ${meta.retryable ? "yes" : "no"} | ${meta.effect} | ${escape(meta.meaning)} | ${escape(meta.operatorAction)} |`,
  );
const text = [
  "# Host error codes",
  "",
  "Generated from `packages/protocol/src/errorCodes.ts` by `npm run error-codes`.",
  "Do not edit this table manually. Adapter and transport codes such as `ENOENT`,",
  "`MCP_TIMEOUT` or `LSP_TIMEOUT` are preserved externally and are intentionally",
  "outside this host-owned registry.",
  "",
  "| Code | Category | Retryable | Observable effect | Meaning | Operator action |",
  "|---|---|---:|---|---|---|",
  ...rows,
  "",
].join("\n");

if (process.argv.includes("--write")) {
  writeFileSync(output, text, "utf8");
  console.log(`error-codes: wrote ${output}`);
  process.exit(0);
}

let current = "";
try {
  current = readFileSync(output, "utf8");
} catch {}
if (current !== text) {
  console.error("error-codes: packages/protocol/ERROR-CODES.md is stale; run npm run error-codes -- --write");
  process.exit(1);
}
console.log(`error-codes: ${rows.length} host-owned codes verified`);
