/**
 * MCP tool adapters: expose the tools of configured Model Context Protocol
 * servers as LocalHarness ToolAdapters (the lsp-bridge split: transport in
 * the internal stdio client, adaptation here).
 *
 * Honesty contract — the founding rule bent as little as possible: an MCP
 * tool runs on an external server the host cannot re-inspect, so `verify`
 * checks the EXCHANGE (the JSON-RPC response correlated to this exact call,
 * with no server-declared error), and its details say explicitly that the
 * effect is server-reported. The admission policy is category "mcp"
 * (tools.mcpPolicy, ask by default) and is consulted before any readonly
 * fast-path: external tools are never "readonly" in the host's eyes.
 */

import { createHash } from "node:crypto";
import type { McpConfig, McpServerConfig } from "@localharness/core";
import type {
  McpCallToolResult,
  McpProgressUpdate,
  McpResourceText,
  McpToolDescriptor,
  McpToolList,
} from "./client/index.js";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  McpError,
  McpStdioClient,
} from "./client/index.js";
import type {
  RawExecution,
  ToolAdapter,
  Verification,
} from "@localharness/protocol";
import { observe, toToolError } from "../common.js";
import {
  RestartGate,
  type ServerLifecycleEvent,
} from "../restartGate.js";

/** Cap on the text returned to the model from one MCP call. */
const MAX_RESULT_CHARS = 64 * 1024;
/** Server-authored descriptions are untrusted prompt text: keep them short. */
const MAX_DESCRIPTION_CHARS = 1_024;
/**
 * Serialized-schema budget. A tool's inputSchema rides in EVERY model
 * request; unlike descriptions it cannot be truncated (a partial schema is
 * a different contract), so an oversized one skips the tool fail-closed.
 */
const MAX_SCHEMA_CHARS = 16 * 1024;
/** OpenAI-compatible function-name budget. */
const MAX_TOOL_NAME_CHARS = 64;

/**
 * The slice of the MCP client the adapters actually use; tests inject fakes
 * without spawning processes.
 */
export interface McpToolCaller {
  callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    onProgress?: (update: McpProgressUpdate) => void,
  ): Promise<McpCallToolResult>;
}

/** One progress update from a running MCP tool call, for host UIs. */
export interface McpToolProgressEvent {
  server: string;
  tool: string;
  progress: number;
  total?: number;
  message?: string;
}

/** Floor between forwarded updates; a spamming server never floods the UI. */
const PROGRESS_THROTTLE_MS = 100;

export interface McpAdapterOptions {
  /** Per-call budget for tools/call; defaults to the client's 30s. */
  timeoutMs?: number;
  /** Live progress from running calls, throttled and bounded per update. */
  onProgress?: (tool: string, update: McpProgressUpdate) => void;
  /**
   * Names already claimed by other adapters (across servers). Collisions are
   * skipped fail-closed: two registered tools must never share a name, or
   * policy decisions and transcripts would attribute calls ambiguously.
   */
  takenNames?: Set<string>;
}

export interface McpSkippedTool {
  tool: string;
  reason: string;
}

export interface McpAdapterSet {
  adapters: ToolAdapter[];
  skipped: McpSkippedTool[];
}

/**
 * Truncate without leaving a lone high surrogate at the cut point: server
 * text is arbitrary Unicode, and a split emoji/CJK pair would put an
 * ill-formed string into the transcript and the model prompt.
 */
function truncateSafe(text: string, max: number): string {
  if (text.length <= max) return text;
  const boundary = text.charCodeAt(max - 1);
  return text.slice(0, boundary >= 0xd800 && boundary <= 0xdbff ? max - 1 : max);
}

/**
 * Compose the model-visible tool name. Server names are already validated by
 * the config (identifier discipline); tool names arrive from an external
 * process and are sanitized here. Over-long names keep a stable hash suffix
 * so two long distinct names never silently merge.
 */
export function mcpToolName(serverName: string, toolName: string): string {
  const sanitized = toolName.replace(/[^A-Za-z0-9_-]/g, "_");
  const full = `mcp_${serverName}_${sanitized}`;
  if (full.length <= MAX_TOOL_NAME_CHARS) return full;
  const hash = createHash("sha256")
    .update(`${serverName}\u0000${toolName}`, "utf8")
    .digest("hex")
    .slice(0, 8);
  return `${full.slice(0, MAX_TOOL_NAME_CHARS - 9)}_${hash}`;
}

/**
 * Normalize a server-provided input schema into an object schema the
 * provider accepts. Absent schemas become a permissive object schema; a
 * schema that explicitly declares a non-object type is a contract violation
 * and the tool is skipped by the caller.
 */
function normalizeInputSchema(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (schema === undefined) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  if (schema.type === undefined) return { ...schema, type: "object" };
  if (schema.type === "object") return { ...schema };
  return undefined;
}

/**
 * Build one ToolAdapter per usable descriptor. Unusable descriptors (name
 * collisions after sanitization, non-object schemas) are reported in
 * `skipped` so hosts can tell the user instead of silently shrinking the
 * advertised surface.
 */
export function createMcpToolAdapters(
  serverName: string,
  caller: McpToolCaller,
  tools: readonly McpToolDescriptor[],
  options: McpAdapterOptions = {},
): McpAdapterSet {
  const taken = options.takenNames ?? new Set<string>();
  const adapters: ToolAdapter[] = [];
  const skipped: McpSkippedTool[] = [];
  for (const descriptor of tools) {
    const name = mcpToolName(serverName, descriptor.name);
    if (taken.has(name)) {
      skipped.push({
        tool: descriptor.name,
        reason: `sanitized name "${name}" collides with an already registered tool`,
      });
      continue;
    }
    const parameters = normalizeInputSchema(descriptor.inputSchema);
    if (parameters === undefined) {
      skipped.push({
        tool: descriptor.name,
        reason: `inputSchema.type is "${String(descriptor.inputSchema?.type)}" (must be "object")`,
      });
      continue;
    }
    const schemaChars = JSON.stringify(parameters).length;
    if (schemaChars > MAX_SCHEMA_CHARS) {
      skipped.push({
        tool: descriptor.name,
        reason: `inputSchema serializes to ${schemaChars} chars (cap ${MAX_SCHEMA_CHARS}): too large to advertise in every model request`,
      });
      continue;
    }
    taken.add(name);
    adapters.push(
      createMcpAdapter(serverName, caller, descriptor, name, parameters, options),
    );
  }
  return { adapters, skipped };
}

function createMcpAdapter(
  serverName: string,
  caller: McpToolCaller,
  descriptor: McpToolDescriptor,
  name: string,
  parameters: Record<string, unknown>,
  options: McpAdapterOptions,
): ToolAdapter {
  const rawDescription =
    descriptor.description?.trim() ||
    `Tool "${descriptor.name}" provided by this MCP server.`;
  const description =
    `[MCP server "${serverName}"] ` +
    (rawDescription.length > MAX_DESCRIPTION_CHARS
      ? `${truncateSafe(rawDescription, MAX_DESCRIPTION_CHARS)}…`
      : rawDescription);

  return {
    spec: {
      name,
      description,
      parameters,
      // Never readonly: external effects cannot be re-inspected by the host,
      // so every call must pass through tools.mcpPolicy admission.
      readonly: false,
      category: "mcp",
      // The server's claim, carried for tools.mcpReadOnlyPolicy alone.
      ...(descriptor.readOnlyHint === true ? { readOnlyHint: true } : {}),
    },

    async execute(args): Promise<RawExecution> {
      try {
        const forward = options.onProgress;
        let lastForwardMs = 0;
        const onProgress = forward
          ? (update: McpProgressUpdate) => {
              // A spamming server must not flood the UI: at most one update
              // per throttle window, message bounded like other server text.
              const now = Date.now();
              if (now - lastForwardMs < PROGRESS_THROTTLE_MS) return;
              lastForwardMs = now;
              forward(descriptor.name, {
                progress: update.progress,
                ...(update.total === undefined ? {} : { total: update.total }),
                ...(update.message === undefined
                  ? {}
                  : { message: truncateSafe(update.message, 160) }),
              });
            }
          : undefined;
        const result = await caller.callTool(
          descriptor.name,
          args,
          options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
          onProgress,
        );
        const text = renderContent(result);
        if (result.isError) {
          return {
            observations: [observe("stdout", text)],
            changedPaths: [],
            error: {
              code: "MCP_TOOL_ERROR",
              message: `server "${serverName}" reported a tool failure: ${truncateSafe(text, 500)}`,
            },
          };
        }
        return {
          observations: [observe("stdout", text)],
          changedPaths: [],
          verificationHint: {
            server: serverName,
            tool: descriptor.name,
            exchangeCorrelated: true,
          },
        };
      } catch (error) {
        const toolError =
          error instanceof McpError
            ? { code: error.code, message: error.message }
            : toToolError(error);
        return {
          observations: [observe("system", toolError.message)],
          changedPaths: [],
          error: toolError,
        };
      }
    },

    async verify(_args, raw): Promise<Verification> {
      const hint = raw.verificationHint;
      const verified =
        hint?.exchangeCorrelated === true &&
        hint?.server === serverName &&
        hint?.tool === descriptor.name;
      return verified
        ? {
            status: "success",
            details:
              `MCP exchange with "${serverName}" verified (response correlated to this call, no server error); ` +
              "the tool's effect is server-reported and NOT independently verified by the host",
          }
        : {
            status: "failure",
            details: `MCP call to "${serverName}/${descriptor.name}" produced no matching exchange evidence`,
          };
    },
  };
}

/**
 * Flatten a tools/call result into bounded text. Text parts pass through;
 * non-text parts become typed placeholders (LocalHarness renders text only).
 * Truncation is explicit so the model knows the result is incomplete.
 */
function renderContent(result: McpCallToolResult): string {
  const parts = result.content.map((part) =>
    part.type === "text" && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text
      : `[non-text ${truncateSafe(part.type, 64)} content omitted]`,
  );
  const joined = parts.join("\n");
  if (joined === "") return "(empty result)";
  if (joined.length <= MAX_RESULT_CHARS) return joined;
  return `${truncateSafe(joined, MAX_RESULT_CHARS)}\n…[truncated by the host: ${joined.length} chars total]`;
}

/**
 * A restartable transport for one MCP server. Adapters bind to the
 * supervisor, not to a concrete client: when the process dies, the NEXT call
 * relaunches it under the RestartGate budget. A call that died mid-flight is
 * never silently retried — MCP tools may have side effects, so the typed
 * failure surfaces and the model decides whether to call again. The adapter
 * set stays the one advertised at startup; a relaunched server that dropped
 * a tool answers that call with its own tools/call error.
 */
class McpServerSupervisor implements McpToolCaller {
  private client: McpStdioClient | undefined;
  private relaunching: Promise<McpStdioClient> | undefined;
  private readonly gate: RestartGate;
  private closed = false;
  private gaveUp = false;

  constructor(
    private readonly serverName: string,
    initial: McpStdioClient,
    private readonly relaunch: () => Promise<McpStdioClient>,
    private readonly onEvent: (event: ServerLifecycleEvent) => void,
    backoffMs?: readonly number[],
  ) {
    this.gate = new RestartGate(backoffMs);
    this.adopt(initial);
  }

  private adopt(client: McpStdioClient): void {
    this.client = client;
    client.onExit = (detail) => {
      this.gate.noteDeath();
      this.onEvent({ server: this.serverName, kind: "died", detail });
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    onProgress?: (update: McpProgressUpdate) => void,
  ): Promise<McpCallToolResult> {
    const client = await this.ensureAlive();
    return client.callTool(name, args, timeoutMs, onProgress);
  }

  /** Read one resource, restart-supervised like tool calls. */
  async readResource(uri: string, timeoutMs?: number): Promise<McpResourceText> {
    const client = await this.ensureAlive();
    if (!client.hasCapability("resources")) {
      throw new McpError(
        "MCP_RPC_ERROR",
        `server "${this.serverName}" does not declare the resources capability`,
      );
    }
    return client.readResource(uri, timeoutMs);
  }

  private async ensureAlive(): Promise<McpStdioClient> {
    if (this.closed) {
      throw new McpError("MCP_CLIENT_CLOSED", "the MCP connection is closed");
    }
    if (this.client?.alive) return this.client;
    if (this.relaunching) return this.relaunching;
    const admission = this.gate.admit();
    if (admission.verdict === "exhausted") {
      if (!this.gaveUp) {
        this.gaveUp = true;
        this.onEvent({
          server: this.serverName,
          kind: "gave_up",
          detail: `restart budget (${this.gate.budget}) exhausted for this session`,
        });
      }
      throw new McpError(
        "MCP_SERVER_EXITED",
        `server "${this.serverName}" is down and its restart budget for this session is exhausted`,
      );
    }
    if (admission.verdict === "wait") {
      throw new McpError(
        "MCP_SERVER_EXITED",
        `server "${this.serverName}" crashed recently; a restart is allowed in ${Math.ceil(admission.remainingMs / 1000)}s — retry then`,
      );
    }
    this.gate.consume();
    this.relaunching = this.relaunch().then(
      (client) => {
        this.relaunching = undefined;
        if (this.closed) {
          void client.close();
          throw new McpError("MCP_CLIENT_CLOSED", "the MCP connection is closed");
        }
        this.adopt(client);
        this.gate.noteAlive();
        this.onEvent({
          server: this.serverName,
          kind: "restarted",
          detail: `restart ${this.gate.attempt}/${this.gate.budget} succeeded`,
        });
        return client;
      },
      (error) => {
        this.relaunching = undefined;
        this.gate.noteFailedAttempt();
        throw error instanceof McpError
          ? error
          : new McpError(
              "MCP_SERVER_EXITED",
              `restart of "${this.serverName}" failed: ${String(error)}`,
            );
      },
    );
    return this.relaunching;
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    if (client) {
      client.onExit = undefined;
      await client.close();
    }
    // A relaunch still in flight retires itself via the closed check above.
  }
}

export interface McpServerFailure {
  server: string;
  reason: string;
}

/** Live MCP surface for one host session: adapters plus lifecycle. */
export interface McpRuntime {
  adapters: ToolAdapter[];
  /** One human-readable line per configured server, for startup banners. */
  summaries: string[];
  failures: McpServerFailure[];
  /**
   * Read one resource from a named connected server, bounded and
   * restart-supervised. Throws a typed McpError for an unknown server, a
   * server without the resources capability, or a failed read.
   */
  readResource(server: string, uri: string): Promise<McpResourceText>;
  close(): Promise<void>;
}

export interface ConnectMcpOptions {
  /** Working directory for server processes (normally the workspace root). */
  cwd?: string;
  clientName?: string;
  clientVersion?: string;
  /** Crash/restart notifications, for host banners. */
  onServerEvent?: (event: ServerLifecycleEvent) => void;
  /** Live tool-call progress (notifications/progress), for host UIs. */
  onToolProgress?: (event: McpToolProgressEvent) => void;
  /** Restart ladder override (tests); defaults to 0s/5s/25s. */
  restartBackoffMs?: readonly number[];
  /** Explicit profile opt-in for SSH/SCP/SFTP transports. */
  allowSsh?: boolean;
}

/**
 * Launch every configured server, list its tools and build the adapters.
 * One dead server never blocks the chat: its failure is reported in
 * `failures`/`summaries` and its tools simply do not exist this session.
 * Callers own close() and must invoke it at teardown.
 */
export async function connectMcpServers(
  mcp: McpConfig | undefined,
  options: ConnectMcpOptions = {},
): Promise<McpRuntime> {
  const adapters: ToolAdapter[] = [];
  const summaries: string[] = [];
  const failures: McpServerFailure[] = [];
  const supervisors: McpServerSupervisor[] = [];
  const byName = new Map<
    string,
    { supervisor: McpServerSupervisor; timeoutMs: number }
  >();
  const readResource = async (
    server: string,
    uri: string,
  ): Promise<McpResourceText> => {
    const entry = byName.get(server);
    if (!entry) {
      throw new McpError(
        "MCP_RPC_ERROR",
        `no connected MCP server named "${server}"`,
      );
    }
    return entry.supervisor.readResource(uri, entry.timeoutMs);
  };
  if (!mcp) {
    return { adapters, summaries, failures, readResource, close: async () => {} };
  }
  const takenNames = new Set<string>();
  // Connections run in parallel — a dead server costs its own handshake
  // timeout, not everyone else's. Registration stays in config order below,
  // so collision resolution and banners remain deterministic anyway.
  const connections = await Promise.all(
    Object.entries(mcp.servers).map(
      async ([serverName, server]): Promise<
        | {
            serverName: string;
            server: McpServerConfig;
            client: McpStdioClient;
            list: McpToolList;
            resources?: number;
          }
        | { serverName: string; error: unknown }
      > => {
        let client: McpStdioClient | undefined;
        try {
          client = await McpStdioClient.connect(
            serverName,
            {
              command: server.command,
              args: server.args,
              env: server.env,
              shell: server.shell,
            },
            {
              cwd: options.cwd,
              clientName: options.clientName,
              clientVersion: options.clientVersion,
              allowSsh: options.allowSsh,
            },
          );
          const list = await client.listTools();
          let resources: number | undefined;
          if (client.hasCapability("resources")) {
            try {
              resources = (await client.listResources()).resources.length;
            } catch {
              // The tool surface stands even if resource enumeration fails.
            }
          }
          return { serverName, server, client, list, ...(resources === undefined ? {} : { resources }) };
        } catch (error) {
          // A server that connected but failed later (tools/list) must not
          // stay alive all session with zero tools; close() is idempotent.
          if (client) await client.close().catch(() => {});
          return { serverName, error };
        }
      },
    ),
  );
  for (const connection of connections) {
    if ("error" in connection) {
      const reason =
        connection.error instanceof McpError
          ? `${connection.error.code}: ${connection.error.message}`
          : String(connection.error);
      failures.push({ server: connection.serverName, reason });
      summaries.push(`${connection.serverName}: FAILED — ${reason}`);
      continue;
    }
    const { serverName, server, client, list } = connection;
    // Adapters bind to a supervisor so a crashed server relaunches (under
    // the RestartGate budget) instead of staying down all session.
    const supervisor = new McpServerSupervisor(
      serverName,
      client,
      () =>
        McpStdioClient.connect(
          serverName,
          {
            command: server.command,
            args: server.args,
            env: server.env,
            shell: server.shell,
          },
          {
            cwd: options.cwd,
            clientName: options.clientName,
            clientVersion: options.clientVersion,
            allowSsh: options.allowSsh,
          },
        ),
      options.onServerEvent ?? (() => {}),
      options.restartBackoffMs,
    );
    const onToolProgress = options.onToolProgress;
    const set = createMcpToolAdapters(serverName, supervisor, list.tools, {
      timeoutMs: serverTimeout(server),
      takenNames,
      ...(onToolProgress
        ? {
            onProgress: (tool: string, update: McpProgressUpdate) =>
              onToolProgress({ server: serverName, tool, ...update }),
          }
        : {}),
    });
    supervisors.push(supervisor);
    byName.set(serverName, { supervisor, timeoutMs: serverTimeout(server) });
    adapters.push(...set.adapters);
    const notes: string[] = [];
    if (list.truncated) notes.push("tool list truncated by host caps");
    for (const skip of set.skipped) {
      notes.push(`skipped "${skip.tool}": ${skip.reason}`);
    }
    const resourceNote =
      connection.resources === undefined
        ? ""
        : `, ${connection.resources} resource(s)`;
    summaries.push(
      `${serverName}: ${set.adapters.length} tool(s)${resourceNote}` +
        (notes.length > 0 ? ` (${notes.join("; ")})` : ""),
    );
  }
  return {
    adapters,
    summaries,
    failures,
    readResource,
    close: async () => {
      await Promise.allSettled(
        supervisors.map((supervisor) => supervisor.close()),
      );
    },
  };
}

function serverTimeout(server: McpServerConfig): number {
  return server.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
}
