#!/usr/bin/env node
/**
 * Gate: the installers and the workflow that feeds them still agree.
 *
 * The published installers download an asset by name and verify it against
 * `SHA256SUMS`. That only works while the workflow actually publishes those
 * exact names — a renamed asset turns a one-line install into a 404 for every
 * user, and it is discovered after the release, not during it. So the asset
 * names the installers expect are checked against the workflow that produces
 * them.
 *
 * Every action in that workflow must also be pinned to a full commit SHA. A
 * moving tag is a supply-chain hole in the job that signs and uploads the
 * artifacts users are told to trust.
 *
 * Finally the installer for the current platform is parsed — not executed — so
 * a syntax error is caught here rather than by the first person who runs it.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const powershell = join(root, "scripts", "install-release.ps1");
const shell = join(root, "scripts", "install-release.sh");
const workflowPath = join(root, ".github", "workflows", "release.yml");
// The repository may carry no release workflow (none is published today); the
// asset and pinning checks then have nothing to compare, the rest still runs.
const workflow = existsSync(workflowPath) ? readFileSync(workflowPath, "utf8") : undefined;

if (workflow !== undefined) {
  for (const asset of [
    "localharness-windows-x64.zip",
    "localharness-linux-x64.tar.gz",
    "localharness-vscode-*.vsix",
    "LocalHarness-Setup-*.exe",
    "SHA256SUMS",
  ]) {
    if (!workflow.includes(asset)) throw new Error(`release workflow does not publish ${asset}`);
  }
}

const powershellInstaller = readFileSync(powershell, "utf8");
const shellInstaller = readFileSync(shell, "utf8");
for (const required of ["[switch]$All", "[switch]$WithVsCode", "[switch]$WithDesktop"]) {
  if (!powershellInstaller.includes(required)) {
    throw new Error(`Windows release installer is missing the all-surface option ${required}`);
  }
}
for (const required of ["--all", "--with-vscode"]) {
  if (!shellInstaller.includes(required)) {
    throw new Error(`Linux release installer is missing the all-surface option ${required}`);
  }
}
for (const use of (workflow ?? "").matchAll(/^\s*uses:\s*([^\s]+)$/gmu)) {
  const reference = use[1] ?? "";
  if (!/@[0-9a-f]{40}$/u.test(reference)) {
    throw new Error(`release action is not pinned to an immutable commit: ${reference}`);
  }
}

if (process.platform === "win32") {
  execFileSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[void][scriptblock]::Create([IO.File]::ReadAllText($env:LOCALHARNESS_INSTALLER_PATH))",
    ],
    { env: { ...process.env, LOCALHARNESS_INSTALLER_PATH: powershell }, stdio: "inherit" },
  );
} else {
  execFileSync("sh", ["-n", shell], { stdio: "inherit" });
}

process.stdout.write(
  `release installers validated for ${process.platform}${workflow === undefined ? " (no release workflow: asset names not compared)" : ""}\n`,
);
