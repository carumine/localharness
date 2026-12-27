#!/usr/bin/env node
/**
 * Install every LocalHarness surface an end user needs, in one command.
 *
 * This script builds and copies the standalone CLI, packages the VSIX and
 * installs it by hand, then verifies each postcondition before it reports
 * anything:
 *
 *   - the CLI is installed through the same helpers `install:cli` uses, then
 *     executed with `--help` to prove the installed binary really runs;
 *   - the extension is installed with `code --install-extension --force` and
 *     then looked for in `code --list-extensions --show-versions`.
 *
 * A surface that cannot be installed is reported as not installed and the exit
 * code is non-zero. Nothing here claims a success it did not verify.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
  dirname,
  join,
  posix as posixPath,
  resolve,
  win32 as win32Path,
} from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  defaultInstallLayout,
  ensureLinuxPath,
  ensureWindowsUserPath,
  installStandalonePackage,
  writeLinuxLauncher,
} from "./install-cli.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(HERE, "..");

/** Every surface, and the order they are installed in. */
export const SURFACES = ["cli", "vscode"];
export const INSTALL_ORDER = ["cli", "vscode"];

export const INSTALL_ALL_USAGE = `Install the LocalHarness CLI and the VS Code extension in one pass.
Usage: npm run install:all -- [options]

  --only <list>        Surfaces to install: cli, vscode (default: all)
  --skip-build         Reuse the artifacts already built; run no npm build
  --install-dir <dir>  CLI directory (default: the per-user LocalHarness directory)
  --bin-dir <dir>      Linux command directory (default: ~/.local/bin)
  --no-path            Do not modify PATH or a shell startup file
  --dry-run            Print every command and change nothing
  --help, -h           Show this help

Exit code: 0 only when every requested surface is installed and verified.`;

function readManifest(relativePath) {
  return JSON.parse(readFileSync(join(REPOSITORY_ROOT, relativePath), "utf8"));
}

/**
 * The Node versions whose distribution license is vendored in legal/. The
 * standalone executable embeds a copy of the Node that builds it, so only a
 * version whose matching notices ship with this repository may produce one.
 * The list is read from the folder, never written here: vendoring a new
 * license file is the only step a future bump needs.
 */
export function vendoredNodeVersions(directory = join(REPOSITORY_ROOT, "legal")) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .map((name) => /^NODE-(.+)-LICENSE$/u.exec(name)?.[1])
    .filter((version) => version !== undefined)
    .sort();
}

/**
 * Fail before the first compile when the standalone CLI would embed a Node
 * whose license is not vendored. build-standalone.mjs refuses the same thing,
 * but only after every workspace has been built: minutes of waiting for an
 * answer the legal/ folder already had. With --skip-build no standalone
 * build runs, so the running Node does not matter.
 */
export function assertStandaloneNodeLicense({ installable, build, nodeVersion, licenses }) {
  if (!build || !installable.includes("cli") || licenses.includes(nodeVersion)) return;
  throw new Error(
    `the standalone CLI embeds the Node that builds it, and legal/ has no license for Node ${nodeVersion}.\n`
    + `Allowed versions (from legal/): ${licenses.length > 0 ? licenses.join(", ") : "(none vendored)"}.\n`
    + "Switch to one of them, or skip the standalone executable and run the CLI from the build:\n"
    + "  npm run build && node apps/cli/dist/main.js",
  );
}

/**
 * The names this installer depends on, read from the manifests that define
 * them: the artifact names are templates in the packaging configuration, so
 * hardcoding them here would be a second source that can diverge.
 */
export function productContext() {
  const root = readManifest("package.json");
  const extension = readManifest(join("apps", "vscode-extension", "package.json"));
  return {
    version: root.version,
    extensionId: `${extension.publisher}.${extension.name}`,
    extensionVersion: extension.version,
    vsixName: `${extension.name}-${extension.version}.vsix`,
    vsixPattern: /^localharness-vscode-.+\.vsix$/u,
  };
}

/** Refuse a directory swap that could delete an older application. */
export function assertCliDirectorySafe(cliDirectory) {
  const hasLegacyUninstaller = existsSync(join(cliDirectory, "Uninstall LocalHarness.exe"));
  const hasCliManifest = existsSync(join(cliDirectory, "localharness-standalone.manifest.json"));
  if (hasLegacyUninstaller && !hasCliManifest) {
    throw new Error(
      `${cliDirectory} holds an existing LocalHarness application without the CLI manifest.\n`
      + "Choose another --install-dir; the existing application will not be removed.",
    );
  }
}

function takeValue(args, index, name) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("-") || value.trim() === "") {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

/** A misspelled surface must not silently install everything. */
export function parseSurfaceList(value) {
  const requested = value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");
  if (requested.length === 0) {
    throw new Error(`--only requires at least one of: ${SURFACES.join(", ")}`);
  }
  for (const surface of requested) {
    if (!SURFACES.includes(surface)) {
      throw new Error(
        `unknown surface "${surface}"; retired surfaces are no longer available; expected one of: ${SURFACES.join(", ")}`,
      );
    }
  }
  return [...new Set(requested)];
}

/** Strict parsing: an unknown option is an error, not a default. */
export function parseInstallAllArgs(args) {
  const options = { build: true, modifyPath: true, dryRun: false, help: false };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--help" || argument === "-h") return { ...options, help: true };
    if (argument === "--skip-build") {
      options.build = false;
      continue;
    }
    if (argument === "--no-path") {
      options.modifyPath = false;
      continue;
    }
    if (argument === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (argument === "--only" || argument === "--install-dir" || argument === "--bin-dir") {
      const value = takeValue(args, index, argument);
      if (argument === "--only") options.only = parseSurfaceList(value);
      else if (argument === "--install-dir") options.installDirectory = value;
      else options.binDirectory = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown option ${argument}; retired options are no longer available`);
  }
  return options;
}

/** The requested surfaces, in the order they must run. */
export function resolveSurfaces({ only }) {
  const requested = only ?? SURFACES;
  return INSTALL_ORDER.filter((surface) => requested.includes(surface));
}

/** The most recently built artifact matching a pattern, or undefined. */
export function pickNewest(files, pattern) {
  let newest;
  for (const file of files) {
    if (!pattern.test(file.name)) continue;
    if (newest === undefined || file.mtimeMs > newest.mtimeMs) newest = file;
  }
  return newest?.name;
}

function listDirectory(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .map((name) => {
      try {
        return { name, mtimeMs: statSync(join(directory, name)).mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((entry) => entry !== undefined);
}

/** The expected artifact, or the newest one that matches, or nothing. */
export function locateArtifact({ directory, expectedName, pattern }) {
  if (expectedName !== undefined && existsSync(join(directory, expectedName))) {
    return join(directory, expectedName);
  }
  const newest = pickNewest(listDirectory(directory), pattern);
  return newest === undefined ? undefined : join(directory, newest);
}

/** Where the VS Code CLI usually is, in the order it should be tried. */
export function codeCliCandidates({ platform, env, pathValue }) {
  const names = platform === "win32" ? ["code.cmd", "code.exe", "code"] : ["code"];
  // The joiner and the PATH separator both follow the target platform, not the
  // host running this code: taking the separator from the host splits a Windows
  // PATH at its drive letter when the test runs on Linux, which is how
  // "C:\Tools\bin" became "C\code.cmd" in CI.
  const targetPath = platform === "win32" ? win32Path : posixPath;
  const joinFor = targetPath.join;
  const candidates = [];
  for (const directory of (pathValue ?? "").split(targetPath.delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(joinFor(directory, name));
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? joinFor(env.USERPROFILE ?? homedir(), "AppData", "Local");
    candidates.push(joinFor(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"));
    for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
      if (root) candidates.push(joinFor(root, "Microsoft VS Code", "bin", "code.cmd"));
    }
  }
  return candidates;
}

export function exitCodeFor(results) {
  const unfinished = results.filter((result) => result.status !== "installed");
  return unfinished.length === 0 ? 0 : 1;
}

export function formatSummary(results) {
  const width = Math.max(...results.map((result) => result.surface.length), 7);
  const lines = ["", "LocalHarness install summary"];
  for (const result of results) {
    const label = result.surface.padEnd(width, " ");
    const status = result.status === "installed"
      ? "installed".padEnd("not installed".length, " ")
      : result.status.toLocaleUpperCase();
    lines.push(`  ${label} : ${status} -> ${result.detail}`);
  }
  return lines.join("\n");
}

/** The closing hint names only what was actually installed. */
export function nextStepMessage({ results }) {
  const installed = (surface) =>
    results.some((result) => result.surface === surface && result.status === "installed");
  const steps = [];
  if (installed("cli")) steps.push("open a new terminal and run `localharness` inside your project");
  if (installed("vscode")) steps.push("restart VS Code to load the extension");
  if (steps.length === 0) return "";
  return `\nNext: ${steps.join("; ")}.\n`;
}

// --- process helpers --------------------------------------------------------

/**
 * Locate npm's own JavaScript entry point, so npm can be run without a shell.
 *
 * On Windows `npm` is `npm.cmd`, and going through a batch file is what makes
 * this fragile: since the fix for CVE-2024-27980 Node refuses to `execFile` a
 * `.cmd` at all, and handing it to `cmd.exe` under its own name makes npm's
 * `%~dp0` resolve against the *current directory* rather than the directory
 * npm actually lives in — npm then looks for `npm-cli.js` inside this
 * repository and dies with MODULE_NOT_FOUND.
 *
 * Running `npm-cli.js` with the Node binary already executing this script has
 * none of those failure modes, and it guarantees the npm that builds the
 * artifacts is the one paired with this Node.
 */
function npmEntryPoint() {
  const fromNpm = process.env.npm_execpath;
  if (fromNpm && fromNpm.endsWith(".js") && existsSync(fromNpm)) return fromNpm;
  const bundled = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(bundled) ? bundled : undefined;
}

function npmArguments(...args) {
  const entryPoint = npmEntryPoint();
  if (entryPoint) return [process.execPath, [entryPoint, ...args]];
  // No resolvable entry point: fall back to the command on PATH. On Windows
  // `batchLauncher` still routes `npm.cmd` through `cmd.exe`.
  return process.platform === "win32" ? ["npm.cmd", args] : ["npm", args];
}

/**
 * Quote one argument the way `CommandLineToArgvW` will read it back: wrap it in
 * double quotes, escape any embedded quote, and double the backslashes that
 * precede one so they stay literal.
 */
function quoteForCmd(value) {
  const escaped = String(value)
    .replace(/(\\*)"/gu, '$1$1\\"')
    .replace(/(\\*)$/u, "$1$1");
  return `"${escaped}"`;
}

/**
 * Rewrite a Windows batch launcher into an explicit `cmd.exe` invocation.
 *
 * `npm` and the VS Code CLI are `.cmd` files on Windows, and since the fix for
 * CVE-2024-27980 Node refuses to run one through `execFile` without a shell:
 * every Node version this project supports otherwise fails the install with
 * `spawnSync npm.cmd EINVAL`. The `shell: true` escape hatch is not usable
 * here either — it concatenates arguments instead of escaping them (DEP0190),
 * and these arguments are artifact paths that contain spaces.
 *
 * So the batch file is handed to `cmd.exe` with every argument quoted here
 * rather than by a shell. Both spawn helpers go through this, so the rule has
 * one home and applies to every command this script launches.
 *
 * The quoting has to be the only quoting: `windowsVerbatimArguments` stops Node
 * from quoting the already-quoted line a second time, which is what turns
 * `"npm.cmd" "run" "build"` into a single unrunnable token.
 */
function batchLauncher(command, args) {
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/iu.test(command)) {
    return [command, args, {}];
  }
  const line = [command, ...args].map(quoteForCmd).join(" ");
  // `/d` skips any AutoRun command; `/s` strips the outer quotes of the line.
  return [
    "cmd.exe",
    ["/d", "/s", "/c", `"${line}"`],
    { windowsVerbatimArguments: true },
  ];
}

function run(command, args) {
  process.stdout.write(`\n$ ${command} ${args.join(" ")}\n`);
  const [file, fileArgs, spawnOptions] = batchLauncher(command, args);
  execFileSync(file, fileArgs, { cwd: REPOSITORY_ROOT, stdio: "inherit", ...spawnOptions });
}

function runNpm(...args) {
  const [command, commandArgs] = npmArguments(...args);
  run(command, commandArgs);
}

function capture(command, args, env) {
  try {
    const [file, fileArgs, spawnOptions] = batchLauncher(command, args);
    const stdout = execFileSync(file, fileArgs, {
      ...spawnOptions,
      cwd: REPOSITORY_ROOT,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: env === undefined ? process.env : { ...process.env, ...env },
    });
    return { ok: true, stdout };
  } catch (error) {
    return {
      ok: false,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// --- surfaces ---------------------------------------------------------------

function buildPhase({ surfaces, build }) {
  if (!build) return;
  runNpm("run", "build");
  if (surfaces.includes("cli")) runNpm("run", "build:standalone");
  if (surfaces.includes("vscode")) runNpm("run", "package", "-w", "localharness-vscode");
}

function requireArtifact(path, surface, command) {
  if (path !== undefined && existsSync(path)) return path;
  throw new Error(
    `${surface} artifact not found: ${path ?? "(none)"}\n`
    + `Build it first with: npm ${command.join(" ")} (or drop --skip-build)`,
  );
}

/** Locate artifacts at the moment they are needed (a build may have just created them). */
function resolveArtifacts(context) {
  return {
    cli: join(REPOSITORY_ROOT, "dist-standalone"),
    vscode: locateArtifact({
      directory: join(REPOSITORY_ROOT, "apps", "vscode-extension"),
      expectedName: context.vsixName,
      pattern: context.vsixPattern,
    }),
  };
}

function installCli({ layout, options, cliDirectory, dryRun }) {
  if (dryRun) {
    return `would copy ${join(REPOSITORY_ROOT, "dist-standalone")} to ${cliDirectory}`
      + (options.modifyPath ? " and add it to PATH" : " without touching PATH");
  }
  const installed = installStandalonePackage({
    sourceDirectory: join(REPOSITORY_ROOT, "dist-standalone"),
    installDirectory: cliDirectory,
    platform: layout.platform,
  });

  let command = installed.executable;
  let pathChanged = false;
  let profile;
  if (layout.platform === "win32") {
    if (options.modifyPath) pathChanged = ensureWindowsUserPath(cliDirectory);
  } else {
    const binDirectory = resolve(options.binDirectory ?? layout.commandDirectory);
    command = writeLinuxLauncher(cliDirectory, binDirectory);
    if (options.modifyPath) {
      const result = ensureLinuxPath({ binDirectory });
      pathChanged = result.changed;
      profile = result.profile;
    }
  }

  // The postcondition is the installed binary running, not the copy succeeding.
  const probe = capture(command, ["--help"]);
  // "Usage: localharness …" on one line, or a "Usage" heading with the
  // command on the next one (the sectioned help).
  if (!probe.ok || !/Usage:?\s+localharness\b/u.test(probe.stdout)) {
    throw new Error(
      `${command} --help did not print the usage text`
      + (probe.ok ? "" : `: ${probe.message}`),
    );
  }
  const notes = [`--help verified`];
  if (installed.previousLeftAt) notes.push(`old copy left at ${installed.previousLeftAt}`);
  if (pathChanged) notes.push(profile ? `PATH added in ${profile}` : "user PATH updated");
  return `${command} (${notes.join("; ")})`;
}

function installVsCode({ context, artifact, dryRun }) {
  const codeCli = codeCliCandidates({
    platform: process.platform,
    env: process.env,
    pathValue: process.env.PATH ?? process.env.Path,
  }).find((candidate) => existsSync(candidate));
  if (codeCli === undefined) {
    throw new Error(
      "the VS Code CLI (code) was not found on this machine.\n"
      + `Install VS Code, or install the extension from inside it: Extensions > ... > Install from VSIX > ${artifact}`,
    );
  }
  if (dryRun) return `would run "${codeCli}" --install-extension "${artifact}" --force`;

  run(codeCli, ["--install-extension", artifact, "--force"]);
  const listed = capture(codeCli, ["--list-extensions", "--show-versions"]);
  const wanted = `${context.extensionId}@${context.extensionVersion}`.toLocaleLowerCase();
  const found = listed.stdout
    .split(/\r?\n/u)
    .some((line) => line.trim().toLocaleLowerCase() === wanted);
  if (!found) {
    throw new Error(
      `${context.extensionId}@${context.extensionVersion} is not listed by`
      + ` "${codeCli}" --list-extensions --show-versions; the installation is not verified`,
    );
  }
  return `${wanted} in ${codeCli}`;
}

// --- entry point ------------------------------------------------------------

function main() {
  const options = parseInstallAllArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${INSTALL_ALL_USAGE}\n`);
    return;
  }
  const platform = process.platform;
  if (platform !== "win32" && platform !== "linux") {
    throw new Error(`install:all supports Windows and Linux, not ${platform}`);
  }
  const context = productContext();
  const layout = defaultInstallLayout({ platform });
  const cliDirectory = resolve(options.installDirectory ?? layout.installDirectory);
  const installable = resolveSurfaces({ only: options.only });
  if (installable.length === 0) {
    throw new Error(`nothing to install; --only accepts: ${SURFACES.join(", ")}`);
  }
  if (installable.includes("cli")) assertCliDirectorySafe(cliDirectory);
  // Before any compiling: the standalone build would refuse this Node only
  // after every workspace had been built.
  assertStandaloneNodeLicense({
    installable,
    build: options.build,
    nodeVersion: process.version.slice(1),
    licenses: vendoredNodeVersions(),
  });

  let artifacts = resolveArtifacts(context);

  if (options.dryRun) {
    const lines = [`install:all dry run (${platform})`, `  surfaces : ${installable.join(", ") || "(none)"}`];
    if (options.build) {
      lines.push("  build    : npm run build"
        + (installable.includes("cli") ? ", npm run build:standalone" : "")
        + (installable.includes("vscode") ? ", npm run package -w localharness-vscode" : ""));
    } else {
      lines.push("  build    : skipped (--skip-build)");
    }
    for (const surface of installable) {
      const artifact = artifacts[surface];
      const state = artifact === undefined
        ? "missing"
        : existsSync(artifact) ? "present" : "missing";
      lines.push(`  ${surface.padEnd(8, " ")}: ${artifact ?? "(no artifact found)"} [${state}]`);
    }
    lines.push(`  cli directory      : ${cliDirectory}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  buildPhase({ surfaces: installable, build: options.build });

  // Artifact discovery before the build is useful to the dry run, but a fresh
  // clone has none yet. Resolve again after building, then require every
  // requested output regardless of whether it came from this run or --skip-build.
  artifacts = resolveArtifacts(context);
  if (installable.includes("cli")) {
    requireArtifact(artifacts.cli, "cli", ["run", "build:standalone"]);
  }
  if (installable.includes("vscode")) {
    artifacts.vscode = requireArtifact(
      artifacts.vscode,
      "vscode",
      ["run", "package", "-w", "localharness-vscode"],
    );
  }
  const results = [];
  for (const surface of installable) {
    process.stdout.write(`\n=== ${surface} ===\n`);
    try {
      let detail;
      if (surface === "cli") {
        detail = installCli({ layout, options, cliDirectory, dryRun: false });
      } else {
        detail = installVsCode({ context, artifact: artifacts.vscode, dryRun: false });
      }
      results.push({ surface, status: "installed", detail });
    } catch (error) {
      results.push({
        surface,
        status: "not installed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  process.stdout.write(`${formatSummary(results)}\n`);
  const exitCode = exitCodeFor(results);
  if (exitCode === 0) {
    process.stdout.write(nextStepMessage({ results }));
  } else {
    process.stdout.write(
      "\nAt least one requested surface is not installed. The lines above say which"
      + " one, and why; re-run with --only <surface> after fixing it.\n",
    );
  }
  process.exitCode = exitCode;
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(
      `install:all failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
