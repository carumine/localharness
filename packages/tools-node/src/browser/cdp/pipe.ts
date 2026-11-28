/**
 * Chrome DevTools Protocol over a pipe: the transport of the browser tools.
 *
 * `--remote-debugging-pipe` makes Chrome read commands from its fd 3 and write
 * answers and events to its fd 4, as JSON messages terminated by a NUL byte.
 * No debugging socket listens anywhere, so no other page or local process can
 * drive the browser, and no WebSocket client has to be written.
 *
 * Responsibilities are narrow, as in the MCP and LSP clients: framing, request
 * correlation with a deadline per call, event fan-out (flat sessions: the
 * `sessionId` travels in every message), and a close that rejects every call
 * still pending. A browser that breaks framing or exits mid-call surfaces as a
 * typed CdpError on every affected call, never as a hang.
 */

/** Hard ceiling of one message; a screenshot of a long page stays far below. */
export const MAX_CDP_MESSAGE_BYTES = 32 * 1024 * 1024;
/** Default deadline of one command. */
export const DEFAULT_CDP_TIMEOUT_MS = 30_000;

export class CdpError extends Error {
  constructor(
    readonly code: "CDP_TIMEOUT" | "CDP_CLOSED" | "CDP_PROTOCOL" | "CDP_REMOTE" | "CDP_TOO_LARGE",
    message: string,
  ) {
    super(message);
    this.name = "CdpError";
  }
}

/** The two ends of the pipe, as Node streams (the child's fd 3 and fd 4). */
export interface CdpStreams {
  /** Where commands are written (the browser's fd 3). */
  input: NodeJS.WritableStream;
  /** Where answers and events are read (the browser's fd 4). */
  output: NodeJS.ReadableStream;
}

export type CdpEventListener = (params: Record<string, unknown>, sessionId: string | undefined) => void;

/**
 * The minimal surface every browser module depends on: send a command, listen
 * to events. snapshot.ts and actions.ts see nothing else, which is the seam a
 * Playwright-based implementation could replace later.
 */
export interface CdpSender {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: { sessionId?: string; timeoutMs?: number },
  ): Promise<T>;
  on(method: string, listener: CdpEventListener): () => void;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export class CdpConnection implements CdpSender {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private buffer: Buffer[] = [];
  private buffered = 0;
  private closedReason: string | undefined;

  constructor(private readonly streams: CdpStreams) {
    streams.output.on("data", (chunk: Buffer | string) => this.onData(chunk));
    streams.output.on("end", () => this.close("the browser closed the pipe"));
    streams.output.on("error", (error: Error) => this.close(`pipe error: ${error.message}`));
    streams.input.on("error", (error: Error) => this.close(`pipe error: ${error.message}`));
  }

  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    options: { sessionId?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.closedReason !== undefined) {
      return Promise.reject(new CdpError("CDP_CLOSED", `${method}: ${this.closedReason}`));
    }
    const id = this.nextId++;
    const message = JSON.stringify({
      id,
      method,
      params,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    });
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError("CDP_TIMEOUT", `${method}: no answer from the browser in ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (value: Record<string, unknown>) => void,
        reject,
        timer,
        method,
      });
      this.streams.input.write(`${message}\0`);
    });
  }

  on(method: string, listener: CdpEventListener): () => void {
    let set = this.listeners.get(method);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  /** Called once, with the reason, when the connection ends for any cause. */
  onClose(listener: (reason: string) => void): () => void {
    if (this.closedReason !== undefined) {
      listener(this.closedReason);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** Reject every pending call and stop reading. Idempotent. */
  close(reason = "the connection was closed"): void {
    if (this.closedReason !== undefined) return;
    this.closedReason = reason;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new CdpError("CDP_CLOSED", `${pending.method}: ${reason}`));
      this.pending.delete(id);
    }
    this.buffer = [];
    this.buffered = 0;
    for (const listener of this.closeListeners) listener(reason);
    this.closeListeners.clear();
  }

  private onData(chunk: Buffer | string): void {
    if (this.closedReason !== undefined) return;
    let data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    for (;;) {
      const end = data.indexOf(0);
      if (end === -1) {
        this.buffer.push(data);
        this.buffered += data.byteLength;
        if (this.buffered > MAX_CDP_MESSAGE_BYTES) {
          this.close(`a message from the browser exceeded ${MAX_CDP_MESSAGE_BYTES} bytes`);
        }
        return;
      }
      const head = data.subarray(0, end);
      const whole = this.buffer.length === 0 ? head : Buffer.concat([...this.buffer, head]);
      this.buffer = [];
      this.buffered = 0;
      if (whole.byteLength > MAX_CDP_MESSAGE_BYTES) {
        this.close(`a message from the browser exceeded ${MAX_CDP_MESSAGE_BYTES} bytes`);
        return;
      }
      if (whole.byteLength > 0) this.dispatch(whole.toString("utf8"));
      if (this.closedReason !== undefined) return;
      data = data.subarray(end + 1);
    }
  }

  private dispatch(text: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      message = parsed as Record<string, unknown>;
    } catch {
      this.close("the browser sent a message that is not JSON");
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      const error = message.error as { message?: unknown; code?: unknown } | undefined;
      if (error !== undefined) {
        pending.reject(
          new CdpError("CDP_REMOTE", `${pending.method}: ${typeof error.message === "string" ? error.message : "error"}`),
        );
      } else {
        pending.resolve((message.result as Record<string, unknown> | undefined) ?? {});
      }
      return;
    }
    if (typeof message.method === "string") {
      const set = this.listeners.get(message.method);
      if (set === undefined) return;
      const params = (message.params as Record<string, unknown> | undefined) ?? {};
      const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
      for (const listener of [...set]) {
        try {
          listener(params, sessionId);
        } catch {
          // A listener bug must not break the transport for every other call.
        }
      }
    }
  }
}

/** Wait for one event, with a deadline; resolves undefined on timeout. */
export function waitForEvent(
  cdp: Pick<CdpSender, "on">,
  method: string,
  timeoutMs: number,
  predicate: (params: Record<string, unknown>, sessionId: string | undefined) => boolean = () => true,
): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve(undefined);
    }, timeoutMs);
    const off = cdp.on(method, (params, sessionId) => {
      if (!predicate(params, sessionId)) return;
      clearTimeout(timer);
      off();
      resolve(params);
    });
  });
}
