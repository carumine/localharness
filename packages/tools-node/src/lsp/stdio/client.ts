/**
 * LSP stdio client: spawns one language server and speaks Content-Length
 * framed JSON-RPC 2.0 over its pipes. Scope is the transport and lifecycle —
 * initialize/initialized handshake, request correlation with deadlines,
 * $/cancelRequest on timeout, publishDiagnostics caching, graceful
 * shutdown/exit with a tree-kill escalation. Operation semantics live in
 * bridge.ts; failure philosophy is the MCP client's: a server that breaks
 * framing or exits mid-flight becomes a typed LspStdioError on every
 * affected call, never a hang.
 */

import type { ChildProcess } from "node:child_process";
import { sanitizedChildEnv, sshBlockReason, usesSshTransport } from "../../common.js";
import { spawnToolProcess } from "../../execution/process/spawnToolProcess.js";
import { encodeFrame, LspFrameDecoder } from "./framing.js";
import { isRecord, LspStdioError, type LspServerLaunch } from "./types.js";

const INIT_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
const CLOSE_GRACE_MS = 1_500;
const STDERR_TAIL_CHARS = 4_000;
/**
 * URIs kept in the publishDiagnostics cache. Project-wide publishers
 * (rust-analyzer flycheck) push for files far beyond the open set; oldest
 * entries are evicted so host memory stays bounded.
 */
const MAX_DIAGNOSTIC_URIS = 128;

export interface LspConnectOptions {
  clientName?: string;
  clientVersion?: string;
  /** Overridable for tests; production keeps the 15s default. */
  initTimeoutMs?: number;
  /** Explicit profile opt-in for SSH/SCP/SFTP transports. */
  allowSsh?: boolean;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

/** Same rationale as run_command/mcp-client: grandchildren keep pipes open. */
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

function shellCommandLine(command: string, args: readonly string[]): string {
  const quote = (part: string): string =>
    /\s/.test(part) ? `"${part.replaceAll('"', '\\"')}"` : part;
  return [command, ...args.map(quote)].join(" ");
}

/**
 * Pending-map key for a response id. This client only ever sends integer
 * ids, so an all-digits string echo (non-conformant servers stringify) still
 * correlates unambiguously; anything else is unanswerable and dropped.
 */
function correlationId(id: unknown): number | undefined {
  if (typeof id === "number" && Number.isInteger(id)) return id;
  if (typeof id === "string" && /^\d+$/.test(id)) return Number(id);
  return undefined;
}

export class LspStdioClient {
  private readonly decoder = new LspFrameDecoder();
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stderrTailBuffer = "";
  private exited = false;
  private closed = false;
  private exitDetail: string | undefined;
  /** Server capabilities exactly as returned by initialize. */
  capabilities: Record<string, unknown> = {};
  /** `serverInfo` of the initialize result, when the server sent one. */
  serverInfo: { name: string; version?: string } | undefined;
  /**
   * Last published diagnostics per document URI. LSP pushes diagnostics
   * unsolicited; the bridge reads this cache when the server offers no pull
   * (textDocument/diagnostic) capability.
   */
  readonly publishedDiagnostics = new Map<string, unknown[]>();

  private constructor(
    public readonly serverName: string,
    private readonly child: ChildProcess,
  ) {}

  /**
   * Spawn the server and complete the LSP handshake. Any failure before the
   * initialized notification kills the child and throws — a half-initialized
   * language server never leaks into the bridge.
   */
  static async connect(
    serverName: string,
    launch: LspServerLaunch,
    rootUri: string,
    cwd: string,
    options: LspConnectOptions = {},
  ): Promise<LspStdioClient> {
    const args = launch.args ?? [];
    const sshReason = sshBlockReason(launch.command, args, {
      allowSsh: options.allowSsh,
    });
    if (sshReason !== undefined) {
      throw new LspStdioError("LSP_SPAWN_FAILED", sshReason);
    }
    const sshTransport = usesSshTransport(launch.command, args);
    const child = launch.shell
      ? spawnToolProcess(shellCommandLine(launch.command, args), [], {
          shell: true,
          cwd,
          env: sanitizedChildEnv(process.env, launch.env, { allowSensitiveOverrides: true }),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          ...(options.allowSsh === true && sshTransport
            ? { network: "online" as const }
            : {}),
        })
      : spawnToolProcess(launch.command, [...args], {
          cwd,
          env: sanitizedChildEnv(process.env, launch.env, { allowSensitiveOverrides: true }),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          ...(options.allowSsh === true && sshTransport
            ? { network: "online" as const }
            : {}),
        });
    const client = new LspStdioClient(serverName, child);
    client.wire();
    try {
      const result = await client.request(
        "initialize",
        {
          processId: process.pid,
          clientInfo: {
            name: options.clientName ?? "LocalHarness",
            version: options.clientVersion ?? "0.0.0",
          },
          rootUri,
          workspaceFolders: [{ uri: rootUri, name: "workspace" }],
          capabilities: {
            general: { positionEncodings: ["utf-16"] },
            textDocument: {
              synchronization: { didSave: false },
              // Keep the complete capability negotiation: --lsp-doctor
              // reports these server capabilities even though the bridge
              // only executes diagnostics.
              definition: {},
              references: {},
              implementation: {},
              typeDefinition: {},
              hover: { contentFormat: ["markdown", "plaintext"] },
              documentSymbol: { hierarchicalDocumentSymbolSupport: true },
              publishDiagnostics: {},
              diagnostic: {},
            },
            workspace: { symbol: {}, configuration: false },
          },
        },
        options.initTimeoutMs ?? INIT_TIMEOUT_MS,
      );
      if (!isRecord(result) || !isRecord(result.capabilities)) {
        throw new LspStdioError(
          "LSP_HANDSHAKE_FAILED",
          "initialize result lacks a capabilities object",
        );
      }
      client.capabilities = result.capabilities;
      if (isRecord(result.serverInfo) && typeof result.serverInfo.name === "string") {
        client.serverInfo = {
          name: result.serverInfo.name,
          ...(typeof result.serverInfo.version === "string" ? { version: result.serverInfo.version } : {}),
        };
      }
      client.notify("initialized", {});
      return client;
    } catch (error) {
      await client.close();
      if (error instanceof LspStdioError) throw error;
      throw new LspStdioError(
        "LSP_HANDSHAKE_FAILED",
        `could not initialize "${serverName}": ${String(error)}${client.stderrSuffix()}`,
      );
    }
  }

  /** Truthy server capability (boolean or options object) for one key. */
  hasCapability(key: string): boolean {
    const value = this.capabilities[key];
    return value === true || isRecord(value);
  }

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
   * One JSON-RPC request with a hard deadline. On timeout or host abort the
   * client sends $/cancelRequest (servers that honor it can stop wasted
   * work) and the caller gets a typed LSP_TIMEOUT/LSP_CANCELLED; a late
   * response is dropped by id.
   */
  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      throw new LspStdioError("LSP_CLIENT_CLOSED", "the LSP connection is closed");
    }
    if (this.exited) {
      throw new LspStdioError(
        "LSP_SERVER_EXITED",
        `server "${this.serverName}" ${this.exitDetail ?? "is not running"}${this.stderrSuffix()}`,
      );
    }
    if (signal?.aborted) {
      throw new LspStdioError(
        "LSP_CANCELLED",
        `${method} on "${this.serverName}" was cancelled before it was sent`,
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      // An abort listener on an already-aborted signal never fires, but the
      // aborted check above and this registration run in the same sync block,
      // so no abort can slip between them.
      const onAbort = (): void => {
        // Whichever settle path deletes the pending entry first wins.
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        this.notify("$/cancelRequest", { id });
        reject(
          new LspStdioError(
            "LSP_CANCELLED",
            `${method} on "${this.serverName}" was cancelled by the host`,
          ),
        );
      };
      const cleanup = (): void => signal?.removeEventListener("abort", onAbort);
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        this.notify("$/cancelRequest", { id });
        reject(
          new LspStdioError(
            "LSP_TIMEOUT",
            `${method} on "${this.serverName}" exceeded ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        timer,
        method,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        cleanup();
        clearTimeout(timer);
        reject(
          new LspStdioError(
            "LSP_SERVER_EXITED",
            `could not write to server "${this.serverName}" (stdin closed)`,
          ),
        );
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.write({
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    });
  }

  /**
   * Polite LSP retirement: shutdown request, exit notification, then the
   * grace-and-kill ladder. Idempotent; every in-flight request fails typed.
   * True when the server answered `shutdown` in time (false on a repeated
   * call, a server already gone, an error or a timeout).
   */
  async close(): Promise<boolean> {
    if (this.closed) return false;
    this.closed = true;
    let acknowledged = false;
    if (!this.exited) {
      // Best effort: a hung server must not stall teardown.
      try {
        await this.requestUnchecked("shutdown", {}, SHUTDOWN_TIMEOUT_MS);
        acknowledged = true;
      } catch {
        // Ignored: exit/kill below still runs.
      }
      this.notify("exit");
    }
    this.failAllPending(
      new LspStdioError("LSP_CLIENT_CLOSED", "the host closed this LSP connection"),
    );
    if (this.exited) return acknowledged;
    try {
      this.child.stdin?.end();
    } catch {
      // stdin may already be gone; the kill path below still runs.
    }
    const exitedInTime = await this.waitForExit(CLOSE_GRACE_MS);
    if (!exitedInTime) {
      killTree(this.child);
      await this.waitForExit(CLOSE_GRACE_MS);
    }
    return acknowledged;
  }

  /** request() without the closed-flag gate, for the shutdown handshake. */
  private requestUnchecked(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.exited) return Promise.resolve(undefined);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new LspStdioError("LSP_TIMEOUT", `${method} exceeded ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve(undefined);
      }
    });
  }

  private wire(): void {
    // See mcp-client: an unhandled async EPIPE on stdin would crash the host.
    this.child.stdin?.on("error", () => {});
    this.child.stdout?.on("data", (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = this.decoder.push(chunk);
      } catch (error) {
        this.failAllPending(
          error instanceof LspStdioError
            ? error
            : new LspStdioError("LSP_PROTOCOL_ERROR", String(error)),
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
        new LspStdioError(
          "LSP_SPAWN_FAILED",
          `could not start "${this.serverName}": ${String(error)}`,
        ),
      );
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitDetail = `exited (code ${code ?? "null"}, signal ${signal ?? "null"})`;
      this.failAllPending(
        new LspStdioError(
          "LSP_SERVER_EXITED",
          `server "${this.serverName}" ${this.exitDetail}${this.stderrSuffix()}`,
        ),
      );
      if (!this.closed) this.onExit?.(this.exitDetail + this.stderrSuffix());
    });
  }

  private dispatch(message: unknown): void {
    if (!isRecord(message)) return;
    const { id, method } = message;
    // Response to one of our requests.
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
          new LspStdioError(
            "LSP_RPC_ERROR",
            `server error ${String(rpcError.code ?? "?")} on ${entry.method}: ${String(rpcError.message ?? "no message")}`,
          ),
        );
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    // Server-initiated request: answer the handful of protocol-required ones
    // neutrally, refuse the rest. Every id gets a response — leaving one
    // unanswered can stall servers that serialize on it.
    if (id !== undefined && id !== null) {
      if (method === "workspace/configuration") {
        const items = isRecord(message.params)
          ? (message.params.items as unknown[] | undefined)
          : undefined;
        this.write({
          jsonrpc: "2.0",
          id,
          result: Array.isArray(items) ? items.map(() => null) : [],
        });
      } else if (
        method === "client/registerCapability" ||
        method === "client/unregisterCapability" ||
        method === "window/workDoneProgress/create"
      ) {
        this.write({ jsonrpc: "2.0", id, result: null });
      } else if (method === "workspace/applyEdit") {
        // The model mutates files only through verified tools; a server-pushed
        // edit is refused so the Execute/Verify contract stays authoritative.
        this.write({ jsonrpc: "2.0", id, result: { applied: false } });
      } else {
        this.write({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `method "${method}" is not supported by the LocalHarness client`,
          },
        });
      }
      return;
    }
    // Notifications: diagnostics feed the cache, the rest is ignored.
    if (method === "textDocument/publishDiagnostics" && isRecord(message.params)) {
      const { uri, diagnostics } = message.params;
      if (typeof uri === "string" && Array.isArray(diagnostics)) {
        // Re-insert so the freshest publishers sit last, then evict oldest.
        this.publishedDiagnostics.delete(uri);
        if (this.publishedDiagnostics.size >= MAX_DIAGNOSTIC_URIS) {
          const oldest = this.publishedDiagnostics.keys().next().value;
          if (oldest !== undefined) this.publishedDiagnostics.delete(oldest);
        }
        this.publishedDiagnostics.set(uri, diagnostics);
      }
    }
  }

  private write(message: Record<string, unknown>): boolean {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed) return false;
    try {
      stdin.write(encodeFrame(message));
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
