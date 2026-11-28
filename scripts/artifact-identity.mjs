#!/usr/bin/env node

/**
 * One document tying a release's artifacts to the commit that produced them.
 *
 *   node scripts/artifact-identity.mjs [--out <file>] [--kat <dir>]
 *
 * A VSIX, standalone binary, and desktop installer carrying the same version number can come
 * from different trees, and usually the way anyone finds out is by installing
 * one and being surprised. This records the commit, whether the tree was
 * clean, and a SHA-256 for every artifact that ships — so "which build is
 * this?" has an answer that does not depend on anyone's memory.
 *
 * It hashes what exists and says plainly what does not. A missing artifact is
 * reported as missing rather than skipped: an identity document with a silent
 * gap is worse than one that admits it, because the gap is exactly where a
 * stale file hides.
 *
 * With `--kat <dir>` it also takes in the transcripts and manifests of a KAT
 * campaign, so a set of results can be tied to the build that produced them.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};

function git(...args) {
  try {
    // stderr is swallowed on purpose: "no tag exactly matches" is an answer,
    // not a problem, and printing it makes a clean report look broken.
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function sha256(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** When the current commit was made, so a stale artifact can be spotted. */
const commitTime = (() => {
  const raw = git("log", "-1", "--format=%cI");
  return raw === null ? null : Date.parse(raw);
})();

/**
 * An artifact, hashed, or an explicit statement that it is not there.
 *
 * A file older than the commit was built from a different tree. The hashes
 * would still be correct and the document would still say "clean", which is
 * precisely how a release ends up shipping a binary nobody can trace — so it
 * is called out rather than left to be noticed.
 */
function identify(label, path, { built = true } = {}) {
  if (!existsSync(path)) {
    return { label, path: relative(ROOT, path).replaceAll("\\", "/"), present: false };
  }
  const info = statSync(path);
  return {
    label,
    path: relative(ROOT, path).replaceAll("\\", "/"),
    present: true,
    sizeBytes: info.size,
    builtAt: new Date(info.mtimeMs).toISOString(),
    // Only build outputs can be stale. A tracked source file simply has the
    // modification time of when someone last edited it, which says nothing
    // about whether it belongs to this commit — git already answered that.
    predatesCommit: built && commitTime !== null && info.mtimeMs < commitTime,
    sha256: sha256(path),
  };
}

const extensionDirectory = join(ROOT, "apps", "vscode-extension");
const vsix = (existsSync(extensionDirectory)
  ? (await readdir(extensionDirectory)).filter((name) => name.endsWith(".vsix")).sort()
  : []
).at(-1);

const standaloneDirectory = join(ROOT, "dist-standalone");
const executable = process.platform === "win32" ? "localharness.exe" : "localharness";
const desktopDirectory = join(ROOT, "release", "desktop");
const desktopInstaller = (existsSync(desktopDirectory)
  ? (await readdir(desktopDirectory)).filter((name) => /^LocalHarness-Setup-.*\.exe$/u.test(name)).sort()
  : []
).at(-1);

const artifacts = [
  identify("vsix", vsix === undefined ? join(extensionDirectory, "<none>.vsix") : join(extensionDirectory, vsix)),
  identify("standalone", join(standaloneDirectory, executable)),
  identify("standalone-manifest", join(standaloneDirectory, "localharness-standalone.manifest.json")),
  identify(
    "desktop-installer",
    desktopInstaller === undefined ? join(desktopDirectory, "<none>.exe") : join(desktopDirectory, desktopInstaller),
  ),
];

// A KAT campaign's own files, so a set of numbers can be traced to a build.
const katDirectory = flag("kat");
const kat = [];
if (katDirectory !== undefined) {
  const root = resolve(katDirectory);
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!/\.(?:jsonl|json)$/u.test(entry.name)) continue;
      kat.push({
        path: relative(root, full).replaceAll("\\", "/"),
        sizeBytes: statSync(full).size,
        sha256: sha256(full),
      });
    }
  };
  await walk(root);
  kat.sort((a, b) => a.path.localeCompare(b.path));
}

const document = {
  schemaVersion: 1,
  recordedAt: new Date().toISOString(),
  source: {
    commit: git("rev-parse", "HEAD"),
    // A dirty tree means the artifacts below may contain work no commit holds,
    // which is the one thing an identity document must not gloss over.
    clean: git("status", "--porcelain") === "",
    branch: git("rev-parse", "--abbrev-ref", "HEAD"),
    describedTag: git("describe", "--tags", "--exact-match") ?? null,
    version: JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version,
  },
  artifacts,
  ...(katDirectory === undefined ? {} : { kat: { directory: resolve(katDirectory), files: kat } }),
  missing: artifacts.filter((entry) => !entry.present).map((entry) => entry.label),
  stale: artifacts.filter((entry) => entry.predatesCommit === true).map((entry) => entry.label),
};

const outPath = flag("out");
const json = `${JSON.stringify(document, null, 2)}\n`;
if (outPath !== undefined) {
  await writeFile(resolve(outPath), json, "utf8");
}

process.stdout.write(`artifact identity — commit ${document.source.commit?.slice(0, 7) ?? "unknown"}`);
process.stdout.write(document.source.clean ? " (clean)\n\n" : " (DIRTY TREE)\n\n");
for (const entry of artifacts) {
  const stale = entry.predatesCommit === true ? "  STALE" : "";
  process.stdout.write(
    entry.present
      ? `  ${entry.label.padEnd(22)} ${entry.sha256.slice(0, 16)}…  ${(entry.sizeBytes / 1024).toFixed(0)} KiB  ${entry.path}${stale}\n`
      : `  ${entry.label.padEnd(22)} NOT BUILT\n`,
  );
}
if (document.stale.length > 0) {
  process.stdout.write(
    `\n  ${document.stale.length} artifact(s) predate this commit: ${document.stale.join(", ")}\n` +
      "  Their hashes are correct and their contents come from a different tree.\n" +
      "  Rebuild before treating this document as a release record.\n",
  );
}
if (kat.length > 0) {
  process.stdout.write(`\n  kat campaign: ${kat.length} transcript/manifest file(s) hashed\n`);
}
if (document.missing.length > 0) {
  process.stdout.write(
    `\n  ${document.missing.length} artifact(s) not built: ${document.missing.join(", ")}\n` +
      "  A release needs all of them; build them and record again.\n",
  );
}
if (!document.source.clean) {
  process.stdout.write("\n  The working tree is dirty: these hashes cannot be tied to a commit.\n");
}
if (outPath !== undefined) process.stdout.write(`\n${resolve(outPath)}\n`);
