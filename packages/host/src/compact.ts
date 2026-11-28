/**
 * `/compact [focus]` typed into a chat box. The CLI parses its own commands;
 * the web page and the editor send free text, and this is the one line both
 * read the same way: only a message that starts with the command is one.
 */

const COMPACT = /^\/compact(?:\s+([\s\S]*))?$/iu;

/** The request, with its focus if any; undefined for every other message. */
export function parseCompactCommand(text: string): { focus?: string } | undefined {
  const match = COMPACT.exec(text.trim());
  if (!match) return undefined;
  const focus = match[1]?.trim();
  return focus ? { focus } : {};
}
