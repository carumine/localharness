/**
 * On-demand stdio language servers for the CLI and web host.
 *
 * Connecting only validates that each configured executable exists. The first
 * operation (or a best-effort warm-up after read_file) starts one supervised
 * server per project root. A dead server still uses the same RestartGate
 * budget as before; a missing executable degrades into a visible failure
 * without preventing the rest of the session from starting.
 */

import { realpathSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { LspConfig, LspServerConfig } from "@localharness/core";
import type {
  LspBridge,
  LspOperation,
  LspOperationFailure,
  LspOperationResult,
  LspToolArguments,
} from "@localharness/lsp-bridge";
import { findExecutable } from "./doctor.js";
import { projectRootFor } from "./projectRoot.js";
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

export { projectRootFor } from "./projectRoot.js";

/** At most this many project roots stay alive for one configured server. */
export const LSP_MAX_ROOTS_PER_SERVER = 2;
/** An idle server is retired after ten minutes; the timer never holds Node open. */
export const LSP_IDLE_TIMEOUT_MS = 10 * 60 * 1_000;
/** A warm-up takes the place of another root only when that one has been quiet this long. */
export const LSP_WARM_EVICTS_AFTER_MS = 60 * 1_000;
/** Failed first starts in a row after which a server is not tried again: each one costs a handshake timeout. */
export const LSP_MAX_FAILED_STARTS = 3;

export interface LspServerFailure {
  server: string;
  reason: string;
}

function errorReason(error: unknown): string {
  return error instanceof LspStdioError
    ? `${error.code}: ${error.message}`
    : String(error);
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function failureResult(
  operation: LspOperation,
  error: unknown,
): LspOperationFailure {
  return {
    success: false,
    operation,
    error:
      error instanceof LspStdioError
        ? { code: error.code, message: error.message }
        : { code: "LSP_SERVER_EXITED", message: String(error) },
  };
}

/**
 * A restartable LspBridge for one stdio language server and one project root.
 * The first start is lazy. Later crashes use a fresh bridge and the same
 * bounded RestartGate ladder as the eager implementation did.
 */
class SupervisedLspBridge implements LspBridge {
  private inner: { client: LspStdioClient; bridge: LspStdioBridge } | undefined;
  private relaunching: Promise<LspStdioBridge> | undefined;
  private readonly gate: RestartGate;
  private closed = false;
  private gaveUp = false;
  private started = false;
  /** Why the last first start failed; unset once the server has started. */
  private startError: unknown;

  constructor(
    private readonly serverName: string,
    private readonly workspaceRoot: string,
    private readonly timeoutMs: number | undefined,
    private readonly relaunch: () => Promise<LspStdioClient>,
    private readonly onEvent: (event: ServerLifecycleEvent) => void,
    /** Outcome of a first start: nothing when it worked, else the error. */
    private readonly onFirstStart: (error?: unknown) => void,
    /** An operation went without a server because its first start failed. */
    private readonly onStartFailure: (error: unknown) => void,
    backoffMs?: readonly number[],
  ) {
    this.gate = new RestartGate(backoffMs);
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

  async execute(
    operation: LspOperation,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationResult> {
    let bridge: LspStdioBridge;
    try {
      bridge = await this.ensureAlive();
    } catch (error) {
      // A cooldown, a spent restart budget or a closing session is not a
      // server that cannot start: only that one is recorded as a failure.
      if (this.startError !== undefined) this.onStartFailure(this.startError);
      return failureResult(operation, error);
    }
    const result = await bridge.execute(operation, args, signal);
    if (result.success || result.error.code !== "LSP_SERVER_EXITED") {
      return result;
    }
    // A readonly operation that died mid-flight is retried once on a fresh
    // server. If the gate refuses, the original typed failure stands.
    try {
      const revived = await this.ensureAlive();
      return await revived.execute(operation, args, signal);
    } catch {
      return result;
    }
  }

  /** Best-effort start used by read_file warming; callers never see errors. */
  async warm(): Promise<void> {
    try {
      await this.ensureAlive();
    } catch {
      // The operation which eventually uses this entry reports the typed error.
    }
  }

  private async ensureAlive(): Promise<LspStdioBridge> {
    if (this.closed) {
      throw new LspStdioError("LSP_CLIENT_CLOSED", "the LSP connection is closed");
    }
    if (this.inner?.client.alive) return this.inner.bridge;
    if (this.relaunching) return this.relaunching;
    // The first lazy start is not a restart and does not spend the restart
    // budget; the pool counts the ones that fail (LSP_MAX_FAILED_STARTS).
    const restarting = this.started;
    if (restarting) {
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
    }
    this.relaunching = this.relaunch().then(
      async (client) => {
        if (this.closed) {
          await client.close();
          this.relaunching = undefined;
          throw new LspStdioError(
            "LSP_CLIENT_CLOSED",
            "the LSP connection is closed",
          );
        }
        this.relaunching = undefined;
        const restart = this.started;
        this.adopt(client);
        this.started = true;
        this.startError = undefined;
        if (!restart) this.onFirstStart();
        this.gate.noteAlive();
        if (restart) {
          this.onEvent({
            server: this.serverName,
            kind: "restarted",
            detail: `restart ${this.gate.attempt}/${this.gate.budget} succeeded`,
          });
        }
        return this.inner!.bridge;
      },
      (error) => {
        this.relaunching = undefined;
        if (restarting) this.gate.noteFailedAttempt();
        else {
          this.startError = error;
          this.onFirstStart(error);
        }
        throw error instanceof LspStdioError
          ? error
          : new LspStdioError(
              "LSP_SERVER_EXITED",
              `${restarting ? "restart" : "start"} of "${this.serverName}" failed: ${String(error)}`,
            );
      },
    );
    return this.relaunching;
  }

  async close(): Promise<void> {
    this.closed = true;
    const inner = this.inner;
    this.inner = undefined;
    const pending = this.relaunching;
    await Promise.allSettled([
      ...(inner
        ? [
            (async () => {
              inner.client.onExit = undefined;
              await inner.client.close();
            })(),
          ]
        : []),
      ...(pending ? [pending.catch(() => undefined)] : []),
    ]);
  }
}

interface RootEntry {
  root: string;
  supervisor: SupervisedLspBridge;
  lastUsed: number;
  active: number;
  timer: NodeJS.Timeout | undefined;
  retirement: Promise<void>;
}

interface OnDemandOptions {
  serverName: string;
  server: LspServerConfig;
  executable: string;
  workspaceRoot: string;
  clientName?: string;
  clientVersion?: string;
  allowSsh?: boolean;
  restartBackoffMs?: readonly number[];
  onEvent: (event: ServerLifecycleEvent) => void;
  /** The server started: a failure recorded before no longer holds. */
  onStarted: () => void;
  onStartFailure: (error: unknown) => void;
}

/** Pool of supervised servers, keyed by (configured server, project root). */
class OnDemandServerBridge implements LspBridge {
  private readonly roots = new Map<string, RootEntry>();
  private readonly retired = new Set<Promise<void>>();
  private closed = false;
  private failedStarts = 0;

  constructor(private readonly options: OnDemandOptions) {}

  private get hopeless(): boolean {
    return this.failedStarts >= LSP_MAX_FAILED_STARTS;
  }

  async execute(
    operation: LspOperation,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationResult> {
    const absolute = this.absoluteFile(args.file);
    if (absolute === undefined) {
      return {
        success: false,
        operation,
        error: {
          code: "LSP_PROVIDER_ERROR",
          message: `file must name a file inside the workspace: ${args.file ?? "(missing)"}`,
        },
      };
    }
    if (this.hopeless) {
      return failureResult(
        operation,
        new LspStdioError(
          "LSP_SERVER_EXITED",
          `server "${this.options.serverName}" failed to start ${this.failedStarts} times and is not tried again in this session`,
        ),
      );
    }
    const entry = this.entryFor(absolute, 0)!;
    entry.active += 1;
    this.clearTimer(entry);
    try {
      await entry.retirement;
      if (this.closed) {
        return failureResult(
          operation,
          new LspStdioError("LSP_CLIENT_CLOSED", "the LSP connection is closed"),
        );
      }
      return await entry.supervisor.execute(
        operation,
        { ...args, file: absolute },
        signal,
      );
    } catch (error) {
      return failureResult(operation, error);
    } finally {
      this.release(entry);
    }
  }

  /**
   * Start without awaiting and without surfacing a failure. A read is a hint,
   * not a need: it never takes the place of a root that is busy or was used
   * in the last minute, or reading across projects would start and stop
   * servers in a loop.
   */
  warm(file: string): void {
    if (this.closed || this.hopeless) return;
    const absolute = this.absoluteFile(file);
    if (absolute === undefined) return;
    const entry = this.entryFor(absolute, LSP_WARM_EVICTS_AFTER_MS);
    if (!entry) return;
    entry.active += 1;
    this.clearTimer(entry);
    void (async () => {
      try {
        await entry.retirement;
        if (!this.closed) await entry.supervisor.warm();
      } catch {
        // Warm-up is deliberately invisible; execute reports any real error.
      } finally {
        this.release(entry);
      }
    })();
  }

  private release(entry: RootEntry): void {
    entry.active -= 1;
    entry.lastUsed = Date.now();
    void this.makeRoom(0, 0);
    this.armIdle(entry);
  }

  /**
   * Retire the least recently used roots until `more` fit under the cap. A
   * root with an operation in flight is never closed: when all are busy the
   * cap is exceeded until one is done (see release).
   */
  private async makeRoom(more: number, quietForMs: number): Promise<void> {
    const closing: Array<Promise<void>> = [];
    while (this.roots.size + more > LSP_MAX_ROOTS_PER_SERVER) {
      const oldest = [...this.roots.values()]
        .filter((entry) => entry.active === 0 && Date.now() - entry.lastUsed >= quietForMs)
        .sort((left, right) => left.lastUsed - right.lastUsed)[0];
      if (!oldest) break;
      this.roots.delete(oldest.root);
      closing.push(this.retire(oldest));
    }
    await Promise.all(closing);
  }

  private absoluteFile(file: string | undefined): string | undefined {
    if (!file?.trim()) return undefined;
    const workspace = resolve(this.options.workspaceRoot);
    const absolute = resolve(workspace, file);
    const rel = relative(workspace, absolute);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    // projectRootFor uses real paths for links inside the workspace. Use the
    // same identity for the document URI and the per-root bridge boundary.
    const realWorkspace = realPath(workspace);
    const realAbsolute = realPath(absolute);
    const realRel = relative(realWorkspace, realAbsolute);
    if (
      realRel !== ".." &&
      !realRel.startsWith(`..${sep}`) &&
      !isAbsolute(realRel)
    ) {
      return realAbsolute;
    }
    return absolute;
  }

  /** The entry of the file's project; undefined when a warm-up (quietForMs > 0) finds no room. */
  private entryFor(absolute: string, quietForMs: number): RootEntry | undefined {
    const root = projectRootFor(absolute, this.options.workspaceRoot);
    const existing = this.roots.get(root);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }
    const retirement = this.makeRoom(1, quietForMs);
    if (quietForMs > 0 && this.roots.size >= LSP_MAX_ROOTS_PER_SERVER) return undefined;
    const supervisor = new SupervisedLspBridge(
      this.options.serverName,
      root,
      this.options.server.timeoutMs,
      () => {
        const rootUri = pathToFileURL(root).toString();
        return LspStdioClient.connect(
          this.options.serverName,
          {
            command: this.options.executable,
            args: this.options.server.args,
            env: this.options.server.env,
            shell: this.options.server.shell,
          },
          rootUri,
          root,
          {
            clientName: this.options.clientName,
            clientVersion: this.options.clientVersion,
            allowSsh: this.options.allowSsh,
          },
        );
      },
      this.options.onEvent,
      (error) => {
        this.failedStarts = error === undefined ? 0 : this.failedStarts + 1;
        if (error === undefined) this.options.onStarted();
      },
      this.options.onStartFailure,
      this.options.restartBackoffMs,
    );
    const entry: RootEntry = {
      root,
      supervisor,
      lastUsed: Date.now(),
      active: 0,
      timer: undefined,
      retirement,
    };
    this.roots.set(root, entry);
    return entry;
  }

  private clearTimer(entry: RootEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private armIdle(entry: RootEntry): void {
    if (
      this.closed ||
      entry.active > 0 ||
      this.roots.get(entry.root) !== entry
    ) {
      return;
    }
    this.clearTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (
        this.closed ||
        entry.active > 0 ||
        this.roots.get(entry.root) !== entry
      ) {
        return;
      }
      this.roots.delete(entry.root);
      void this.retire(entry);
    }, LSP_IDLE_TIMEOUT_MS);
    entry.timer.unref();
  }

  private retire(entry: RootEntry): Promise<void> {
    this.clearTimer(entry);
    const closing = entry.supervisor.close().catch(() => undefined);
    this.retired.add(closing);
    void closing.then(
      () => this.retired.delete(closing),
      () => this.retired.delete(closing),
    );
    return closing;
  }

  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.roots.values()];
    this.roots.clear();
    const pending = [...this.retired];
    for (const entry of entries) pending.push(this.retire(entry));
    await Promise.allSettled(pending);
  }
}

export interface LspRuntime {
  /** Router over servers whose executables were found; starts nothing yet. */
  bridge: LspBridge | undefined;
  /** One human-readable line per configured server, for startup banners. */
  summaries: string[];
  failures: LspServerFailure[];
  /** Best-effort start for a file; never waits and never reports errors. */
  warm(file: string): void;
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
  const onDemand: Array<{ name: string; extensions: readonly string[]; bridge: OnDemandServerBridge }> = [];
  const routed: RoutedLspServer[] = [];
  if (!lsp) {
    return {
      bridge: undefined,
      summaries,
      failures,
      warm: () => {},
      close: async () => {},
    };
  }

  const recordStartFailure = (serverName: string, error: unknown): void => {
    if (failures.some((failure) => failure.server === serverName)) return;
    const reason = errorReason(error);
    failures.push({ server: serverName, reason });
    const index = summaries.findIndex((line) => line.startsWith(`${serverName}:`));
    if (index !== -1) summaries[index] = `${serverName}: FAILED — ${reason}`;
    options.onServerEvent?.({ server: serverName, kind: "failed", detail: reason });
  };
  const clearStartFailure = (serverName: string, summary: string): void => {
    const failed = failures.findIndex((failure) => failure.server === serverName);
    if (failed === -1) return;
    failures.splice(failed, 1);
    const index = summaries.findIndex((line) => line.startsWith(`${serverName}:`));
    if (index !== -1) summaries[index] = summary;
  };

  // No connection is opened here. findExecutable only stats/resolves the
  // command, using the server's own environment (including its PATH).
  for (const [serverName, server] of Object.entries(lsp.servers)) {
    const env = { ...process.env, ...(server.env ?? {}) };
    const executable = findExecutable(server.command, workspaceRoot, env);
    if (executable === undefined) {
      const reason = `${server.command} not found ${/[\\/]/u.test(server.command) ? "or not executable" : "on PATH"}`;
      failures.push({ server: serverName, reason });
      summaries.push(`${serverName}: FAILED — ${reason}`);
      continue;
    }
    const summary = `${serverName}: on demand (${server.extensions.join(" ")})`;
    const bridge = new OnDemandServerBridge({
      serverName,
      server,
      executable,
      workspaceRoot,
      clientName: options.clientName,
      clientVersion: options.clientVersion,
      allowSsh: options.allowSsh,
      restartBackoffMs: options.restartBackoffMs,
      onEvent: options.onServerEvent ?? (() => {}),
      onStarted: () => clearStartFailure(serverName, summary),
      onStartFailure: (error) => recordStartFailure(serverName, error),
    });
    onDemand.push({ name: serverName, extensions: server.extensions, bridge });
    routed.push({ name: serverName, extensions: server.extensions, bridge });
    summaries.push(summary);
  }

  return {
    bridge: routed.length > 0 ? new LspRouterBridge(routed) : undefined,
    summaries,
    failures,
    warm: (file) => {
      const extension = extname(file).toLowerCase();
      const match = onDemand.find((candidate) => candidate.extensions.includes(extension));
      match?.bridge.warm(file);
    },
    close: async () => {
      await Promise.allSettled(onDemand.map((candidate) => candidate.bridge.close()));
    },
  };
}
