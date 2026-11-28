/**
 * The text a viewer left, held on the owner's machine until the owner looks at it.
 *
 * The hub hands text over and forgets about it: the read that returned it also
 * removed it from the queue, because a hub that kept it would show the same
 * message twice the next time the owner asks. From that moment the message lives
 * here, on the machine that runs the chat, and nothing else decides what happens
 * to it. That is the whole reason this file exists: the transport and the queue
 * are the hub's business, and what is the hub's business must not be what the
 * owner's chat does. A message is never a command — it becomes a message in the
 * chat only when a person here puts it there.
 *
 * Two things a host would otherwise each get subtly wrong are kept here once:
 *
 *   **dedup**  delivery is at-least-once. A read whose bytes were written and
 *              whose socket then hung up can hand the same message over twice.
 *              A duplicate shown as a second message is a viewer saying the same
 *              thing twice, which is exactly the confusion worth preventing.
 *   **a cap**  a viewer can type faster than anyone reads, and a phone left
 *              typing into a chat nobody opened must not grow the owner's memory.
 *              The oldest go first: what someone wrote an hour ago and nobody has
 *              read is not what they still mean.
 *
 * The text is kept exactly as it arrived. Sanitising it is the job of whoever
 * shows it — a terminal has control characters to fear, a webview does not — and
 * a draft has to be the words the viewer typed, not a filtered version of them.
 */

import type { MirrorIncoming } from "./mirrorClient.js";

/** One message waiting for the owner, with the chat it belongs to. */
export interface MirrorInboxItem {
  /** The hub's id for it; what keeps a redelivery from being shown twice. */
  id: string;
  /** The copy's id, so a session mirroring several chats knows which one. */
  chatId: string;
  /** Exactly what the viewer typed. Nothing here attaches meaning to it. */
  text: string;
  /** When it reached the hub, ISO. */
  at: string;
}

export interface MirrorInboxOptions {
  /** Beyond this the oldest messages go. Default 32. */
  maxItems?: number;
  /** After anything changed, so a host can redraw a badge or a notice. */
  onChange?: (count: number) => void;
  /** One line per message thrown away, and per duplicate ignored. */
  onProblem?: (message: string) => void;
}

export interface MirrorInbox {
  /**
   * What a host passes as `MirrorSettings.onInput`. Idempotent per message id,
   * so a redelivery does not become a second message on screen; the answer is how
   * many were new, which is what a host needs to know before it notifies anyone.
   */
  collect(items: readonly MirrorIncoming[], chatId?: string): number;
  /** What is waiting, oldest first. A view, not a copy to mutate. */
  pending(): readonly MirrorInboxItem[];
  /** Take the oldest `count` out (default 1) — what a host does when the owner picks one. */
  take(count?: number): MirrorInboxItem[];
  /** Forget everything waiting; returns how many went. */
  clear(): number;
  readonly count: number;
  /** Messages lost because nobody read them, since this inbox existed. */
  readonly dropped: number;
}

export function createMirrorInbox(options: MirrorInboxOptions = {}): MirrorInbox {
  const maxItems = Math.max(1, options.maxItems ?? 32);
  const onChange = options.onChange;
  const onProblem = options.onProblem;
  const items: MirrorInboxItem[] = [];
  /** Ids currently waiting, so a redelivery is recognised without a scan. */
  const seen = new Set<string>();
  let dropped = 0;

  const changed = (): void => {
    try {
      onChange?.(items.length);
    } catch {
      // A host that cannot redraw is not a reason to lose the messages.
    }
  };

  const keyOf = (item: MirrorInboxItem): string => `${item.chatId}\u0000${item.id}`;

  return {
    collect(incoming, chatId = "") {
      let added = 0;
      for (const item of incoming) {
        const entry: MirrorInboxItem = {
          id: item.id,
          chatId,
          text: item.text,
          at: item.at,
        };
        // A message with no id cannot be recognised as a repeat, so it is kept:
        // losing text is worse than showing it twice.
        if (entry.id !== "" && seen.has(keyOf(entry))) continue;
        items.push(entry);
        if (entry.id !== "") seen.add(keyOf(entry));
        added += 1;
      }
      if (added === 0) return 0;
      if (items.length > maxItems) {
        // The oldest go first, and the count is kept: a host says "3 older
        // messages were dropped" instead of pretending nothing happened.
        const overflow = items.splice(0, items.length - maxItems);
        for (const gone of overflow) {
          if (gone.id !== "") seen.delete(keyOf(gone));
        }
        dropped += overflow.length;
        onProblem?.(`${overflow.length} message(s) from a viewer were dropped unread (inbox over ${maxItems})`);
      }
      changed();
      return added;
    },
    pending() {
      return items;
    },
    take(count = 1) {
      const taken = items.splice(0, Math.max(0, count));
      for (const gone of taken) {
        if (gone.id !== "") seen.delete(keyOf(gone));
      }
      if (taken.length > 0) changed();
      return taken;
    },
    clear() {
      const was = items.length;
      items.length = 0;
      seen.clear();
      if (was > 0) changed();
      return was;
    },
    get count() {
      return items.length;
    },
    get dropped() {
      return dropped;
    },
  };
}
