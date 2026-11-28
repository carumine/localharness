#!/usr/bin/env node
/**
 * Public-repository preflight.
 *
 * This is intentionally a source-tree gate, not a release publisher. It
 * catches accidental private material and metadata drift locally, then lists
 * the decisions that can only be completed in the future public repository.
 *
 * Exit codes:
 *   0  intrinsic checks pass; open external items are informational
 *   1  a source-tree check failed
 *   2  --strict was requested and an external item is still open
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const strict = process.argv.includes("--strict");
const sourceOnly = process.argv.includes("--source-only");

const passed = [];
const failed = [];
const open = [];

function pass(name) {
  passed.push(name);
  process.stdout.write(`  PASS ${name}\n`);
}

function fail(name, detail) {
  failed.push({ name, detail });
  process.stdout.write(`  FAIL ${name}: ${detail}\n`);
}

function openItem(name, detail) {
  open.push({ name, detail });
  process.stdout.write(`  OPEN ${name}: ${detail}\n`);
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(path.join(ROOT, relativePath), "utf8"));
}

let tracked;
try {
  tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
} catch (error) {
  fail("git-tracked-file-list", String(error));
  tracked = [];
}

// `git ls-files` lists the index, which still names a file deleted from the
// working tree. The content scans below have nothing to read in that case, and
// crashing on it would turn an ordinary uncommitted deletion into a broken
// release gate. Absent files are reported once, then skipped.
const missingFromWorkingTree = tracked.filter(
  (relativePath) => !existsSync(path.join(ROOT, relativePath)),
);
const present = new Set(tracked.filter((file) => !missingFromWorkingTree.includes(file)));
if (missingFromWorkingTree.length > 0) {
  openItem(
    "tracked-files-present",
    `${missingFromWorkingTree.length} tracked file(s) are deleted in the working tree and were not scanned: ${missingFromWorkingTree.slice(0, 5).join(", ")}${missingFromWorkingTree.length > 5 ? ", …" : ""}`,
  );
} else {
  pass("tracked-files-present");
}

const packageJson = readJson("package.json");
const extensionPackage = readJson("apps/vscode-extension/package.json");

if (extensionPackage.version === packageJson.version) pass("extension-version-contract");
else fail("extension-version-contract", `${extensionPackage.version} != ${packageJson.version}`);

if (packageJson.license === "MIT" && tracked.includes("LICENSE")) pass("license");
else fail("license", "MIT license metadata and tracked LICENSE are both required");

for (const [name, relativePath] of [
  ["third-party-notices", "THIRD_PARTY_NOTICES.md"],
  ["node-runtime-license-24.13.0", "legal/NODE-24.13.0-LICENSE"],
  ["node-runtime-license-24.19.0", "legal/NODE-24.19.0-LICENSE"],
]) {
  if (tracked.includes(relativePath)) pass(name);
  else fail(name, `${relativePath} is not tracked`);
}

const forbiddenPath = /(^|\/)(?:\.localharness|\.tmp|node_modules|dist-standalone)(\/|$)|(^|\/)(?:debug\.log|.*\.vsix)$/i;
const privateArtifacts = tracked.filter((file) => forbiddenPath.test(file));
if (privateArtifacts.length === 0) pass("forbidden-artifacts");
else fail("forbidden-artifacts", privateArtifacts.join(", "));

const secretPatterns = [
  /-----BEGIN (?:RSA|EC|OPENSSH|DSA|PRIVATE) KEY-----/i,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/,
  /\b(?:sk|pk)-[A-Za-z0-9]{20,}\b/,
  /\bAuthorization:\s*Bearer\s+[A-Za-z0-9._-]{24,}/i,
];
const textExtensions = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".json",
  ".md",
  ".mjs",
  ".ps1",
  ".ts",
  ".tsx",
  ".txt",
  ".yaml",
  ".yml",
]);
const secretHits = [];
for (const relativePath of present) {
  if (!textExtensions.has(path.extname(relativePath).toLowerCase())) continue;
  const text = readFileSync(path.join(ROOT, relativePath), "utf8");
  for (const pattern of secretPatterns) {
    if (pattern.test(text)) {
      secretHits.push(relativePath);
      break;
    }
  }
}
if (secretHits.length === 0) pass("secret-pattern-scan");
else fail("secret-pattern-scan", secretHits.join(", "));

if (packageJson.private === true && Array.isArray(packageJson.workspaces)) {
  pass("workspace-package-boundary");
} else if (packageJson.private === true) {
  fail("workspace-package-boundary", "a private root package must declare workspaces");
} else {
  pass("public-package-metadata");
}

if (extensionPackage.private === true) {
  fail("extension-package-metadata", "the VS Code extension manifest must be publishable");
} else {
  pass("extension-package-metadata");
}

const security = readFileSync(path.join(ROOT, "SECURITY.md"), "utf8");
if (/does not yet expose a public vulnerability-reporting endpoint/i.test(security)) {
  openItem("security-channel", "configure the exact private reporting URL in the public repository");
} else {
  pass("security-channel");
}

process.stdout.write(
  `release-preflight: ${passed.length} PASS, ${failed.length} FAIL, ${open.length} OPEN\n`,
);
if (failed.length > 0) process.exitCode = 1;
else if (strict && !sourceOnly && open.length > 0) process.exitCode = 2;
