#!/usr/bin/env node
/**
 * A versioned baseline for the three things that grow without anyone deciding
 * to grow them: the public API of each package, the runtime dependencies, and
 * the size of the shipped bundles.
 *
 * None of these is a defect on its own. The point is that each one changes for
 * a reason, and the reason should be visible in a diff. An export added to
 * make one test convenient, a dependency pulled in for one helper, a bundle
 * that doubled — those are the changes nobody notices until the day they
 * matter, which is why they belong in a file that has to be updated on purpose.
 *
 *   node scripts/api-baseline.mjs           # rewrite the baseline
 *   node scripts/api-baseline.mjs --check   # fail on any drift
 *
 * The export list is the RUNTIME namespace of each built package: types are
 * erased by then and are not part of it. That is a real limit, stated rather
 * than hidden — a type-only addition passes this gate.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = path.join(REPO_ROOT, "api-baseline.json");

/** Packages whose public surface is worth watching, in dependency order. */
const PACKAGES = [
  "protocol",
  "core",
  "lsp-bridge",
  "provider-llamacpp",
  "provider-anthropic",
  "syntax-tree",
  "tools-node",
  "host",
  "markdown",
];

/**
 * Everything the product is allowed to depend on at runtime. Three external
 * packages, each deliberate: a YAML parser, the tree-sitter runtime, and
 * undici — the HTTP client Node's own fetch is built on, named so that the
 * provider can give a streaming request its own header and body timeouts
 * (the default 300 s abandoned every long prompt; see provider-llamacpp's
 * transport.ts). Anything else has to be argued for here first.
 */
const ALLOWED_EXTERNAL = new Set(["yaml", "web-tree-sitter", "undici", "@anthropic-ai/sdk"]);

/**
 * Who may depend on whom. The graph is a layering, not a suggestion: protocol
 * and syntax-tree at the bottom with no dependencies of their own, core and the
 * bridges above them, tools-node above those, host last. An arrow that is not
 * here is a design change, and a design change should be argued for in this
 * file before it appears in a package.json.
 */
const LAYERS = {
  protocol: [],
  // Native engine transport is a leaf adapter: host may observe its shadow
  // projection, while policy and tool execution remain inside Rust.
  "syntax-tree": [],
  core: ["protocol"],
  "lsp-bridge": ["protocol"],
  "provider-llamacpp": ["protocol"],
  "provider-anthropic": ["protocol", "core"],
  "tools-node": ["protocol", "core", "lsp-bridge", "syntax-tree"],
  host: ["protocol", "core", "lsp-bridge", "provider-llamacpp", "provider-anthropic", "tools-node"],
  // Browser-side and a leaf: the chat surfaces render answers with it, and it
  // must never learn about the agent, the transcript or the host.
  markdown: [],
};

/**
 * Runtime artifacts a user actually downloads. The extension is one esbuild
 * bundle, so its size is the bundle itself. `transitive` stays supported for
 * a native-ESM entry, whose size is the reachable relative module graph:
 * measuring one file made a behavior-preserving module extraction look like a
 * product shrink while silently ignoring the new sibling loaded with it.
 */
const BUNDLES = [
  { entry: "apps/vscode-extension/dist/extension.js", transitive: false },
];

async function javascriptClosureBytes(entry) {
  const pending = [entry];
  const visited = new Set();
  let bytes = 0;
  while (pending.length > 0) {
    const current = path.resolve(pending.pop());
    if (visited.has(current)) continue;
    visited.add(current);
    const source = await readFile(current, "utf8");
    bytes += (await stat(current)).size;
    for (const match of source.matchAll(
      /(?:from\s*|import\s*\(\s*|import\s*)["'](\.[^"']+\.js)["']/gu,
    )) {
      pending.push(path.resolve(path.dirname(current), match[1]));
    }
  }
  return bytes;
}

async function collect() {
  const exportsByPackage = {};
  const dependenciesByPackage = {};
  for (const name of PACKAGES) {
    const entry = path.join(REPO_ROOT, "packages", name, "dist", "index.js");
    const module = await import(pathToFileURL(entry).href);
    // Node 24 adds a "module.exports" key to an ES module namespace (require(esm) interop); Node 22 does not.
    // It is not part of the package's API: leave it out so the baseline is the same on every supported Node.
    exportsByPackage[name] = Object.keys(module).filter((key) => key !== "module.exports").sort();
    const manifest = JSON.parse(
      await readFile(path.join(REPO_ROOT, "packages", name, "package.json"), "utf8"),
    );
    dependenciesByPackage[name] = Object.keys(manifest.dependencies ?? {}).sort();
  }

  const bundles = {};
  for (const bundle of BUNDLES) {
    const relative = bundle.entry;
    try {
      const entry = path.join(REPO_ROOT, relative);
      const bytes = bundle.transitive
        ? await javascriptClosureBytes(entry)
        : (await stat(entry)).size;
      bundles[relative] = Math.round(bytes / 1024);
    } catch {
      bundles[relative] = null; // not built: recorded as absent, never as zero
    }
  }

  return { exports: exportsByPackage, dependencies: dependenciesByPackage, bundles };
}

/**
 * Layering violations, of the two kinds a package.json alone cannot show.
 *
 * A declared dependency outside the allow-list is the loud kind. The quiet kind
 * is a deep import — `@localharness/core/dist/turn/messages.js` — which reaches
 * past the index into a module the owning package never published, and keeps
 * working until that module moves. Subpaths a package declares in its own
 * `exports` map are legitimate and allowed; anything else is not.
 */
async function layeringViolations(current) {
  const { readdir } = await import("node:fs/promises");
  const problems = [];
  const subpaths = {};
  for (const name of PACKAGES) {
    const manifest = JSON.parse(
      await readFile(path.join(REPO_ROOT, "packages", name, "package.json"), "utf8"),
    );
    subpaths[name] = Object.keys(manifest.exports ?? { ".": {} });
  }

  for (const [name, declared] of Object.entries(current.dependencies)) {
    const allowed = LAYERS[name];
    if (!allowed) continue;
    for (const dependency of declared) {
      if (!dependency.startsWith("@localharness/")) continue;
      const target = dependency.slice("@localharness/".length);
      if (!allowed.includes(target)) {
        problems.push(`${name} dichiara @localharness/${target}, fuori dal suo livello`);
      }
    }
  }

  const walk = async (directory, found) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (["node_modules", "dist"].includes(entry.name)) continue;
        await walk(full, found);
      } else if (/\.(ts|mts|mjs|js)$/u.test(entry.name)) {
        found.push([full, await readFile(full, "utf8")]);
      }
    }
    return found;
  };

  for (const name of PACKAGES) {
    const sources = await walk(path.join(REPO_ROOT, "packages", name, "src"), []);
    for (const [file, text] of sources) {
      for (const match of text.matchAll(/["']@localharness\/([a-z-]+)(\/[^"']*)?["']/gu)) {
        const target = match[1];
        const subpath = match[2] ? `.${match[2]}` : ".";
        const allowed = LAYERS[name] ?? [];
        const relative = path.relative(REPO_ROOT, file).replaceAll("\\", "/");
        if (target !== name && !allowed.includes(target)) {
          problems.push(`${relative} importa @localharness/${target}, fuori dal livello di ${name}`);
        }
        if (!(subpaths[target] ?? ["."]).includes(subpath)) {
          problems.push(`${relative} imports the unpublished subpath ${target}${match[2] ?? ""}`);
        }
      }
    }
  }
  return problems;
}

/** Dependencies outside the allow-list are a finding on their own. */
function foreignDependencies(current) {
  const found = [];
  for (const [name, dependencies] of Object.entries(current.dependencies)) {
    for (const dependency of dependencies) {
      if (dependency.startsWith("@localharness/")) continue;
      if (!ALLOWED_EXTERNAL.has(dependency)) found.push(`${name} -> ${dependency}`);
    }
  }
  return found;
}

function diff(baseline, current) {
  const problems = [];
  for (const name of PACKAGES) {
    const before = new Set(baseline.exports[name] ?? []);
    const after = new Set(current.exports[name] ?? []);
    const added = [...after].filter((symbol) => !before.has(symbol));
    const removed = [...before].filter((symbol) => !after.has(symbol));
    if (added.length) problems.push(`${name}: new exports ${added.join(", ")}`);
    if (removed.length) problems.push(`${name}: removed exports ${removed.join(", ")}`);

    const dependenciesBefore = (baseline.dependencies[name] ?? []).join(", ");
    const dependenciesAfter = (current.dependencies[name] ?? []).join(", ");
    if (dependenciesBefore !== dependenciesAfter) {
      problems.push(`${name}: dependencies ${dependenciesBefore} -> ${dependenciesAfter}`);
    }
  }
  for (const [file, size] of Object.entries(current.bundles)) {
    const before = baseline.bundles[file];
    if (before === undefined || before === null || size === null) continue;
    // A tolerance, because a bundle moves a little for honest reasons; 10% is
    // the point where "a little" stops being an explanation.
    const tolerance = Math.max(8, Math.round(before * 0.1));
    if (Math.abs(size - before) > tolerance) {
      problems.push(`${file}: ${before} KiB -> ${size} KiB`);
    }
  }
  return problems;
}

/**
 * Exports no one outside the owning package ever names.
 *
 * Deliberately a REPORT and not a gate. A textual search cannot see a dynamic
 * access or a re-export chain, and the census already says what a report full
 * of false positives is worth: not a gate. It is still the cheapest way to ask
 * "who uses this?" about a hundred-symbol surface, and the answers are meant
 * to be read by a person, one at a time.
 *
 * Consumers outside this repository must be passed with --consumers <path>, or
 * the report lies by omission: an external benchmark imports five of these
 * packages through a file: dependency and would not be seen at all.
 */
async function unusedExports(current, extraRoots) {
  const { readdir } = await import("node:fs/promises");
  const roots = ["packages", "apps", "test", "scripts"];
  const sources = [];
  const walk = async (directory) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (["node_modules", "dist", ".tmp", ".vscode-test"].includes(entry.name)) continue;
        await walk(full);
      } else if (/\.(ts|mts|mjs|cjs|js)$/u.test(entry.name)) {
        sources.push(full);
      }
    }
  };
  for (const root of roots) await walk(path.join(REPO_ROOT, root));
  for (const root of extraRoots) await walk(path.resolve(REPO_ROOT, root));

  const texts = new Map();
  for (const file of sources) texts.set(file, await readFile(file, "utf8"));

  const report = {};
  for (const [name, symbols] of Object.entries(current.exports)) {
    const owned = path.join(REPO_ROOT, "packages", name) + path.sep;
    const orphans = symbols.filter((symbol) => {
      const pattern = new RegExp(`\\b${symbol}\\b`, "u");
      for (const [file, text] of texts) {
        if (file.startsWith(owned)) continue;
        if (pattern.test(text)) return false;
      }
      return true;
    });
    if (orphans.length > 0) report[name] = orphans;
  }
  return report;
}

const current = await collect();

if (process.argv.includes("--unused")) {
  const consumers = process.argv
    .flatMap((argument, index) => (argument === "--consumers" ? [process.argv[index + 1]] : []))
    .filter((value) => typeof value === "string");
  const report = await unusedExports(current, consumers);
  if (consumers.length === 0) {
    console.log(
      "api-baseline: no external consumer declared; an external benchmark " +
        "si aggiunge con --consumers <benchmark-source>",
    );
  }
  const total = Object.values(report).reduce((sum, list) => sum + list.length, 0);
  if (total === 0) {
    console.log("api-baseline: no export without external consumers");
  } else {
    console.log(
      `api-baseline: ${total} exports with no consumer outside their package (report, not a gate)`,
    );
    for (const [name, symbols] of Object.entries(report)) {
      console.log(`  ${name}: ${symbols.join(", ")}`);
    }
  }
  process.exit(0);
}

const layering = await layeringViolations(current);
if (layering.length > 0) {
  console.error("api-baseline: layering violations");
  for (const problem of layering) console.error(`  - ${problem}`);
  process.exit(1);
}

const foreign = foreignDependencies(current);
if (foreign.length > 0) {
  console.error("api-baseline: dependencies outside the allow-list");
  for (const entry of foreign) console.error(`  - ${entry}`);
  process.exit(1);
}

if (process.argv.includes("--check")) {
  let baseline;
  try {
    baseline = JSON.parse(await readFile(BASELINE, "utf8"));
  } catch {
    console.error("api-baseline: api-baseline.json is missing; run the script without --check");
    process.exit(1);
  }
  const problems = diff(baseline, current);
  if (problems.length > 0) {
    console.error("api-baseline: the surface changed without updating the baseline");
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error("\nIf the change is intended: node scripts/api-baseline.mjs");
    process.exit(1);
  }
  const total = Object.values(current.exports).reduce((sum, list) => sum + list.length, 0);
  console.log(`api-baseline: ${total} exports, dependencies and bundle unchanged`);
} else {
  await writeFile(BASELINE, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  const total = Object.values(current.exports).reduce((sum, list) => sum + list.length, 0);
  console.log(`api-baseline: wrote ${total} exports to api-baseline.json`);
}
