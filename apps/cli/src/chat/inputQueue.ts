/** Lossless line input for both interactive terminals and piped CLI runs. */

import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";

type LineWaiter = (line: string | undefined) => void;

/**
 * readline.question() drops lines that arrive before the next question is
 * registered. This queue subscribes once at startup, so a pipe may write a
 * prompt and `/exit` immediately while the host is still connecting servers.
 */
export class QueuedLineInput {
  private readonly readline: Interface;
  private readonly queued: string[] = [];
  private readonly waiters: LineWaiter[] = [];
  private closed = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
  ) {
    this.readline = createInterface({ input, output });
    this.readline.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queued.push(line);
    });
    this.readline.on("close", () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter(undefined);
    });
  }

  async read(prompt: string): Promise<string | undefined> {
    this.output.write(prompt);
    const queued = this.queued.shift();
    if (queued !== undefined) return queued;
    if (this.closed) return undefined;
    return await new Promise<string | undefined>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  onSigint(listener: () => void): void {
    this.readline.on("SIGINT", listener);
  }

  close(): void {
    if (!this.closed) this.readline.close();
  }
}
