/**
 * `localharness --lsp-doctor`: for each language server of a profile, whether
 * its executable is found, whether it completes `initialize` within a budget,
 * what it says it can do, and whether it answers `shutdown`. Each server is
 * started once and retired; nothing of it is kept.
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LspConfig, LspServerConfig } from "@localharness/core";
import { sshBlockReason } from "../common.js";
import { LspStdioClient, LspStdioError } from "./stdio/index.js";

/** What the doctor found for one configured server. */
export interface LspProbeResult {
  server: string;
  /** The command line as configured: command and arguments. */
  command: string;
  extensions: string[];
  /** The executable the command resolves to, when found. */
  executable?: string;
  found: boolean;
  /** `initialize` answered with a capabilities object in time. */
  started: boolean;
  /** `shutdown` answered in time. */
  shutdown: boolean;
  /** The main LSP capabilities the server declared, by short name. */
  capabilities: string[];
  /** `serverInfo` of the initialize result, as "name version". */
  serverInfo?: string;
  /** Milliseconds from launch to the initialize answer. */
  initializeMs?: number;
  error?: string;
}

export interface ProbeLspOptions {
  /** Budget for `initialize`, per server (default 15 s). */
  timeoutMs?: number;
  /** The profile's `tools.sshPolicy === "allow"`. */
  allowSsh?: boolean;
  /** The environment PATH lookups use (default process.env). */
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** Server capability key → the name the report prints. */
const MAIN_CAPABILITIES: ReadonlyArray<readonly [string, string]> = [
  ["definitionProvider", "definition"],
  ["referencesProvider", "references"],
  ["hoverProvider", "hover"],
  ["documentSymbolProvider", "documentSymbol"],
  ["workspaceSymbolProvider", "workspaceSymbol"],
  ["implementationProvider", "implementation"],
  ["typeDefinitionProvider", "typeDefinition"],
  ["renameProvider", "rename"],
  ["diagnosticProvider", "diagnostics"],
];

/** The main capabilities a server declared, by short name. */
export function mainLspCapabilities(capabilities: Record<string, unknown>): string[] {
  return MAIN_CAPABILITIES.filter(([key]) => {
    const value = capabilities[key];
    return value === true || (typeof value === "object" && value !== null);
  }).map(([, name]) => name);
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a command resolves: a path (relative ones against `cwd`, as the
 * server is launched there) or a name looked up on PATH, with PATHEXT on
 * Windows. Undefined when nothing executable is found.
 */
export function findExecutable(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const trimmed = command.trim();
  if (trimmed === "") return undefined;
  const extensions =
    platform === "win32"
      ? ["", ...(env.PATHEXT ?? env.Pathext ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => e !== "")]
      : [""];
  const candidates = (base: string): string[] => extensions.map((ext) => `${base}${ext}`);
  if (isAbsolute(trimmed) || trimmed.includes("/") || (platform === "win32" && trimmed.includes("\\"))) {
    return candidates(resolve(cwd, trimmed)).find((path) => isExecutableFile(path, platform));
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const directory of pathValue.split(platform === "win32" ? ";" : delimiter)) {
    if (directory === "") continue;
    const found = candidates(join(directory, trimmed)).find((path) => isExecutableFile(path, platform));
    if (found !== undefined) return found;
  }
  return undefined;
}

function commandLine(server: LspServerConfig): string {
  return [server.command, ...server.args].map((part) => (/\s/u.test(part) ? JSON.stringify(part) : part)).join(" ");
}

/** Probe one server: find it, start it, retire it. Never throws. */
export async function probeLspServer(
  name: string,
  server: LspServerConfig,
  workspaceRoot: string,
  options: ProbeLspOptions = {},
): Promise<LspProbeResult> {
  const base = {
    server: name,
    command: commandLine(server),
    extensions: server.extensions,
    capabilities: [] as string[],
  };
  // The server's own env may set PATH, and it is what the launch will see.
  const env = { ...(options.env ?? process.env), ...(server.env ?? {}) };
  const executable = findExecutable(server.command, workspaceRoot, env);
  if (executable === undefined) {
    return {
      ...base,
      found: false,
      started: false,
      shutdown: false,
      error: `${server.command} not found ${/[\\/]/u.test(server.command) ? "or not executable" : "on PATH"}`,
    };
  }
  const blocked = sshBlockReason(server.command, server.args, { allowSsh: options.allowSsh });
  if (blocked !== undefined) {
    return { ...base, executable, found: true, started: false, shutdown: false, error: blocked };
  }
  const started = Date.now();
  let client: LspStdioClient;
  try {
    client = await LspStdioClient.connect(
      name,
      { command: server.command, args: server.args, env: server.env, shell: server.shell },
      pathToFileURL(workspaceRoot).toString(),
      workspaceRoot,
      {
        initTimeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(options.allowSsh === undefined ? {} : { allowSsh: options.allowSsh }),
        ...(options.clientName === undefined ? {} : { clientName: options.clientName }),
        ...(options.clientVersion === undefined ? {} : { clientVersion: options.clientVersion }),
      },
    );
  } catch (error) {
    const reason = error instanceof LspStdioError ? `${error.code}: ${error.message}` : String(error);
    return { ...base, executable, found: true, started: false, shutdown: false, error: reason.trim() };
  }
  const initializeMs = Date.now() - started;
  const capabilities = mainLspCapabilities(client.capabilities);
  const serverInfo = client.serverInfo
    ? `${client.serverInfo.name}${client.serverInfo.version ? ` ${client.serverInfo.version}` : ""}`
    : undefined;
  const shutdown = await client.close();
  return {
    ...base,
    executable,
    found: true,
    started: true,
    shutdown,
    capabilities,
    ...(serverInfo ? { serverInfo } : {}),
    initializeMs,
    ...(shutdown ? {} : { error: "the server did not answer shutdown in time" }),
  };
}

/** Probe every server of a profile's `lsp:` section, in parallel; results in config order. */
export async function probeLspServers(
  lsp: LspConfig | undefined,
  workspaceRoot: string,
  options: ProbeLspOptions = {},
): Promise<LspProbeResult[]> {
  if (!lsp) return [];
  return Promise.all(
    Object.entries(lsp.servers).map(([name, server]) => probeLspServer(name, server, workspaceRoot, options)),
  );
}
