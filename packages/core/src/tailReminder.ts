import type { ChatMessage } from "@localharness/protocol";

/** How many generations a reminder stands before it is issued again at the tail. */
export const REMINDER_REFRESH_GENERATIONS = 16;

/** One reminder and the provider-history position it was first sent at. */
export interface PlacedReminder {
  index: number;
  text: string;
  generation: number;
}

/**
 * A user-role envelope, because llama.cpp chat templates reliably preserve
 * late user turns while mid-conversation system-role behavior varies between
 * model templates. It lives only in the provider-bound copy: canonical
 * history is never mutated.
 */
function reminderEnvelope(text: string): ChatMessage {
  return {
    role: "user",
    content: `<host-policy-reminder>\n${text}\n</host-policy-reminder>`,
  };
}

/**
 * Decide whether this generation issues a reminder at the tail. An envelope
 * that moved between requests would invalidate the provider's cached prefix
 * from that point on, so a sent reminder keeps its place: a new one is issued
 * only when the text changes or the last one is getting old.
 */
export function placeReminder(
  placed: PlacedReminder[],
  reminder: string | undefined,
  index: number,
  generation: number,
): void {
  const text = reminder?.trim();
  if (!text) return;
  const last = placed[placed.length - 1];
  if (
    last &&
    last.text === text &&
    generation - last.generation < REMINDER_REFRESH_GENERATIONS
  ) {
    return;
  }
  placed.push({ index, text, generation });
}

/** Rebuild the provider-bound copy with every reminder at its own position. */
export function withPlacedReminders(
  messages: readonly ChatMessage[],
  placed: readonly PlacedReminder[],
): { messages: ChatMessage[]; reminders: ChatMessage[] } {
  const out: ChatMessage[] = [];
  const reminders: ChatMessage[] = [];
  let next = 0;
  const visible = placed.filter((entry) => entry.index <= messages.length);
  for (let i = 0; i <= messages.length; i += 1) {
    while (next < visible.length && visible[next]!.index === i) {
      const envelope = reminderEnvelope(visible[next]!.text);
      out.push(envelope);
      reminders.push(envelope);
      next += 1;
    }
    if (i < messages.length) out.push(messages[i]!);
  }
  return { messages: out, reminders };
}
