/**
 * Isolated line matching for model-supplied regular expressions.
 *
 * JavaScript RegExp is a backtracking engine: a crafted or merely careless
 * pattern ("(a+)+b") turns one exec() into exponential time, and a single
 * hung exec cannot be interrupted on the thread that runs it. Executing the
 * match loop inside a worker thread with a hard time budget converts that
 * hang into a typed, terminable failure (the worker is killed) instead of
 * freezing the host event loop for good — the same host that must keep
 * serving Stop buttons and consent dialogs.
 *
 * The worker source is a fixed string evaluated with `eval: true`; the
 * pattern and the lines travel as data via workerData/postMessage, so no
 * model-controlled text is ever part of the evaluated code.
 */

import { Worker } from "node:worker_threads";

const WORKER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const pattern = new RegExp(workerData.source, workerData.flags);
parentPort.on("message", (lines) => {
  const offsets = new Array(lines.length);
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index]);
    offsets[index] = match ? match.index : -1;
  }
  parentPort.postMessage(offsets);
});
`;

/** The pattern exhausted its matching budget and the worker was killed. */
export class RegexScanTimeoutError extends Error {
  constructor(budgetMs: number) {
    super(
      `regex matching exceeded its ${budgetMs}ms budget — the pattern backtracks too much; ` +
        "simplify it or use a literal (regex=false) search",
    );
    this.name = "RegexScanTimeoutError";
  }
}

/**
 * One worker bound to one compiled pattern, matched against batches of lines
 * under a shared time budget. Calls are strictly sequential (the search loop
 * awaits each file before the next); the budget spans the whole scan so many
 * merely-slow files cannot add up to an unbounded stall.
 */
export class RegexLineScanner {
  private readonly worker: Worker;
  private remainingMs: number;
  private dead = false;

  constructor(
    source: string,
    flags: string,
    private readonly budgetMs: number,
  ) {
    this.remainingMs = budgetMs;
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { source, flags },
    });
    // Never keep the host process alive just because a scanner exists.
    this.worker.unref();
  }

  /** Match one batch; returns the 0-based first-match offset per line (-1 = none). */
  async matchLines(lines: readonly string[]): Promise<number[]> {
    if (this.dead || this.remainingMs <= 0) {
      throw new RegexScanTimeoutError(this.budgetMs);
    }
    const startedAt = Date.now();
    try {
      return await new Promise<number[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          void this.dispose();
          reject(new RegexScanTimeoutError(this.budgetMs));
        }, this.remainingMs);
        const onMessage = (offsets: number[]): void => {
          cleanup();
          resolve(offsets);
        };
        const onError = (error: unknown): void => {
          cleanup();
          void this.dispose();
          reject(error instanceof Error ? error : new Error(String(error)));
        };
        const onExit = (): void => {
          cleanup();
          this.dead = true;
          reject(new Error("regex worker exited unexpectedly"));
        };
        const cleanup = (): void => {
          clearTimeout(timer);
          this.worker.off("message", onMessage);
          this.worker.off("error", onError);
          this.worker.off("exit", onExit);
        };
        this.worker.on("message", onMessage);
        this.worker.on("error", onError);
        this.worker.on("exit", onExit);
        this.worker.postMessage([...lines]);
      });
    } finally {
      this.remainingMs -= Date.now() - startedAt;
    }
  }

  /** Kill the worker; safe to call more than once. */
  async dispose(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    await this.worker.terminate();
  }
}
