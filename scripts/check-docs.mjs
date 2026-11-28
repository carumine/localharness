#!/usr/bin/env node
// Documentation gate: local Markdown links and workspace version alignment.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// --- pure checks (exported for tests) --------------------------------------

/** Drop fenced code blocks and inline code: links inside them are examples. */
export function stripCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/`[^`\n]*`/g, "");
}

const LINK_RE = /\[[^\]]*\]\((<[^>\n]*>|[^)\s]+)(?:\s+"[^"]*")?\)/g;

/** Every Markdown link target outside code; `<...>` targets may hold spaces. */
export function extractLinkTargets(text) {
  const clean = stripCode(text);
  const targets = [];
  for (let m = LINK_RE.exec(clean); m !== null; m = LINK_RE.exec(clean)) {
    let target = m[1];
    if (target.startsWith("<") && target.endsWith(">")) {
      target = target.slice(1, -1);
    }
    targets.push(target);
  }
  return targets;
}

/** GitHub-style anchor slug for one heading's text. */
export function headingSlug(heading) {
  return heading
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/[ _]+/g, "-");
}

/** The anchors a Markdown file defines (standard ATX headings). */
export function headingAnchors(text) {
  const anchors = new Set();
  for (const line of stripCode(text).split("\n")) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m !== null) anchors.add(headingSlug(m[1]));
  }
  return anchors;
}

function decodeAnchor(anchor) {
  try {
    return decodeURIComponent(anchor);
  } catch {
    return anchor;
  }
}

/**
 * Check one local link. `readText` supplies file content for anchor checks.
 * Returns an error string, or undefined when the link is fine.
 */
export function checkLocalLink(file, rawTarget, tracked, readText) {
  const target = rawTarget.trim();
  // External schemes (http, https, mailto, ...) are out of scope.
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) {
    return undefined;
  }
  const hashIndex = target.indexOf("#");
  const filePart = hashIndex === -1 ? target : target.slice(0, hashIndex);
  const anchor = hashIndex === -1 ? undefined : target.slice(hashIndex + 1);

  if (filePart === "") {
    // Pure in-page anchor.
    if (anchor === undefined || anchor === "") return undefined;
    if (!headingAnchors(readText(file)).has(decodeAnchor(anchor))) {
      return `${file}: no heading anchor "#${anchor}" in this file`;
    }
    return undefined;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(filePart);
  } catch {
    return `${file}: undecodable link target -> ${rawTarget}`;
  }
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(file), decoded.replaceAll("\\", "/")),
  );
  if (resolved.startsWith("..")) {
    return `${file}: link escapes the repository -> ${rawTarget}`;
  }
  const isDir = [...tracked].some((p) => p.startsWith(`${resolved}/`));
  if (!tracked.has(resolved) && !isDir) {
    return `${file}: broken or untracked link -> ${rawTarget} (resolves to ${resolved})`;
  }
  if (anchor !== undefined && anchor !== "" && resolved.endsWith(".md")) {
    if (!headingAnchors(readText(resolved)).has(decodeAnchor(anchor))) {
      return `${file}: no heading anchor "#${anchor}" in ${resolved}`;
    }
  }
  return undefined;
}

// --- gate over the tracked tree ---------------------------------------------

function main() {
  const root = process.cwd();
  let trackedOutput;
  try {
    trackedOutput = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // The gate reads the tracked tree, so before the repository exists there is
    // nothing for it to check. Say that, instead of dying in a git stack trace.
    process.stderr.write(`check-docs: not a git repository, so there is no tracked tree to verify.
Run it from a clone, or create the repository first: git init && git add -A
`);
    process.exit(1);
  }
  const tracked = new Set(
    trackedOutput
      .toString("utf8")
      .split("\0")
      .filter((file) => file && existsSync(path.join(root, file))),
  );
  const readText = (file) => readFileSync(path.join(root, file), "utf8");
  const errors = [];

  let linksChecked = 0;
  for (const file of [...tracked].sort()) {
    if (!file.endsWith(".md")) continue;
    for (const target of extractLinkTargets(readText(file))) {
      linksChecked += 1;
      const error = checkLocalLink(file, target, tracked, readText);
      if (error !== undefined) errors.push(error);
    }
  }

  const rootManifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const version = rootManifest.version;
  const workspaceDirs = [];
  for (const glob of rootManifest.workspaces ?? []) {
    const base = glob.replace(/\/\*$/, "");
    for (const entry of [...tracked]) {
      if (entry === `${base}/package.json` || entry.startsWith(`${base}/`)) {
        const dir = entry.split("/").slice(0, 2).join("/");
        if (!workspaceDirs.includes(dir)) workspaceDirs.push(dir);
      }
    }
  }
  let manifestsChecked = 1;
  for (const dir of workspaceDirs.sort()) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifestsChecked += 1;
    if (manifest.version !== version) {
      errors.push(`${dir}/package.json: version ${manifest.version} != root version ${version}`);
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    console.error(`check-docs: ${errors.length} problem(s) found`);
    process.exit(1);
  }
  console.log(
    `check-docs: ${linksChecked} local links and ${manifestsChecked} manifests verified against version ${version}`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
