/** Lossless line input for both interactive terminals and piped CLI runs. */

import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";

type LineWaiter = (line: string | undefined) => void;

interface FreshWaiter {
  resolve: LineWaiter;
  prompt: string;
  yes: ReadonlySet<string>;
  /** A partially typed line at the prompt belongs to the conversation. */
  skipFirst: boolean;
}

const negativeAnswers = new Set(["n", "no", ""]);
const normalized = (line: string): string => line.trim().toLowerCase();

/**
 * readline.question() drops lines that arrive before the next question is
 * registered. This queue subscribes once at startup, so a pipe may write a
 * prompt and `/exit` immediately while the host is still connecting servers.
 */
export class QueuedLineInput {
  private readonly readline: Interface;
  private readonly queued: string[] = [];
  private readonly waiters: LineWaiter[] = [];
  /** Reads that must not consume lines queued before their prompt. */
  private readonly freshWaiters: FreshWaiter[] = [];
  private closed = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
  ) {
    this.readline = createInterface({ input, output });
    this.readline.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(line);
        return;
      }
      const freshWaiter = this.freshWaiters[0];
      if (freshWaiter) {
        // Text already in readline's buffer was being written as a message
        // when the question arrived. Finish that line as a message, then ask
        // the confirmation again; even "y" in that line is not an answer.
        if (freshWaiter.skipFirst) {
          freshWaiter.skipFirst = false;
          this.queued.push(line);
          this.output.write(freshWaiter.prompt);
          return;
        }
        const answer = normalized(line);
        if (negativeAnswers.has(answer) || freshWaiter.yes.has(answer)) {
          this.freshWaiters.shift();
          freshWaiter.resolve(line);
          return;
        }
        // A non-answer is a human message, not a discarded keystroke. Keep
        // the same waiter so several lines in one input chunk are handled in
        // order, and repeat the question for the next answer.
        this.queued.push(line);
        this.output.write(freshWaiter.prompt);
        return;
      }
      this.queued.push(line);
    });
    this.readline.on("close", () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter(undefined);
      for (const waiter of this.freshWaiters.splice(0)) waiter.resolve(undefined);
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

  /**
   * Read a confirmation answer written after this prompt. Lines already in
   * the queue belong to the conversation and stay there for the next turn.
   * A line that began before the prompt is always such a message. Other
   * non-answers are queued too, and the question is repeated until y/yes,
   * n/no or an empty line (plus any caller-supplied affirmative answers)
   * arrives. Piped input uses read() and is deliberately unaffected.
   */
  async readFresh(
    prompt: string,
    affirmative: readonly string[] = ["y", "yes"],
  ): Promise<string | undefined> {
    const skipFirst = this.readline.line.length > 0;
    const yes = new Set(affirmative.map(normalized));
    this.output.write(prompt);
    if (this.closed) return undefined;
    return await new Promise<string | undefined>((resolve) => {
      this.freshWaiters.push({ resolve, prompt, yes, skipFirst });
    });
  }

  /** Remove the currently queued lines without waiting for more input. */
  drain(): string[] {
    return this.queued.splice(0);
  }

  /** Put lines back at the front, preserving their original order. */
  prepend(lines: readonly string[]): void {
    this.queued.unshift(...lines);
  }

  onSigint(listener: () => void): void {
    this.readline.on("SIGINT", listener);
  }

  close(): void {
    if (!this.closed) this.readline.close();
  }
}
