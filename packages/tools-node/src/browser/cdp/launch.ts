/**
 * Finding and launching the browser the machine already has (Chrome or Edge),
 * driven over `--remote-debugging-pipe`.
 *
 * No download, no dependency: Windows has Edge by default, a Linux machine needs
 * Chrome or Chromium installed (or `browser.executable` pointing at Chrome for
 * Testing). When nothing is found the error names every path that was tried and
 * the key to set.
 *
 * The process starts through the one launch seam (spawnToolProcess), with a
 * sanitized environment and `network: "online"` declared. The profile is a fresh
 * temporary folder, removed on close; a folder left behind by a host that was
 * killed outright is removed at the next launch when the pid it records is gone.
 * Nothing is ever killed by name.
 */

import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ToolArgumentError } from "../../common.js";
import { killTree } from "../../execution/runCommand.js";
import { spawnToolProcess } from "../../execution/process/spawnToolProcess.js";
import type { OriginGuard } from "../origins.js";
import { CdpConnection, CdpError } from "./pipe.js";

/** Oldest major version the tools were written against. */
export const MIN_BROWSER_MAJOR = 120;
/** Prefix of every temporary profile folder, the only thing the sweep touches. */
export const PROFILE_PREFIX = "localharness-browser-";
const OWNER_FILE = "localharness-owner.json";
/** Grace for Browser.close before the process tree is killed. */
const CLOSE_GRACE_MS = 3_000;

export interface BrowserLocator {
  executable?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Seams for tests. */
  exists?: (path: string) => boolean;
  list?: (directory: string) => string[];
}

export interface FoundBrowser {
  path: string;
  tried: string[];
}

function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") || path.startsWith("~\\") ? join(home, path.slice(2)) : path;
}

/**
 * Where the browser is, in the documented order: `browser.executable`; on
 * Windows Edge then Chrome under Program Files; on macOS the two application
 * bundles; on Linux Chrome, Edge and Chromium in the PATH, then a Chromium
 * Playwright already downloaded. Throws BROWSER_NOT_FOUND with every path tried.
 */
export function findBrowser(locator: BrowserLocator = {}): FoundBrowser {
  const platform = locator.platform ?? process.platform;
  const env = locator.env ?? process.env;
  const home = locator.home ?? homedir();
  const exists = locator.exists ?? existsSync;
  const list =
    locator.list ??
    ((directory: string) => {
      try {
        return readdirSync(directory);
      } catch {
        return [];
      }
    });
  const tried: string[] = [];
  const probe = (path: string): string | undefined => {
    tried.push(path);
    return exists(path) ? path : undefined;
  };

  if (locator.executable !== undefined) {
    const path = expandHome(locator.executable, home);
    if (probe(path)) return { path, tried };
    throw new ToolArgumentError(
      "BROWSER_NOT_FOUND",
      `browser.executable points at ${path}, which does not exist`,
    );
  }

  const candidates: string[] = [];
  if (platform === "win32") {
    const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter(
      (root): root is string => typeof root === "string" && root !== "",
    );
    for (const root of roots) candidates.push(`${root}\\Microsoft\\Edge\\Application\\msedge.exe`);
    for (const root of roots) candidates.push(`${root}\\Google\\Chrome\\Application\\chrome.exe`);
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    const names = ["google-chrome-stable", "google-chrome", "microsoft-edge", "chromium", "chromium-browser"];
    const dirs = (env.PATH ?? "").split(delimiter).filter((dir) => dir !== "");
    for (const name of names) for (const dir of dirs) candidates.push(join(dir, name));
    const cache = join(home, ".cache", "ms-playwright");
    for (const entry of list(cache).filter((name) => name.startsWith("chromium-")).sort().reverse()) {
      for (const sub of ["chrome-linux64", "chrome-linux"]) candidates.push(join(cache, entry, sub, "chrome"));
    }
  }
  for (const candidate of candidates) {
    const found = probe(candidate);
    if (found) return { path: found, tried };
  }
  throw new ToolArgumentError(
    "BROWSER_NOT_FOUND",
    `no Chrome, Edge or Chromium found (tried ${tried.length} paths${tried.length > 0 ? `, e.g. ${tried.slice(0, 4).join(", ")}` : ""}). ` +
      "Install Google Chrome, or set browser.executable in the profile to the browser's absolute path " +
      "(Chrome for Testing works without root). Firefox is not supported.",
  );
}

export interface LaunchOptions {
  executable: string;
  headless: boolean;
  guard: OriginGuard;
  /** Window size of a headed browser and the first viewport. */
  windowSize?: { width: number; height: number };
  /** Folder for temporary profiles; default os.tmpdir(). */
  tmpRoot?: string;
}

export interface LaunchedBrowser {
  cdp: CdpConnection;
  /** "Chrome/131.0.6778.85", as the browser reports it. */
  product: string;
  major: number;
  profileDir: string;
  pid: number | undefined;
  /** True once the process has exited. */
  readonly exited: boolean;
  /** Browser.close, then the tree is killed after 3 s, then the profile removed. */
  close(): Promise<void>;
}

/** The command-line flags of a launch; exported for the tests. */
export function launchArguments(options: LaunchOptions, profileDir: string): string[] {
  const size = options.windowSize ?? { width: 1366, height: 900 };
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    ...(options.headless ? ["--headless=new"] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-features=Translate,OptimizationHints,MediaRouter",
    "--password-store=basic",
    "--use-mock-keychain",
    `--host-resolver-rules=${options.guard.resolverRules()}`,
    `--window-size=${size.width},${size.height}`,
    "about:blank",
  ];
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Remove the temporary profiles of hosts that no longer exist. Only folders
 * with our prefix and an owner file naming a dead host pid are touched; a folder
 * without an owner file is removed only once it is a day old.
 */
export async function sweepStaleProfiles(tmpRoot: string = tmpdir()): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await readdir(tmpRoot);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.startsWith(PROFILE_PREFIX)) continue;
    const dir = join(tmpRoot, entry);
    let stale = false;
    try {
      const owner = JSON.parse(await readFile(join(dir, OWNER_FILE), "utf8")) as { hostPid?: unknown };
      stale = typeof owner.hostPid === "number" && owner.hostPid !== process.pid && !pidAlive(owner.hostPid);
    } catch {
      try {
        stale = Date.now() - (await stat(dir)).mtimeMs > 86_400_000;
      } catch {
        stale = false;
      }
    }
    if (stale) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      removed += 1;
    }
  }
  return removed;
}

/** Launch the browser and connect to it; rejects older than Chrome 120. */
export async function launchBrowser(options: LaunchOptions): Promise<LaunchedBrowser> {
  const tmpRoot = options.tmpRoot ?? tmpdir();
  await sweepStaleProfiles(tmpRoot);
  const profileDir = await mkdtemp(join(tmpRoot, PROFILE_PREFIX));
  await writeFile(join(profileDir, OWNER_FILE), JSON.stringify({ hostPid: process.pid }));

  const child = spawnToolProcess(options.executable, launchArguments(options, profileDir), {
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    network: "online",
  });
  let exited = false;
  const exit = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
    child.once("error", () => {
      exited = true;
      resolve();
    });
  });
  // The browser logs freely on stdout and stderr; keep the last lines for errors.
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2_000);
  });
  child.stdout?.on("data", () => undefined);
  const stdio = child.stdio as unknown as Array<(NodeJS.ReadableStream & NodeJS.WritableStream) | null>;
  const input = stdio[3];
  const output = stdio[4];
  if (!input || !output) {
    killTree(child);
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    throw new ToolArgumentError("BROWSER_LAUNCH_FAILED", "the browser process has no debugging pipe");
  }
  const cdp = new CdpConnection({ input, output });
  void exit.then(() => cdp.close("the browser process exited"));

  const removeProfile = async () => {
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  };
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      if (!exited) {
        await cdp.send("Browser.close", {}, { timeoutMs: CLOSE_GRACE_MS }).catch(() => undefined);
        const timer = new Promise<void>((resolve) => setTimeout(resolve, CLOSE_GRACE_MS).unref?.());
        await Promise.race([exit, timer]);
        if (!exited) {
          killTree(child);
          await Promise.race([exit, new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref?.())]);
        }
      }
      cdp.close("the browser was closed");
      await removeProfile();
    })();
    return closing;
  };

  let product: string;
  try {
    const version = await cdp.send<{ product?: string }>("Browser.getVersion", {}, { timeoutMs: 20_000 });
    product = typeof version.product === "string" ? version.product : "unknown";
  } catch (error) {
    await close();
    const reason = error instanceof CdpError ? error.message : String(error);
    throw new ToolArgumentError(
      "BROWSER_LAUNCH_FAILED",
      `the browser at ${options.executable} did not answer on the debugging pipe (${reason})` +
        (stderrTail.trim() === "" ? "" : `; its last output: ${stderrTail.trim().slice(-500)}`),
    );
  }
  const major = Number(/\/(\d+)\./u.exec(product)?.[1] ?? Number.NaN);
  if (!Number.isNaN(major) && major < MIN_BROWSER_MAJOR) {
    await close();
    throw new ToolArgumentError(
      "BROWSER_TOO_OLD",
      `${product} is older than Chrome ${MIN_BROWSER_MAJOR}; update the browser or point browser.executable at a newer one`,
    );
  }
  return {
    cdp,
    product,
    major,
    profileDir,
    pid: child.pid,
    get exited() {
      return exited;
    },
    close,
  };
}
