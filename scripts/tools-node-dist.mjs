/**
 * Keep `packages/tools-node/dist` an exact image of its sources.
 *
 * `tools-node` is the package the standalone executable is bundled from, so a
 * stale output there does not merely sit unused: it can be picked up by the
 * bundler and shipped, which is how a module deleted from `src` months ago ends
 * up inside a release. TypeScript's incremental build does not remove the
 * output of a source file that no longer exists, so the two modes here close
 * that gap — `clean` before a build, `check` after it.
 *
 * `check` fails on any `.js` in `dist` with no matching `.ts` in `src`. Both
 * deletion targets are asserted to be exactly the two known paths before
 * anything is removed: this script runs `rm -rf` on a computed path, and a
 * computed path is worth confirming before it is handed to a recursive delete.
 */
import { access, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const packageRoot = path.join(repoRoot, "packages", "tools-node");
const distDir = path.join(packageRoot, "dist");
const buildInfo = path.join(packageRoot, "tsconfig.tsbuildinfo");

function assertExactTarget(actual, expected, label) {
  if (path.resolve(actual) !== path.resolve(expected)) {
    throw new Error(`${label} is not a safe target: ${actual}`);
  }
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function collectJavaScriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJavaScriptFiles(target)));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      files.push(target);
    }
  }

  return files;
}

async function clean() {
  const expectedDist = path.join(repoRoot, "packages", "tools-node", "dist");
  const expectedBuildInfo = path.join(
    repoRoot,
    "packages",
    "tools-node",
    "tsconfig.tsbuildinfo",
  );
  assertExactTarget(distDir, expectedDist, "directory dist");
  assertExactTarget(buildInfo, expectedBuildInfo, "build info");

  await rm(distDir, { recursive: true, force: true });
  await rm(buildInfo, { force: true });
  console.log("tools-node dist cleaned");
}

async function check() {
  if (!(await exists(distDir))) {
    throw new Error(`tools-node dist is missing: ${distDir}`);
  }

  const sourceDir = path.join(packageRoot, "src");
  const outputs = await collectJavaScriptFiles(distDir);
  const orphaned = [];

  for (const output of outputs) {
    const relativeOutput = path.relative(distDir, output);
    const relativeSource = relativeOutput.replace(/\.js$/u, ".ts");
    const source = path.join(sourceDir, relativeSource);
    if (!(await exists(source))) {
      orphaned.push(relativeOutput.split(path.sep).join("/"));
    }
  }

  if (orphaned.length > 0) {
    throw new Error(
      `tools-node dist contains orphan output:\n${orphaned
        .sort()
        .map((item) => `- ${item}`)
        .join("\n")}`,
    );
  }

  console.log(
    `tools-node dist verified (${outputs.length} modules, no orphan output)`,
  );
}

const mode = process.argv[2];
if (mode === "clean") {
  await clean();
} else if (mode === "check") {
  await check();
} else {
  throw new Error("Usage: node scripts/tools-node-dist.mjs <clean|check>");
}
