/**
 * What the browser is shown before it is asked to approve something.
 *
 * An approval card is only as good as what it displays: a user who approves
 * a write without seeing which file it touches has consented to nothing
 * in particular. These helpers turn a tool request into a bounded, readable
 * detail, and bound the images that may travel the other way.
 */
import {
  MAX_UPLOAD_TEXT_CHARS,
  MAX_UPLOADS,
  type UploadedDocument,
} from "@localharness/host";
import type { ToolCallRequest } from "@localharness/protocol";

const MAX_DETAIL_CHARS = 700;
const MAX_IMAGES = 16;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/**
 * A short, human-readable description of what a tool call would do.
 *
 * Ordered by how much a reader needs: for a command, the command and its
 * working directory. Otherwise the path, or the arguments as a last resort. Every
 * branch is truncated, so an argument crafted to be enormous cannot push the
 * rest of the card off the screen.
 */
export function confirmationDetail(request: ToolCallRequest): string {
  const command = request.arguments.command;
  if (typeof command === "string") {
    const compact = command.length > MAX_DETAIL_CHARS
      ? `${command.slice(0, MAX_DETAIL_CHARS)}…`
      : command;
    const cwd = typeof request.arguments.cwd === "string" ? request.arguments.cwd : ".";
    return `Command:\n${compact}\nWorking directory: ${cwd}`;
  }
  const path = request.arguments.path;
  if (typeof path === "string") {
    const content = request.arguments.content;
    return typeof content === "string"
      ? `Path: ${path}
Content: ${Buffer.byteLength(content, "utf8")} bytes`
      : `Path: ${path}`;
  }
  const json = JSON.stringify(request.arguments, null, 2);
  return json.length > MAX_DETAIL_CHARS ? `${json.slice(0, MAX_DETAIL_CHARS)}…` : json;
}

/**
 * Accept only bounded raster data URLs; remote URLs and SVG never enter a turn.
 *
 * An allow-list, not a deny-list: only the four raster types are admitted, each
 * within a byte budget and up to a fixed count. SVG is excluded because it is a
 * document that can carry script, and a remote URL is excluded because fetching
 * it would turn pasting an image into a network request the user did not make.
 * Anything unrecognised is skipped rather than rejecting the whole batch, so one
 * bad entry does not lose the images the user meant to send.
 */
export function sanitizeImages(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const images: string[] = [];
  for (const candidate of value) {
    if (typeof candidate !== "string") continue;
    if (!/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(candidate)) continue;
    if (Buffer.byteLength(candidate, "utf8") > MAX_IMAGE_BYTES) continue;
    images.push(candidate);
    if (images.length === MAX_IMAGES) break;
  }
  return images.length > 0 ? images : undefined;
}

/**
 * Accept only bounded text documents from an upload.
 *
 * Same shape of rule as the images above, for the same reason: what arrives on
 * this endpoint is whatever the browser chose to post, so the server decides
 * what a document may be rather than trusting the page. A document is plain
 * text by the time it gets here — the browser decodes the file — so the check
 * is about size and shape, not format.
 *
 * NUL bytes are dropped because a binary file picked by mistake would otherwise
 * arrive as text full of them and spend the model's context on nothing.
 */
export function sanitizeDocuments(value: unknown): UploadedDocument[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const documents: UploadedDocument[] = [];
  for (const candidate of value) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const { name, text } = candidate as { name?: unknown; text?: unknown };
    if (typeof name !== "string" || typeof text !== "string") continue;
    const cleaned = text.split("\u0000").join("").slice(0, MAX_UPLOAD_TEXT_CHARS);
    if (cleaned.trim() === "") continue;
    documents.push({ name: name.slice(0, 200), text: cleaned });
    if (documents.length === MAX_UPLOADS) break;
  }
  return documents.length > 0 ? documents : undefined;
}
