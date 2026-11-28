/**
 * MCP stdio client: spawns one server as a child process and speaks
 * newline-delimited JSON-RPC 2.0 over its pipes. Responsibilities are
 * deliberately narrow — lifecycle (spawn, handshake, close), request
 * correlation with per-request deadlines, and shape validation of the three
 * results LocalHarness consumes. Server-initiated requests receive a JSON-RPC
 * "method not found" error; notifications are ignored.
 *
 * Failure philosophy (the founding incident applies here too): a server that
 * breaks framing, answers with the wrong shape, or exits mid-flight must
 * surface as a typed McpError on every affected call, never as a hang or a
 * silently missing tool result.
 */

import type { ChildProcess } from "node:child_process";
import { sanitizedChildEnv, sshBlockReason, usesSshTransport } from "../../common.js";
import { spawnToolProcess } from "../../execution/process/spawnToolProcess.js";
import { NdjsonDecoder } from "./framing.js";
import {
  isRecord,
  MCP_PROTOCOL_VERSION,
  McpError,
  SUPPORTED_PROTOCOL_VERSIONS,
  type McpCallToolResult,
  type McpContentPart,
  type McpProgressUpdate,
  type McpResourceDescriptor,
  type McpResourceList,
  type McpResourceText,
  type McpServerIdentity,
  type McpServerLaunch,
  type McpToolDescriptor,
  type McpToolList,
} from "./types.js";

const HANDSHAKE_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 10_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
/** Grace between stdin close and the forced kill during close(). */
const CLOSE_GRACE_MS = 1_500;
/** Bytes of stderr kept for diagnostics; servers log freely on stderr. */
const STDERR_TAIL_CHARS = 4_000;
/** Pagination guards: a hostile server must not grow the tool list forever. */
const MAX_TOOL_PAGES = 16;
const MAX_TOOLS = 128;
/** Same guards for the resource surface. */
const MAX_RESOURCE_PAGES = 16;
const MAX_RESOURCES = 256;
/** Rendered-text cap for one resources/read (mirrors the @file mention cap). */
const MAX_RESOURCE_CHARS = 256 * 1024;

export interface McpConnectOptions {
  /** Identity sent in initialize.clientInfo. */
  clientName?: string;
  clientVersion?: string;
  /** Working directory for the server process. */
  cwd?: string;
  /** Overridable for tests; production keeps the 10s default. */
  handshakeTimeoutMs?: number;
  /** Explicit profile opt-in for SSH/SCP/SFTP transports. */
  allowSsh?: boolean;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

/**
 * Kill the whole process tree. Same rationale as run_command: on Windows
 * child.kill only terminates the direct child, and surviving grandchildren
 * (npx → node → server) keep pipes open forever.
 */
function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    const killer = spawnToolProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      env: sanitizedChildEnv(),
      windowsHide: true,
      stdio: "ignore",
    });
    // A killer that cannot spawn must not crash the host with an unhandled
    // "error" event (the stdin EPIPE lesson), nor keep the event loop alive.
    killer.on("error", () => {});
    killer.unref();
  } else {
    child.kill("SIGKILL");
  }
}

/** Truncate without leaving a lone high surrogate at the cut point. */
function truncateSafeChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const boundary = text.charCodeAt(max - 1);
  return text.slice(0, boundary >= 0xd800 && boundary <= 0xdbff ? max - 1 : max);
}

/**
 * Pending-map key for a response id. This client only ever sends integer
 * ids, so an all-digits string echo (hand-rolled servers stringify) still
 * correlates unambiguously; anything else is unanswerable and dropped.
 */
function correlationId(id: unknown): number | undefined {
  if (typeof id === "number" && Number.isInteger(id)) return id;
  if (typeof id === "string" && /^\d+$/.test(id)) return Number(id);
  return undefined;
}

/**
 * Best-effort quoting for shell launches. The config file is user-owned, so
 * this protects correctness of spaces in paths, not a security boundary.
 */
function shellCommandLine(command: string, args: readonly string[]): string {
  const quote = (part: string): string =>
    /\s/.test(part) ? `"${part.replaceAll('"', '\\"')}"` : part;
  return [command, ...args.map(quote)].join(" ");
}

export class McpStdioClient {
  private readonly decoder = new NdjsonDecoder();
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stderrTailBuffer = "";
  private exited = false;
  private closed = false;
  private exitDetail: string | undefined;
  private serverCapabilities: Record<string, unknown> = {};
  private nextProgressToken = 1;
  private readonly progressHandlers = new Map<
    string,
    (update: McpProgressUpdate) => void
  >();

  private constructor(
    public readonly serverName: string,
    private readonly child: ChildProcess,
    public readonly identity: McpServerIdentity,
  ) {}

  /**
   * Spawn the server and complete the MCP handshake. The returned client is
   * ready for tools/list and tools/call; any failure before that point kills
   * the child and throws, so a half-initialized server never leaks.
   */
  static async connect(
    serverName: string,
    launch: McpServerLaunch,
    options: McpConnectOptions = {},
  ): Promise<McpStdioClient> {
    const args = launch.args ?? [];
    const sshReason = sshBlockReason(launch.command, args, {
      allowSsh: options.allowSsh,
    });
    if (sshReason !== undefined) {
      throw new McpError("MCP_SPAWN_FAILED", sshReason);
    }
    const sshTransport = usesSshTransport(launch.command, args);
    const child = launch.shell
      ? spawnToolProcess(shellCommandLine(launch.command, args), [], {
          shell: true,
          cwd: options.cwd,
          env: sanitizedChildEnv(process.env, launch.env, { allowSensitiveOverrides: true }),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          ...(options.allowSsh === true && sshTransport
            ? { network: "online" as const }
            : {}),
        })
      : spawnToolProcess(launch.command, [...args], {
          cwd: options.cwd,
          env: sanitizedChildEnv(process.env, launch.env, { allowSensitiveOverrides: true }),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          ...(options.allowSsh === true && sshTransport
            ? { network: "online" as const }
            : {}),
        });

    // Placeholder identity until the handshake fills it in.
    const client = new McpStdioClient(serverName, child, {
      protocolVersion: MCP_PROTOCOL_VERSION,
    });
    client.wire();

    // A spawn error (ENOENT and friends) may fire before or instead of any
    // stdout traffic; surface it as the handshake failure it is.
    try {
      const result = await client.request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: options.clientName ?? "LocalHarness",
            version: options.clientVersion ?? "0.0.0",
          },
        },
        options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      );
      if (!isRecord(result) || typeof result.protocolVersion !== "string") {
        throw new McpError(
          "MCP_HANDSHAKE_FAILED",
          "initialize result lacks a protocolVersion string",
        );
      }
      if (!SUPPORTED_PROTOCOL_VERSIONS.has(result.protocolVersion)) {
        throw new McpError(
          "MCP_UNSUPPORTED_PROTOCOL",
          `server requires MCP protocol "${result.protocolVersion}"; this client supports ${[...SUPPORTED_PROTOCOL_VERSIONS].join(", ")}`,
        );
      }
      const serverInfo = isRecord(result.serverInfo) ? result.serverInfo : {};
      client.serverCapabilities = isRecord(result.capabilities)
        ? result.capabilities
        : {};
      client.identity.protocolVersion = result.protocolVersion;
      if (typeof serverInfo.name === "string") {
        client.identity.name = serverInfo.name;
      }
      if (typeof serverInfo.version === "string") {
        client.identity.version = serverInfo.version;
      }
      client.notify("notifications/initialized");
      return client;
    } catch (error) {
      await client.close();
      if (error instanceof McpError) throw error;
      throw new McpError(
        "MCP_HANDSHAKE_FAILED",
        `could not initialize "${serverName}": ${String(error)}${client.stderrSuffix()}`,
      );
    }
  }

  /** Last stderr output, for diagnostics in host banners and errors. */
  stderrTail(): string {
    return this.stderrTailBuffer;
  }

  /** True while the process runs and the host has not closed the client. */
  get alive(): boolean {
    return !this.exited && !this.closed;
  }

  /**
   * Fired once if the server process dies while still host-owned; a
   * deliberate close() never fires it. Supervisors assign it after a
   * successful connect, so handshake failures cannot trigger it.
   */
  onExit: ((detail: string) => void) | undefined;

  /**
   * Enumerate the server's tools, following pagination cursors up to the
   * page and item caps. Entries without a usable name are dropped here so
   * downstream adapters only ever see structurally valid descriptors.
   */
  async listTools(): Promise<McpToolList> {
    const tools: McpToolDescriptor[] = [];
    let cursor: string | undefined;
    let truncated = false;
    const seenCursors = new Set<string>();
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await this.request(
        "tools/list",
        cursor === undefined ? {} : { cursor },
        LIST_TIMEOUT_MS,
      );
      if (!isRecord(result) || !Array.isArray(result.tools)) {
        throw new McpError(
          "MCP_PROTOCOL_ERROR",
          "tools/list result lacks a tools array",
        );
      }
      for (const entry of result.tools) {
        if (!isRecord(entry)) continue;
        if (typeof entry.name !== "string" || entry.name.length === 0) continue;
        if (tools.length >= MAX_TOOLS) {
          truncated = true;
          break;
        }
        tools.push({
          name: entry.name,
          ...(typeof entry.description === "string"
            ? { description: entry.description }
            : {}),
          ...(isRecord(entry.inputSchema)
            ? { inputSchema: entry.inputSchema }
            : {}),
          // Only an explicit true counts: the hint defaults to false.
          ...(isRecord(entry.annotations) && entry.annotations.readOnlyHint === true
            ? { readOnlyHint: true }
            : {}),
        });
      }
      const nextCursor = result.nextCursor;
      if (typeof nextCursor !== "string" || nextCursor === "") {
        return { tools, truncated };
      }
      if (tools.length >= MAX_TOOLS) return { tools, truncated: true };
      if (seenCursors.has(nextCursor)) {
        // A repeated cursor is a pagination loop; stop with what we have
        // instead of burning the page budget on identical pages.
        return { tools, truncated: true };
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { tools, truncated: true };
  }

  /** Truthy server capability (object per MCP spec) declared at handshake. */
  hasCapability(key: string): boolean {
    const value = this.serverCapabilities[key];
    return value === true || isRecord(value);
  }

  /**
   * Enumerate the server's resources, following pagination cursors under the
   * same page/item/loop guards as listTools. Entries without a uri are
   * dropped: a resource that cannot be addressed cannot be read.
   */
  async listResources(): Promise<McpResourceList> {
    const resources: McpResourceDescriptor[] = [];
    let cursor: string | undefined;
    let truncated = false;
    const seenCursors = new Set<string>();
    for (let page = 0; page < MAX_RESOURCE_PAGES; page += 1) {
      const result = await this.request(
        "resources/list",
        cursor === undefined ? {} : { cursor },
        LIST_TIMEOUT_MS,
      );
      if (!isRecord(result) || !Array.isArray(result.resources)) {
        throw new McpError(
          "MCP_PROTOCOL_ERROR",
          "resources/list result lacks a resources array",
        );
      }
      for (const entry of result.resources) {
        if (!isRecord(entry)) continue;
        if (typeof entry.uri !== "string" || entry.uri.length === 0) continue;
        if (resources.length >= MAX_RESOURCES) {
          truncated = true;
          break;
        }
        resources.push({
          uri: entry.uri,
          ...(typeof entry.name === "string" ? { name: entry.name } : {}),
          ...(typeof entry.description === "string"
            ? { description: entry.description }
            : {}),
          ...(typeof entry.mimeType === "string"
            ? { mimeType: entry.mimeType }
            : {}),
        });
      }
      const nextCursor = result.nextCursor;
      if (typeof nextCursor !== "string" || nextCursor === "") {
        return { resources, truncated };
      }
      if (resources.length >= MAX_RESOURCES) return { resources, truncated: true };
      if (seenCursors.has(nextCursor)) {
        return { resources, truncated: true };
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { resources, truncated: true };
  }

  /**
   * Read one resource by uri and render it as bounded text: text parts pass
   * through, binary parts become typed placeholders, and the total is capped
   * with an explicit marker — the same discipline as tool results.
   */
  async readResource(
    uri: string,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<McpResourceText> {
    const result = await this.request("resources/read", { uri }, timeoutMs);
    if (!isRecord(result) || !Array.isArray(result.contents)) {
      throw new McpError(
        "MCP_PROTOCOL_ERROR",
        `resources/read result for "${uri}" lacks a contents array`,
      );
    }
    const parts: string[] = [];
    for (const entry of result.contents) {
      if (!isRecord(entry)) {
        throw new McpError(
          "MCP_PROTOCOL_ERROR",
          `resources/read result for "${uri}" contains a malformed entry`,
        );
      }
      if (typeof entry.text === "string") {
        parts.push(entry.text);
      } else {
        const kind =
          typeof entry.mimeType === "string" ? entry.mimeType : "binary";
        parts.push(`[non-text ${truncateSafeChars(kind, 64)} content omitted]`);
      }
    }
    const joined = parts.join("\n");
    if (joined.length <= MAX_RESOURCE_CHARS) {
      return { uri, text: joined, truncated: false };
    }
    return {
      uri,
      text: `${truncateSafeChars(joined, MAX_RESOURCE_CHARS)}\n…[truncated by the host: ${joined.length} chars total]`,
      truncated: true,
    };
  }

  /**
   * Invoke one tool. The JSON-RPC layer and the tool layer fail differently
   * on purpose: a rejected promise means the exchange itself broke (timeout,
   * exit, malformed result), while a resolved result with isError=true is a
   * server-reported tool failure the adapter renders for the model.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
    onProgress?: (update: McpProgressUpdate) => void,
  ): Promise<McpCallToolResult> {
    // A progress token rides in _meta only when the host wants updates;
    // notifications for unknown tokens are dropped in dispatch either way.
    let token: string | undefined;
    if (onProgress) {
      token = `call-${this.nextProgressToken}`;
      this.nextProgressToken += 1;
      this.progressHandlers.set(token, onProgress);
    }
    try {
      const result = await this.request(
        "tools/call",
        {
          name,
          arguments: args,
          ...(token === undefined ? {} : { _meta: { progressToken: token } }),
        },
        timeoutMs,
      );
      return this.validateCallResult(name, result);
    } finally {
      if (token !== undefined) this.progressHandlers.delete(token);
    }
  }

  private validateCallResult(
    name: string,
    result: unknown,
  ): McpCallToolResult {
    if (!isRecord(result)) {
      throw new McpError(
        "MCP_PROTOCOL_ERROR",
        `tools/call result for "${name}" is not an object`,
      );
    }
    // Some servers answer with structuredContent only; treat missing content
    // as an empty list rather than a protocol failure.
    const rawContent = result.content ?? [];
    if (!Array.isArray(rawContent)) {
      throw new McpError(
        "MCP_PROTOCOL_ERROR",
        `tools/call result for "${name}" has a non-array content field`,
      );
    }
    const content: McpContentPart[] = [];
    for (const part of rawContent) {
      if (!isRecord(part) || typeof part.type !== "string") {
        throw new McpError(
          "MCP_PROTOCOL_ERROR",
          `tools/call result for "${name}" contains a malformed content part`,
        );
      }
      if (part.type === "text" && typeof part.text !== "string") {
        throw new McpError(
          "MCP_PROTOCOL_ERROR",
          `tools/call result for "${name}" contains a text part without text`,
        );
      }
      content.push(part as McpContentPart);
    }
    return { content, isError: result.isError === true };
  }

  /**
   * Retire the connection: fail every in-flight request, close stdin (the
   * polite stdio shutdown signal), and escalate to a tree kill if the server
   * does not exit within the grace period. Idempotent — hosts call this from
   * both normal teardown and error paths.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAllPending(
      new McpError("MCP_CLIENT_CLOSED", "the host closed this MCP connection"),
    );
    if (this.exited) return;
    try {
      this.child.stdin?.end();
    } catch {
      // stdin may already be destroyed by a dying child; the kill path below
      // still runs.
    }
    const exitedInTime = await this.waitForExit(CLOSE_GRACE_MS);
    if (!exitedInTime) {
      killTree(this.child);
      await this.waitForExit(CLOSE_GRACE_MS);
    }
  }

  /** Register pipe handlers exactly once, right after spawn. */
  private wire(): void {
    // A write racing a dying child surfaces as an async EPIPE "error" event
    // on stdin; without a listener Node crashes the whole host process. The
    // exit/error handlers below already turn the death into typed failures.
    this.child.stdin?.on("error", () => {});
    this.child.stdout?.on("data", (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = this.decoder.push(chunk);
      } catch (error) {
        // Framing is unrecoverable: fail everything and put the server down.
        this.failAllPending(
          error instanceof McpError
            ? error
            : new McpError("MCP_PROTOCOL_ERROR", String(error)),
        );
        killTree(this.child);
        return;
      }
      for (const message of messages) this.dispatch(message);
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTailBuffer = (
        this.stderrTailBuffer + chunk.toString("utf8")
      ).slice(-STDERR_TAIL_CHARS);
    });
    this.child.on("error", (error) => {
      this.exited = true;
      this.exitDetail = `spawn failed: ${String(error)}`;
      this.failAllPending(
        new McpError(
          "MCP_SPAWN_FAILED",
          `could not start "${this.serverName}": ${String(error)}`,
        ),
      );
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitDetail = `exited (code ${code ?? "null"}, signal ${signal ?? "null"})`;
      this.failAllPending(
        new McpError(
          "MCP_SERVER_EXITED",
          `server "${this.serverName}" ${this.exitDetail}${this.stderrSuffix()}`,
        ),
      );
      if (!this.closed) this.onExit?.(this.exitDetail + this.stderrSuffix());
    });
  }

  /** Route one inbound message: response, server request, or notification. */
  private dispatch(message: unknown): void {
    if (!isRecord(message)) return;
    const { id, method } = message;
    // Response to one of our requests: correlate by id. Late responses to
    // timed-out requests land here with no pending entry and are dropped.
    if (typeof method !== "string") {
      const key = correlationId(id);
      if (key === undefined) return;
      const entry = this.pending.get(key);
      if (!entry) return;
      this.pending.delete(key);
      clearTimeout(entry.timer);
      if ("error" in message) {
        const rpcError = isRecord(message.error) ? message.error : {};
        entry.reject(
          new McpError(
            "MCP_RPC_ERROR",
            `server error ${String(rpcError.code ?? "?")} on ${entry.method}: ${String(rpcError.message ?? "no message")}`,
          ),
        );
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    // Server-initiated request (sampling, roots, ...): honest refusal keeps
    // the wire coherent without pretending to support the capability.
    if (id !== undefined && id !== null) {
      this.write({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `method "${method}" is not supported by the LocalHarness client`,
        },
      });
      return;
    }
    // Progress notifications route to the in-flight call that asked for
    // them; unknown or unrequested tokens are dropped. Other notifications
    // (log messages, list_changed) remain ignored.
    if (method === "notifications/progress" && isRecord(message.params)) {
      const { progressToken, progress, total, message: note } = message.params;
      if (typeof progressToken !== "string") return;
      const handler = this.progressHandlers.get(progressToken);
      if (!handler || typeof progress !== "number") return;
      handler({
        progress,
        ...(typeof total === "number" ? { total } : {}),
        ...(typeof note === "string" ? { message: note } : {}),
      });
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new McpError("MCP_CLIENT_CLOSED", "the MCP connection is closed"),
      );
    }
    if (this.exited) {
      return Promise.reject(
        new McpError(
          "MCP_SERVER_EXITED",
          `server "${this.serverName}" ${this.exitDetail ?? "is not running"}${this.stderrSuffix()}`,
        ),
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Best effort, like the LSP $/cancelRequest: a server that honors
        // the cancellation stops the wasted work; a late response is dropped
        // by id either way. The spec forbids cancelling initialize.
        if (method !== "initialize") {
          this.notify("notifications/cancelled", {
            requestId: id,
            reason: `client timeout after ${timeoutMs}ms`,
          });
        }
        reject(
          new McpError(
            "MCP_TIMEOUT",
            `${method} on "${this.serverName}" exceeded ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          new McpError(
            "MCP_SERVER_EXITED",
            `could not write to server "${this.serverName}" (stdin closed)`,
          ),
        );
      }
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    this.write({
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    });
  }

  private write(message: Record<string, unknown>): boolean {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed) return false;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private failAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private stderrSuffix(): string {
    const tail = this.stderrTailBuffer.trim();
    return tail === "" ? "" : `; stderr tail: ${tail.slice(-500)}`;
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}
