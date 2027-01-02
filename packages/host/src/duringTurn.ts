/** Drain queued chat input at the core's safe checkpoints. */

import type { DuringTurnMessage } from "@localharness/core";
import { parseChatCommand, type ChatCommandName } from "./chatCommands.js";
import type { UploadedDocument } from "./turnInput.js";

export interface QueuedChatMessage {
  text: string;
  images?: string[];
  /** Host-owned uploads are composed into the text at the safe checkpoint. */
  documents?: UploadedDocument[];
}

/** The queue operations needed by the drain, kept mockable in tests. */
export interface DuringTurnQueue {
  drain(): QueuedChatMessage[];
  prepend(messages: readonly QueuedChatMessage[]): void;
}

export type ComposeQueuedMessage = (
  message: QueuedChatMessage,
) => Promise<DuringTurnMessage>;

/**
 * `/record` and `/compact` have their own parsers. Every other command is
 * recognized by the shared chat parser. A command is a barrier: it and all
 * later queued messages stay behind the messages already drained.
 */
export async function drainDuringTurnMessages(
  queue: DuringTurnQueue,
  available: readonly ChatCommandName[],
  ownCommand: (text: string) => boolean,
  compose: ComposeQueuedMessage,
): Promise<DuringTurnMessage[]> {
  const pending = queue.drain();
  const messages: DuringTurnMessage[] = [];
  for (let index = 0; index < pending.length; index += 1) {
    const queued = pending[index]!;
    const trimmed = queued.text.trim();
    const hasImages = Boolean(queued.images?.length);
    const command = hasImages
      ? undefined
      : parseChatCommand(trimmed, available);
    const barrier = !hasImages && (
      ownCommand(trimmed) ||
      (command !== undefined && command.kind !== "message")
    );
    if (barrier) {
      // Lines typed while compose() was awaiting stay behind this barrier.
      queue.prepend(pending.slice(index));
      break;
    }
    const text = command?.kind === "message" ? command.text : trimmed;
    if (text === "" && !hasImages) continue;
    try {
      messages.push(await compose({
        text,
        ...(queued.images ? { images: queued.images } : {}),
        ...(queued.documents ? { documents: queued.documents } : {}),
      }));
    } catch {
      // Nothing typed is lost: the message waits for the next checkpoint, or
      // for the end of the turn, where a failure is reported as for any other.
      queue.prepend(pending.slice(index));
      break;
    }
  }
  return messages;
}
