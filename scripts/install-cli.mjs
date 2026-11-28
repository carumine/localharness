#!/usr/bin/env node
/**
 * Install the standalone CLI for the current user.
 *
 * The installed command never points back into the checkout: the complete
 * standalone package is copied to a stable per-user directory first. Windows
 * adds that directory to the user PATH. Linux puts a tiny launcher in
 * ~/.local/bin and, when necessary, adds that directory to the active shell's
 * startup file. Neither path needs administrator privileges.
 */

import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  join,
  posix as posixPath,
  relative,
  resolve,
  sep,
  win32 as windowsPath,
} from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(HERE, "..");
const PROFILE_START = "# >>> LocalHarness CLI >>>";
const PROFILE_END = "# <<< LocalHarness CLI <<<";
const LAUNCHER_MARKER = "# Installed by LocalHarness CLI.";

export const INSTALL_USAGE = `Install the LocalHarness standalone CLI for the current user.
Usage: node scripts/install-cli.mjs [options]

  --source <dir>       Standalone package (default: dist-standalone)
  --install-dir <dir>  Override the per-user installation directory
  --bin-dir <dir>      Linux command directory (default: ~/.local/bin)
  --no-path            Do not modify PATH or a shell startup file
  --help, -h           Show this help

Environment overrides: LOCALHARNESS_INSTALL_DIR, LOCALHARNESS_BIN_DIR.`;

function takeValue(args, index, name) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("-") || value.trim() === "") {
    throw new Error(`${name} requires a directory`);
  }
  return value;
}

/** Strict parsing keeps a misspelled install target from silently using the default. */
export function parseInstallArgs(args) {
  const options = { modifyPath: true, help: false };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--help" || argument === "-h") return { ...options, help: true };
    if (argument === "--no-path") {
      options.modifyPath = false;
      continue;
    }
    if (argument === "--source" || argument === "--install-dir" || argument === "--bin-dir") {
      const value = takeValue(args, index, argument);
      if (argument === "--source") options.sourceDirectory = value;
      else if (argument === "--install-dir") options.installDirectory = value;
      else options.binDirectory = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown option ${argument}`);
  }
  return options;
}

/** Platform defaults are pure so Windows and Linux layouts are testable anywhere. */
export function defaultInstallLayout({
  platform = process.platform,
  env = process.env,
  homeDirectory = homedir(),
} = {}) {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA
      ?? windowsPath.join(homeDirectory, "AppData", "Local");
    const installDirectory = env.LOCALHARNESS_INSTALL_DIR
      ?? windowsPath.join(localAppData, "Programs", "LocalHarness");
    return {
      platform,
      installDirectory: windowsPath.resolve(installDirectory),
      commandDirectory: windowsPath.resolve(installDirectory),
      executableName: "localharness.exe",
    };
  }
  if (platform === "linux") {
    const dataHome = env.XDG_DATA_HOME ?? posixPath.join(homeDirectory, ".local", "share");
    const installDirectory = env.LOCALHARNESS_INSTALL_DIR ?? posixPath.join(dataHome, "localharness");
    const commandDirectory = env.LOCALHARNESS_BIN_DIR
      ?? posixPath.join(homeDirectory, ".local", "bin");
    return {
      platform,
      installDirectory: posixPath.resolve(installDirectory),
      commandDirectory: posixPath.resolve(commandDirectory),
      executableName: "localharness",
    };
  }
  throw new Error(`unsupported platform ${platform}: install:cli supports Windows and Linux`);
}

function containsPath(parent, child) {
  const difference = relative(parent, child);
  return difference === "" || (difference !== ".." && !difference.startsWith(`..${sep}`));
}

function requireFile(path, description) {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`${description} not found: ${path}`);
  }
}

function renameWithRetry(source, destination, platform) {
  const attempts = platform === "win32" ? 20 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      const retryable = platform === "win32"
        && error instanceof Error
        && "code" in error
        && ["EACCES", "EBUSY", "EPERM"].includes(error.code);
      if (!retryable || attempt === attempts - 1) throw error;
      // Windows Defender can briefly hold a freshly copied SEA executable.
      // A bounded wait preserves the atomic directory swap without turning a
      // transient scanner lock into a half-installed package.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** Refuse incomplete artifacts before touching an existing installation. */
export function validateStandalonePackage(sourceDirectory, platform = process.platform) {
  const source = resolve(sourceDirectory);
  const executableName = platform === "win32" ? "localharness.exe" : "localharness";
  requireFile(join(source, executableName), "standalone executable");
  requireFile(
    join(source, "syntax-wasm", "web-tree-sitter.wasm"),
    "Tree-sitter runtime",
  );
  requireFile(
    join(source, "localharness-standalone.manifest.json"),
    "standalone manifest",
  );
  requireFile(join(source, "LOCALHARNESS-LICENSE"), "LocalHarness license");
  requireFile(join(source, "NODE-LICENSE"), "Node runtime license");
  requireFile(join(source, "THIRD_PARTY_NOTICES.md"), "third-party notices");
  return { source, executableName };
}

/**
 * Copy through a sibling staging directory and swap only after the complete
 * package exists. A failed update therefore leaves the previous install in
 * place instead of mixing files from two builds.
 */
export function installStandalonePackage({
  sourceDirectory,
  installDirectory,
  platform = process.platform,
}) {
  const { source, executableName } = validateStandalonePackage(sourceDirectory, platform);
  const target = resolve(installDirectory);
  if (containsPath(source, target) || containsPath(target, source)) {
    throw new Error("source and install directories must not contain one another");
  }

  const parent = dirname(target);
  const token = `${process.pid}-${Date.now()}`;
  const staging = join(parent, `.${basename(target)}.installing-${token}`);
  const previous = join(parent, `.${basename(target)}.previous-${token}`);
  mkdirSync(parent, { recursive: true });

  let movedPrevious = false;
  try {
    cpSync(source, staging, { recursive: true, force: false, errorOnExist: true });
    if (platform !== "win32") chmodSync(join(staging, executableName), 0o755);
    if (existsSync(target)) {
      renameWithRetry(target, previous, platform);
      movedPrevious = true;
    }
    renameWithRetry(staging, target, platform);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (movedPrevious && !existsSync(target) && existsSync(previous)) {
      renameWithRetry(previous, target, platform);
    }
    throw error;
  }

  let previousLeftAt;
  if (movedPrevious) {
    try {
      rmSync(previous, { recursive: true, force: true });
    } catch {
      // A running old executable can keep the backup locked on Windows. The
      // new install is already complete, so report the recoverable leftover.
      previousLeftAt = previous;
    }
  }
  return {
    executable: join(target, executableName),
    installDirectory: target,
    previousLeftAt,
  };
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** The wrapper executes the real binary, so its adjacent WASM directory stays visible. */
export function writeLinuxLauncher(installDirectory, binDirectory) {
  const commandDirectory = resolve(binDirectory);
  const launcher = join(commandDirectory, "localharness");
  if (existsSync(launcher)) {
    let existing = "";
    try {
      existing = readFileSync(launcher, "utf8");
    } catch {
      throw new Error(`refusing to replace non-LocalHarness command: ${launcher}`);
    }
    if (!existing.includes(LAUNCHER_MARKER)) {
      throw new Error(`refusing to replace non-LocalHarness command: ${launcher}`);
    }
  }
  mkdirSync(commandDirectory, { recursive: true });
  const executable = join(resolve(installDirectory), "localharness");
  const body = `#!/bin/sh\n${LAUNCHER_MARKER}\nexec ${shellQuote(executable)} "$@"\n`;
  const temporary = join(commandDirectory, `.localharness-launcher-${process.pid}-${Date.now()}`);
  writeFileSync(temporary, body, { encoding: "utf8", mode: 0o755, flag: "wx" });
  chmodSync(temporary, 0o755);
  if (existsSync(launcher)) rmSync(launcher, { force: true });
  renameSync(temporary, launcher);
  return launcher;
}

function pathContains(pathValue, directory, delimiter, ignoreCase) {
  const wanted = resolve(directory).replace(/[\\/]+$/u, "");
  return (pathValue ?? "")
    .split(delimiter)
    .filter(Boolean)
    .some((entry) => {
      const candidate = resolve(entry).replace(/[\\/]+$/u, "");
      return ignoreCase
        ? candidate.toLocaleLowerCase() === wanted.toLocaleLowerCase()
        : candidate === wanted;
    });
}

export function linuxProfilePath(homeDirectory, shell = "") {
  const name = basename(shell);
  if (name === "bash") return join(homeDirectory, ".bashrc");
  if (name === "zsh") return join(homeDirectory, ".zshrc");
  if (name === "fish") return join(homeDirectory, ".config", "fish", "config.fish");
  return join(homeDirectory, ".profile");
}

/** Add one marked, idempotent PATH block to the shell used by new terminals. */
export function ensureLinuxPath({
  binDirectory,
  homeDirectory = homedir(),
  shell = process.env.SHELL ?? "",
  currentPath = process.env.PATH ?? "",
}) {
  const directory = resolve(binDirectory);
  if (pathContains(currentPath, directory, ":", false)) {
    return { changed: false, profile: undefined };
  }
  const profile = linuxProfilePath(homeDirectory, shell);
  mkdirSync(dirname(profile), { recursive: true });
  const existing = existsSync(profile) ? readFileSync(profile, "utf8") : "";
  if (existing.includes(PROFILE_START)) {
    if (!existing.includes(directory)) {
      throw new Error(
        `${profile} already has a LocalHarness PATH block for another directory; update it manually`,
      );
    }
    return { changed: false, profile };
  }

  const isFish = basename(shell) === "fish";
  const body = isFish
    ? `${PROFILE_START}\nfish_add_path --global --move ${shellQuote(directory)}\n${PROFILE_END}\n`
    : `${PROFILE_START}\ncase ":\${PATH}:" in\n  *${shellQuote(`:${directory}:`)}*) ;;\n  *) PATH=${shellQuote(directory)}:"\${PATH}"; export PATH ;;\nesac\n${PROFILE_END}\n`;
  const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
  appendFileSync(profile, `${separator}${body}`, "utf8");
  return { changed: true, profile };
}

/** Use .NET's user-environment API: unlike setx it does not truncate long PATH values. */
export function ensureWindowsUserPath(installDirectory) {
  const directory = resolve(installDirectory);
  if (pathContains(process.env.PATH, directory, ";", true)) return false;
  const script = [
    "$target = $env:LOCALHARNESS_PATH_ENTRY",
    "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "$parts = if ([string]::IsNullOrWhiteSpace($current)) { @() } else { @($current -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) }",
    "$normalizedTarget = [Environment]::ExpandEnvironmentVariables($target).TrimEnd([char[]]'\\/')",
    "$present = $false",
    "foreach ($part in $parts) { if ([Environment]::ExpandEnvironmentVariables($part).Trim().TrimEnd([char[]]'\\/') -ieq $normalizedTarget) { $present = $true } }",
    "if ($present) { Write-Output 'unchanged'; exit 0 }",
    "$next = if ($parts.Count -eq 0) { $target } else { ($parts -join ';') + ';' + $target }",
    "[Environment]::SetEnvironmentVariable('Path', $next, 'User')",
    "Write-Output 'changed'",
  ].join("; ");
  const output = execFileSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, LOCALHARNESS_PATH_ENTRY: directory },
    },
  );
  return output.trim() === "changed";
}

function main() {
  const options = parseInstallArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${INSTALL_USAGE}\n`);
    return;
  }
  const defaults = defaultInstallLayout();
  if (defaults.platform === "win32" && options.binDirectory !== undefined) {
    throw new Error("--bin-dir is available only on Linux");
  }
  const sourceDirectory = resolve(options.sourceDirectory ?? join(REPOSITORY_ROOT, "dist-standalone"));
  const installDirectory = resolve(options.installDirectory ?? defaults.installDirectory);
  const binDirectory = defaults.platform === "win32"
    ? installDirectory
    : resolve(options.binDirectory ?? defaults.commandDirectory);
  const installed = installStandalonePackage({
    sourceDirectory,
    installDirectory,
    platform: defaults.platform,
  });

  let command;
  let pathChanged = false;
  let profile;
  if (defaults.platform === "win32") {
    command = installed.executable;
    if (options.modifyPath) pathChanged = ensureWindowsUserPath(installDirectory);
  } else {
    command = writeLinuxLauncher(installDirectory, binDirectory);
    if (options.modifyPath) {
      const result = ensureLinuxPath({ binDirectory });
      pathChanged = result.changed;
      profile = result.profile;
    }
  }

  process.stdout.write(`LocalHarness installed in ${installed.installDirectory}\n`);
  process.stdout.write(`Command: ${command}\n`);
  if (!options.modifyPath) {
    process.stdout.write(`PATH was not changed; add ${binDirectory} manually.\n`);
  } else if (pathChanged) {
    process.stdout.write(
      profile
        ? `PATH added in ${profile}. Open a new terminal.\n`
        : "User PATH updated. Open a new terminal.\n",
    );
  }
  if (installed.previousLeftAt) {
    process.stdout.write(`Old installation left at ${installed.previousLeftAt}; remove it after closing old LocalHarness processes.\n`);
  }
  process.stdout.write("From any project directory run: localharness --profile local\n");
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`install:cli failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
