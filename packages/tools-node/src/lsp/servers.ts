/**
 * Host helper for the CLI's stdio language servers: launch every configured
 * server, wrap the survivors in an extension router, and hand back one
 * LspBridge ready for the unchanged createLspTools. Mirrors
 * connectMcpServers: one dead server degrades into a visible failure line
 * and missing coverage for its extensions, never a broken chat.
 */

import { pathToFileURL } from "node:url";
import type { LspConfig } from "@localharness/core";
import type {
  LspBridge,
  LspOperation,
  LspOperationFailure,
  LspOperationSuccess,
  LspToolArguments,
} from "@localharness/lsp-bridge";
import {
  LspRouterBridge,
  LspStdioBridge,
  LspStdioClient,
  LspStdioError,
  type RoutedLspServer,
} from "./stdio/index.js";
import {
  RestartGate,
  type ServerLifecycleEvent,
} from "../restartGate.js";

export interface LspServerFailure {
  server: string;
  reason: string;
}

/**
 * A restartable LspBridge for one stdio language server. When the process
 * dies, the next operation relaunches it under the RestartGate budget with a
 * FRESH LspStdioBridge (the old open-document cache describes a server that
 * no longer exists). Unlike MCP tools, every routed LSP operation is
 * readonly, so an operation that died mid-flight is transparently retried
 * once on the relaunched server.
 */
class SupervisedLspBridge implements LspBridge {
  private inner: { client: LspStdioClient; bridge: LspStdioBridge } | undefined;
  private relaunching: Promise<LspStdioBridge> | undefined;
  private readonly gate: RestartGate;
  private closed = false;
  private gaveUp = false;

  constructor(
    private readonly serverName: string,
    private readonly workspaceRoot: string,
    private readonly timeoutMs: number | undefined,
    initial: LspStdioClient,
    private readonly relaunch: () => Promise<LspStdioClient>,
    private readonly onEvent: (event: ServerLifecycleEvent) => void,
    backoffMs?: readonly number[],
  ) {
    this.gate = new RestartGate(backoffMs);
    this.adopt(initial);
  }

  private adopt(client: LspStdioClient): void {
    this.inner = {
      client,
      bridge: new LspStdioBridge(this.workspaceRoot, client, {
        timeoutMs: this.timeoutMs,
      }),
    };
    client.onExit = (detail) => {
      this.gate.noteDeath();
      this.onEvent({ server: this.serverName, kind: "died", detail });
    };
  }

  async execute<O extends LspOperation>(
    operation: O,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationSuccess<O> | LspOperationFailure<O>> {
    let bridge: LspStdioBridge;
    try {
      bridge = await this.ensureAlive();
    } catch (error) {
      return this.failure(operation, error);
    }
    const result = await bridge.execute(operation, args, signal);
    if (result.success || result.error.code !== "LSP_SERVER_EXITED") {
      return result;
    }
    // The server died under a readonly operation: one transparent retry on
    // a relaunched server is safe. If the gate refuses, the original typed
    // failure stands.
    try {
      const revived = await this.ensureAlive();
      return await revived.execute(operation, args, signal);
    } catch {
      return result;
    }
  }

  private async ensureAlive(): Promise<LspStdioBridge> {
    if (this.closed) {
      throw new LspStdioError("LSP_CLIENT_CLOSED", "the LSP connection is closed");
    }
    if (this.inner?.client.alive) return this.inner.bridge;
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
      throw new LspStdioError(
        "LSP_SERVER_EXITED",
        `server "${this.serverName}" is down and its restart budget for this session is exhausted`,
      );
    }
    if (admission.verdict === "wait") {
      throw new LspStdioError(
        "LSP_SERVER_EXITED",
        `server "${this.serverName}" crashed recently; a restart is allowed in ${Math.ceil(admission.remainingMs / 1000)}s — retry then`,
      );
    }
    this.gate.consume();
    this.relaunching = this.relaunch().then(
      (client) => {
        this.relaunching = undefined;
        if (this.closed) {
          void client.close();
          throw new LspStdioError(
            "LSP_CLIENT_CLOSED",
            "the LSP connection is closed",
          );
        }
        this.adopt(client);
        this.gate.noteAlive();
        this.onEvent({
          server: this.serverName,
          kind: "restarted",
          detail: `restart ${this.gate.attempt}/${this.gate.budget} succeeded`,
        });
        return this.inner!.bridge;
      },
      (error) => {
        this.relaunching = undefined;
        this.gate.noteFailedAttempt();
        throw error instanceof LspStdioError
          ? error
          : new LspStdioError(
              "LSP_SERVER_EXITED",
              `restart of "${this.serverName}" failed: ${String(error)}`,
            );
      },
    );
    return this.relaunching;
  }

  private failure<O extends LspOperation>(
    operation: O,
    error: unknown,
  ): LspOperationFailure<O> {
    return {
      success: false,
      operation,
      error:
        error instanceof LspStdioError
          ? { code: error.code, message: error.message }
          : { code: "LSP_SERVER_EXITED", message: String(error) },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const inner = this.inner;
    this.inner = undefined;
    if (inner) {
      inner.client.onExit = undefined;
      await inner.client.close();
    }
    // A relaunch still in flight retires itself via the closed check above.
  }
}

export interface LspRuntime {
  /** Router over every connected server, or undefined when none survived. */
  bridge: LspBridge | undefined;
  /** One human-readable line per configured server, for startup banners. */
  summaries: string[];
  failures: LspServerFailure[];
  close(): Promise<void>;
}

export interface ConnectLspOptions {
  clientName?: string;
  clientVersion?: string;
  /** Crash/restart notifications, for host banners. */
  onServerEvent?: (event: ServerLifecycleEvent) => void;
  /** Restart ladder override (tests); defaults to 0s/5s/25s. */
  restartBackoffMs?: readonly number[];
  /** Explicit profile opt-in for SSH/SCP/SFTP transports. */
  allowSsh?: boolean;
}

export async function connectLspServers(
  lsp: LspConfig | undefined,
  workspaceRoot: string,
  options: ConnectLspOptions = {},
): Promise<LspRuntime> {
  const summaries: string[] = [];
  const failures: LspServerFailure[] = [];
  const supervised: SupervisedLspBridge[] = [];
  const routed: RoutedLspServer[] = [];
  if (!lsp) {
    return { bridge: undefined, summaries, failures, close: async () => {} };
  }
  const rootUri = pathToFileURL(workspaceRoot).toString();
  // Connections run in parallel — a dead server costs its own handshake
  // timeout, not everyone else's. Registration below stays in config order,
  // so routing and banners remain deterministic anyway.
  const connections = await Promise.all(
    Object.entries(lsp.servers).map(
      async ([serverName, server]): Promise<
        | { serverName: string; server: typeof lsp.servers[string]; client: LspStdioClient }
        | { serverName: string; error: unknown }
      > => {
        try {
          const client = await LspStdioClient.connect(
            serverName,
            {
              command: server.command,
              args: server.args,
              env: server.env,
              shell: server.shell,
            },
            rootUri,
            workspaceRoot,
            {
              clientName: options.clientName,
              clientVersion: options.clientVersion,
              allowSsh: options.allowSsh,
            },
          );
          return { serverName, server, client };
        } catch (error) {
          return { serverName, error };
        }
      },
    ),
  );
  for (const connection of connections) {
    if ("error" in connection) {
      const reason =
        connection.error instanceof LspStdioError
          ? `${connection.error.code}: ${connection.error.message}`
          : String(connection.error);
      failures.push({ server: connection.serverName, reason });
      summaries.push(`${connection.serverName}: FAILED — ${reason}`);
      continue;
    }
    const { serverName, server, client } = connection;
    // The router talks to a supervisor so a crashed server relaunches
    // (under the RestartGate budget) instead of staying down all session.
    const bridge = new SupervisedLspBridge(
      serverName,
      workspaceRoot,
      server.timeoutMs,
      client,
      () =>
        LspStdioClient.connect(
          serverName,
          {
            command: server.command,
            args: server.args,
            env: server.env,
            shell: server.shell,
          },
          rootUri,
          workspaceRoot,
          {
            clientName: options.clientName,
            clientVersion: options.clientVersion,
            allowSsh: options.allowSsh,
          },
        ),
      options.onServerEvent ?? (() => {}),
      options.restartBackoffMs,
    );
    supervised.push(bridge);
    routed.push({
      name: serverName,
      extensions: server.extensions,
      bridge,
    });
    summaries.push(`${serverName}: ready (${server.extensions.join(" ")})`);
  }
  return {
    bridge: routed.length > 0 ? new LspRouterBridge(routed) : undefined,
    summaries,
    failures,
    close: async () => {
      await Promise.allSettled(
        supervised.map((supervisor) => supervisor.close()),
      );
    },
  };
}
