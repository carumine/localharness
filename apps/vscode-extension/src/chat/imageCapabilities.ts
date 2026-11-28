import type { ChatMessage } from "@localharness/protocol";

const OMITTED_IMAGE_MARKER =
  "[Attached image omitted: the current server is text-only.]";

/**
 * Keep resumed chats usable after switching from vision64k to text-only 64k.
 * The transcript still retains and redraws the original image; only the
 * provider payload replaces it with an explicit marker instead of triggering
 * llama-server's `image input is not supported` HTTP 500 on every later turn.
 */
export function withoutImageInputs(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    return {
      ...message,
      content: text ? `${text}\n\n${OMITTED_IMAGE_MARKER}` : OMITTED_IMAGE_MARKER,
    };
  });
}
