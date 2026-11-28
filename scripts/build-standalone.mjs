/**
 * Build LocalHarness as a self-contained executable.
 *
 * Rationale: the project has exactly two external runtime dependencies —
 * `yaml` and `web-tree-sitter` — so independence does not require changing
 * language, only packaging. The result runs on a machine with no Node and no
 * node_modules.
 *
 * Three steps:
 *   1. esbuild collects the CLI into a single CommonJS file (Node SEAs do not
 *      accept ESM as an entry point);
 *   2. the tree-sitter grammars are copied NEXT TO the executable —
 *      TreeSitterAnalyzer receives the folder as an argument, so there is no
 *      need to embed them in the blob or to touch the code;
 *   3. the SEA blob is injected into a copy of the Node binary.
 *
 * Usage:  node localharness/scripts/build-standalone.mjs
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const localharness = resolve(here, "..");
const out = join(localharness, "dist-standalone");
const isWindows = process.platform === "win32";
const exeName = isWindows ? "localharness.exe" : "localharness";
const nodeLicenseName = `NODE-${process.version.slice(1)}-LICENSE`;
const nodeLicenseSource = join(localharness, "legal", nodeLicenseName);

function step(message) {
  process.stdout.write(`\n== ${message}\n`);
}

function megabytes(path) {
  return `${(statSync(path).size / 1024 / 1024).toFixed(1)} MB`;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// --- 1. bundle -------------------------------------------------------------
step("CLI bundle");
const entry = join(localharness, "apps", "cli", "dist", "main.js");
if (!existsSync(entry)) {
  throw new Error(`${entry} is missing: run "npm run build" or "tsc --build" first`);
}
const bundle = join(out, "localharness.cjs");
// The target is the Node THAT IS BUILDING, not a fixed number: step 3 injects
// the blob into a copy of this very binary, so the executable that comes out
// runs exactly on this version. A hand-written --target=node22 while building
// with Node 20 produces a bundle the produced binary cannot read.
const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
if (!Number.isFinite(major) || major < 20) {
  throw new Error(`Node ${process.versions.node}: the standalone build needs Node 20 or newer (the package itself declares ^22.12 || ^24 || >=26)`);
}
if (!existsSync(nodeLicenseSource)) {
  throw new Error(
    `the exact Node ${process.version} distribution license is not vendored at ${nodeLicenseSource}; `
    + "do not distribute a copied runtime without its matching notices",
  );
}
// On Windows bin/esbuild is a JS shim, run through node because execFileSync
// will not run .bin/esbuild.cmd without a shell. On Linux esbuild's install
// step replaces that same file with the native binary, which node cannot load
// ("Invalid or unexpected token"), so there it is executed directly.
const esbuild = join(localharness, "node_modules", "esbuild", "bin", "esbuild");
if (!existsSync(esbuild)) {
  throw new Error(`esbuild is missing at ${esbuild}: run "npm install" in the localharness root`);
}
// The executable has no package.json beside it, so the CLI's version is
// written into the bundle; apps/cli/src/version.ts reads it back.
const cliVersion = JSON.parse(readFileSync(join(localharness, "apps", "cli", "package.json"), "utf8")).version;
if (typeof cliVersion !== "string" || cliVersion === "") {
  throw new Error("apps/cli/package.json declares no version to write into the bundle");
}
const esbuildArgs = [
  entry, "--bundle", "--platform=node", `--target=node${major}`, "--format=cjs",
  `--outfile=${bundle}`, "--log-level=warning",
  `--define:__LOCALHARNESS_VERSION__=${JSON.stringify(cliVersion)}`,
];
if (process.platform === "win32") {
  execFileSync(process.execPath, [esbuild, ...esbuildArgs], { stdio: "inherit" });
} else {
  execFileSync(esbuild, esbuildArgs, { stdio: "inherit" });
}
console.log(`   ${bundle} — ${megabytes(bundle)}`);

// --- 2. grammars -----------------------------------------------------------
step("tree-sitter grammars");
// Preferred source: the ones already collected for the extension, which are
// the exact set the project declares it supports.
const wasmSources = [
  join(localharness, "apps", "vscode-extension", "dist", "syntax-wasm"),
  join(localharness, "packages", "syntax-tree", "vendor"),
];
const wasmOut = join(out, "syntax-wasm");
mkdirSync(wasmOut, { recursive: true });
const source = wasmSources.find((candidate) => existsSync(candidate));
if (!source) {
  throw new Error(`grammars not found; looked in: ${wasmSources.join(", ")}`);
}
cpSync(source, wasmOut, { recursive: true });
copyFileSync(join(localharness, "THIRD_PARTY_NOTICES.md"), join(out, "THIRD_PARTY_NOTICES.md"));
copyFileSync(join(localharness, "LICENSE"), join(out, "LOCALHARNESS-LICENSE"));
copyFileSync(nodeLicenseSource, join(out, "NODE-LICENSE"));
console.log(`   ${wasmOut} — copied from ${source}`);

// --- 3. executable ---------------------------------------------------------
step("SEA injection");
const seaConfig = join(out, "sea-config.json");
const blob = join(out, "localharness.blob");
writeFileSync(
  seaConfig,
  JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true }, null, 2),
);
execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

const exe = join(out, exeName);
copyFileSync(process.execPath, exe);
execFileSync(
  process.execPath,
  [
    join(localharness, "node_modules", "postject", "dist", "cli.js"),
    exe, "NODE_SEA_BLOB", blob,
    "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
  ],
  { stdio: "inherit" },
);

rmSync(blob, { force: true });
rmSync(seaConfig, { force: true });
// The JavaScript bundle has been copied into the SEA blob and injected into
// the executable. Shipping this intermediate file would add dead weight and a
// second, unsupported way to start the package.
rmSync(bundle, { force: true });

// --- 4. manifest -----------------------------------------------------------
// A package without an identity cannot be linked to the commit that produced
// it, and an artifact nobody can trace back to its source is evidence of
// nothing. The hashes are of what ended up in the folder, not of what we hoped
// to copy into it.
step("manifest");
function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
const manifestFiles = [
  exeName,
  "THIRD_PARTY_NOTICES.md",
  "LOCALHARNESS-LICENSE",
  "NODE-LICENSE",
];
const manifest = {
  schemaVersion: 1,
  product: "localharness",
  version: JSON.parse(readFileSync(join(localharness, "package.json"), "utf8")).version,
  commit: (() => {
    try {
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: localharness, encoding: "utf8" }).trim();
    } catch {
      // A package built outside a checkout stays valid: it says it does not
      // know which commit it came from, instead of inventing one.
      return "unknown";
    }
  })(),
  builtAt: new Date().toISOString(),
  files: Object.fromEntries(
    manifestFiles.map((name) => [name.replaceAll("\\", "/"), sha256(join(out, name))]),
  ),
  grammars: readdirSync(wasmOut).sort().length,
};
const manifestPath = join(out, "localharness-standalone.manifest.json");
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`   ${manifestPath} — commit ${manifest.commit.slice(0, 7)}`);

step("done");
console.log(`   ${exe} — ${megabytes(exe)}`);
console.log(`   ${wasmOut} — the grammars must stay next to the executable`);
console.log(`\n   try it:  ${exe}`);
