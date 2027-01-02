/** Drain terminal lines at the core's safe checkpoints. */

import type { DuringTurnMessage } from "@localharness/core";
import { parseSessionInput } from "./commands.js";

/** The part of QueuedLineInput needed by the drain, kept mockable in tests. */
export interface DuringTurnQueue {
  drain(): string[];
  prepend(lines: readonly string[]): void;
}

export type ComposeDuringTurnMessage = (
  text: string,
) => Promise<DuringTurnMessage>;

/**
 * Compose messages before the first command. A command is a barrier: it and
 * every line after it go back to the front of the queue in their original
 * order. The snapshot is intentional: a line typed while composition is
 * asynchronous stays queued for the next safe checkpoint, behind lines that
 * were already waiting, and is never lost.
 */
export async function drainDuringTurnMessages(
  queue: DuringTurnQueue,
  compose: ComposeDuringTurnMessage,
): Promise<DuringTurnMessage[]> {
  const lines = queue.drain();
  const messages: DuringTurnMessage[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const command = parseSessionInput(lines[index]!.trim());
    if (command.kind !== "message") {
      queue.prepend(lines.slice(index));
      break;
    }
    if (command.text === "") continue;
    messages.push(await compose(command.text));
  }
  return messages;
}
