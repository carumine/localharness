/**
 * Fixed cost of the tool catalog, measured instead of transcribed.
 *
 * The census quotes a table of "bytes sent at every generation". Those numbers
 * were counted by hand once and were already wrong the day after Q2 removed
 * two tools. This probe rebuilds the same table from the real factories and
 * the real projection (`toToolDefinition`), so the document can be refreshed
 * from a command rather than from memory.
 *
 * It measures the tool catalog only: messages, system prompt and observations
 * belong to the Context Ledger, which measures them live per generation.
 *
 * It is also the gate: the fixed cost of the prompt is the one number the
 * census can explain per turn but nothing was defending. `--check` compares
 * against catalog-cost-baseline.json, so a tool whose description grows by a
 * paragraph has to say so in a diff instead of being discovered months later
 * by re-reading a document.
 *
 * Run after a build:
 *   node test/probes/catalog-cost.mjs           # print the table
 *   node test/probes/catalog-cost.mjs --json
 *   node test/probes/catalog-cost.mjs --write   # record a new baseline
 *   node test/probes/catalog-cost.mjs --check   # fail on drift
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toToolDefinition } from "../../packages/protocol/dist/index.js";
import {
  BrowserSessionManager,
  createBrowserTools,
  createDefaultTools,
  createLspTools,
  resolveShell,
  runCommandTool,
} from "../../packages/tools-node/dist/index.js";

// A fixed workspace and a fixed shell: both appear inside descriptions, so a
// table measured with a different shell is not comparable with this one.
const WORKSPACE = "/workspace";
const SHELL = resolveShell("powershell");

/**
 * A bridge that answers nothing: only its SHAPE is read here. `prepareRename`
 * is what makes an host expose `rename_symbol`, which is why VS Code and stdio
 * differ by one tool at equal configuration.
 */
const bridge = (withRename) => ({
  async execute() {
    throw new Error("not executed by this probe");
  },
  ...(withRename ? { async prepareRename() { throw new Error("unused"); } } : {}),
});

const schemaBytes = (adapters) =>
  Buffer.byteLength(
    JSON.stringify(adapters.map((adapter) => toToolDefinition(adapter.spec))),
    "utf8",
  );

const shared = createDefaultTools(WORKSPACE);
const minimal = [...shared, runCommandTool(WORKSPACE, SHELL)];

const lsp = (withRename, extended) =>
  createLspTools(WORKSPACE, bridge(withRename), { extended });

// The eleven browser tools with the default section: loopback only and no
// secret names, so the descriptions do not depend on the machine.
const browser = createBrowserTools(
  new BrowserSessionManager({
    workspaceRoot: WORKSPACE,
    config: {
      headless: true,
      allowedOrigins: ["loopback"],
      allowLiteralPasswords: false,
      ignoreHttpsErrors: false,
      outputDir: "artifacts/browser",
      snapshotMaxChars: 6000,
      settleMs: 300,
      settleMaxMs: 3000,
      idleCloseMs: 600000,
      extraInteractive: [],
    },
  }),
  { secretNames: [] },
);

const configurations = [
  { label: "shared catalogue (without run_command)", adapters: shared },
  { label: "minimal host", adapters: minimal },
  { label: "with base stdio LSP", adapters: [...minimal, ...lsp(false, false)] },
  {
    label: "with base VS Code LSP and rename",
    adapters: [...minimal, ...lsp(true, false)],
  },
  { label: "with extended stdio LSP", adapters: [...minimal, ...lsp(false, true)] },
  {
    label: "with extended VS Code LSP and rename",
    adapters: [...minimal, ...lsp(true, true)],
  },
  { label: "with browser tools", adapters: [...minimal, ...browser] },
];

const rows = configurations.map(({ label, adapters }) => ({
  label,
  tools: adapters.length,
  bytes: schemaBytes(adapters),
  names: adapters.map((adapter) => adapter.spec.name),
}));

const BASELINE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "catalog-cost-baseline.json",
);
/**
 * Byte-exact, deliberately. A tolerance would let a hundred small growths pass
 * one at a time, which is precisely how a prompt gets big without a decision.
 */
const measured = { shell: SHELL.label, rows: rows.map(({ label, tools, bytes }) => ({ label, tools, bytes })) };

if (process.argv.includes("--write")) {
  await writeFile(BASELINE, `${JSON.stringify(measured, null, 2)}\n`, "utf8");
  console.log(`catalog-cost: baseline written (${measured.rows[0].bytes} bytes of shared catalogue)`);
} else if (process.argv.includes("--check")) {
  let baseline;
  try {
    baseline = JSON.parse(await readFile(BASELINE, "utf8"));
  } catch {
    console.error("catalog-cost: the baseline is missing; run with --write");
    process.exit(1);
  }
  const problems = [];
  if (baseline.shell !== measured.shell) {
    // The shell label lives inside run_command's description, so comparing
    // across shells would report a difference that is not a change.
    problems.push(`shell ${baseline.shell} -> ${measured.shell}: measurement not comparable`);
  }
  for (const row of measured.rows) {
    const before = baseline.rows.find((entry) => entry.label === row.label);
    if (!before) {
      problems.push(`${row.label}: new configuration (${row.tools} tools, ${row.bytes} bytes)`);
      continue;
    }
    if (before.tools !== row.tools || before.bytes !== row.bytes) {
      problems.push(
        `${row.label}: ${before.tools} tool/${before.bytes} byte -> ${row.tools} tool/${row.bytes} byte`,
      );
    }
  }
  for (const before of baseline.rows) {
    if (!measured.rows.some((row) => row.label === before.label)) {
      problems.push(`${before.label}: configuration gone`);
    }
  }
  if (problems.length > 0) {
    console.error("catalog-cost: the fixed prompt cost has changed");
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      "\nIf the change is intended: node test/probes/catalog-cost.mjs --write, " +
        "and update the table in the census.",
    );
    process.exit(1);
  }
  console.log(`catalog-cost: fixed cost unchanged (${measured.rows[0].bytes} bytes of shared catalogue)`);
} else if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ shell: SHELL.label, rows }, null, 2));
} else {
  const it = (value) => value.toLocaleString("it-IT");
  console.log(`shell: ${SHELL.label}\n`);
  console.log("| Configuration | Tools | JSON sent on every generation |");
  console.log("|---|---:|---:|");
  for (const row of rows) {
    console.log(`| ${row.label} | ${row.tools} | ${it(row.bytes)} byte |`);
  }
  console.log(`\ncatalogo condiviso: ${rows[0].names.join(", ")}`);
}
