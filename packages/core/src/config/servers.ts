/**
 * Validation of the stdio server tables (mcp.servers, lsp.servers). Both launch
 * child processes, so both are fail-closed: a section that is present but
 * incomplete states an intent the host cannot honor and is rejected at startup
 * rather than at first tool call.
 */

import {
  ConfigError,
  optionalBoolean,
  optionalNumber,
  optionalString,
  rejectUnknownKeys,
} from "./primitives.js";
import type {
  LspServerConfig,
  McpServerConfig,
  StdioServerConfig,
} from "./types.js";

/**
 * Server names become tool-name prefixes (MCP) or banner identities (LSP),
 * so they are held to identifier discipline: no spaces, no separators the
 * OpenAI function-name grammar would reject, bounded length.
 */
const STDIO_SERVER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/** Launch keys shared by every stdio integration. */
const LAUNCH_KEYS = ["command", "args", "env", "shell", "timeoutMs"] as const;

const MCP_MAX_TIMEOUT_MS = 300_000;
const LSP_MAX_TIMEOUT_MS = 60_000;

/** Validate the mcp.servers table. */
export function validateMcpServers(
  section: Record<string, unknown>,
): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {};
  for (const [name, entry] of serverTableEntries(section, "mcp")) {
    const path = `mcp.servers.${name}`;
    rejectUnknownKeys(entry, path, LAUNCH_KEYS);
    servers[name] = parseStdioLaunch(entry, path, MCP_MAX_TIMEOUT_MS);
  }
  return servers;
}

/**
 * Validate the lsp.servers table. `extensions` is the routing key and is
 * mandatory: a language server the router can never select is a typo.
 */
export function validateLspServers(
  section: Record<string, unknown>,
): Record<string, LspServerConfig> {
  const servers: Record<string, LspServerConfig> = {};
  const claimed = new Map<string, string>();
  for (const [name, entry] of serverTableEntries(section, "lsp")) {
    const path = `lsp.servers.${name}`;
    rejectUnknownKeys(entry, path, [...LAUNCH_KEYS, "extensions"]);
    const launch = parseStdioLaunch(entry, path, LSP_MAX_TIMEOUT_MS);
    const extensions = parseExtensions(entry.extensions, path);
    for (const extension of extensions) {
      const owner = claimed.get(extension);
      if (owner !== undefined) {
        // Ambiguous routing must fail at startup, not at first tool call.
        throw new ConfigError(
          `"${path}.extensions" claims "${extension}" already handled by lsp.servers.${owner}`,
        );
      }
      claimed.set(extension, name);
    }
    servers[name] = { ...launch, extensions };
  }
  return servers;
}

/**
 * Open one section's `servers` table and iterate its validated names. A section
 * without at least one complete server is an intent the host cannot honor, the
 * same rule the transcripts section follows.
 */
function serverTableEntries(
  section: Record<string, unknown>,
  sectionName: string,
): Array<[string, Record<string, unknown>]> {
  const serversRaw = section.servers;
  if (
    typeof serversRaw !== "object" ||
    serversRaw === null ||
    Array.isArray(serversRaw)
  ) {
    throw new ConfigError(
      `"${sectionName}.servers" is required when the ${sectionName} section is present and must map server names to launch configs`,
    );
  }
  const table = serversRaw as Record<string, unknown>;
  const names = Object.keys(table);
  if (names.length === 0) {
    throw new ConfigError(`"${sectionName}.servers" must define at least one server`);
  }
  return names.map((name) => {
    if (!STDIO_SERVER_NAME_PATTERN.test(name)) {
      throw new ConfigError(
        `"${sectionName}.servers.${name}" is not a valid server name (letters, digits, "_" or "-", max 32 chars, must start with a letter)`,
      );
    }
    const entry = table[name];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ConfigError(`"${sectionName}.servers.${name}" must be an object`);
    }
    return [name, entry as Record<string, unknown>];
  });
}

/** Parse the launch fields shared by MCP and LSP stdio servers. */
function parseStdioLaunch(
  server: Record<string, unknown>,
  path: string,
  maxTimeoutMs: number,
): StdioServerConfig {
  const command = optionalString(server, path, "command");
  if (command === undefined) {
    throw new ConfigError(`"${path}.command" is required`);
  }
  const argsRaw = server.args;
  let args: string[] = [];
  if (argsRaw !== undefined) {
    if (
      !Array.isArray(argsRaw) ||
      argsRaw.some((arg) => typeof arg !== "string")
    ) {
      throw new ConfigError(`"${path}.args" must be an array of strings`);
    }
    args = [...(argsRaw as string[])];
  }
  let env: Record<string, string> | undefined;
  if (server.env !== undefined) {
    if (
      typeof server.env !== "object" ||
      server.env === null ||
      Array.isArray(server.env) ||
      Object.values(server.env).some((value) => typeof value !== "string")
    ) {
      throw new ConfigError(`"${path}.env" must be an object with string values`);
    }
    env = { ...(server.env as Record<string, string>) };
  }
  const shellFlag = optionalBoolean(server, path, "shell");
  const timeoutMs = optionalNumber(server, path, "timeoutMs", {
    integer: true,
    min: 1_000,
    max: maxTimeoutMs,
  });
  return {
    command,
    args,
    ...(env === undefined ? {} : { env }),
    ...(shellFlag === undefined ? {} : { shell: shellFlag }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/** The routing key: a non-empty list of lowercase ".ext" strings. */
function parseExtensions(raw: unknown, path: string): string[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some(
      (extension) =>
        typeof extension !== "string" || !/^\.[A-Za-z0-9]+$/.test(extension),
    )
  ) {
    throw new ConfigError(
      `"${path}.extensions" must be a non-empty array of ".ext" strings`,
    );
  }
  return (raw as string[]).map((extension) => extension.toLowerCase());
}
