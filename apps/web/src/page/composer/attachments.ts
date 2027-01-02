/**
 * Attachments: images the model can see, and text documents every model can
 * read, from the picker, a paste or a drop.
 */
import { icon } from "@localharness/markdown";
import { attachmentsElement, dropHint } from "../core/dom.js";
import { ICON } from "../core/icons.js";
import { t } from "../core/preferences.js";
import { session } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";
import { refreshCapabilities, visionRefusal } from "../chrome/topbar.js";
import { refreshSend } from "./composer.js";
import { fitImage } from "./imageFit.js";
import { imageModeOn } from "./imageMode.js";

/**
 * An attachment is either pixels or text, and the difference is not cosmetic:
 * an image needs a model with a vision projector, a document does not. One list
 * keeps the order they were added; the kind on each entry is what lets the
 * composer go on accepting documents against a text-only model.
 */
export type Attachment =
  | { kind: "image"; src: string; name: string }
  | { kind: "document"; name: string; text: string };

const MAX_IMAGE_ATTACHMENTS = 4;
const MAX_DOCUMENT_ATTACHMENTS = 8;
const MAX_DOCUMENT_BYTES = 1024 * 1024;
/** Kept under the host's 4 MiB per image, which it enforces by dropping. */
const MAX_IMAGE_DATA_URL_CHARS = 3_600_000;

/** Types browsers report for text this page can decode on its own. */
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/x-yaml",
  "application/yaml",
  "application/javascript",
  "application/sql",
]);

/**
 * Extensions accepted when the browser reports no type, or the wrong one.
 *
 * PDF and the Office formats are deliberately absent: they are containers, not
 * text, and decoding one as UTF-8 would attach mojibake while looking like it
 * worked.
 */
const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".rst", ".log", ".csv", ".tsv", ".json", ".jsonl",
  ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env", ".xml", ".html",
  ".htm", ".css", ".scss", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py",
  ".rb", ".go", ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs", ".php",
  ".sh", ".bash", ".zsh", ".ps1", ".sql", ".r", ".swift", ".lua", ".pl",
]);

const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i;

let attachments: Attachment[] = [];
let fileDragDepth = 0;

export function attachmentCount(): number {
  return attachments.length;
}

/** Documents waiting in the composer: the image service has no use for them. */
export function attachedDocuments(): number {
  return countOf("document");
}

/** Hand the attachments to a message being sent, leaving the composer empty. */
export function takeAttachments(): Attachment[] {
  const taken = attachments;
  attachments = [];
  renderAttachments();
  return taken;
}

/** Put back what a refused message carried, as it was. */
export function restoreAttachments(list: Attachment[]): void {
  attachments = list;
  renderAttachments();
}

function renderAttachments(): void {
  attachmentsElement.replaceChildren();
  attachments.forEach((attachment, index) => {
    const wrapper = document.createElement("div");
    wrapper.className = "attachment";
    let body: HTMLElement;
    if (attachment.kind === "image") {
      const image = document.createElement("img");
      image.src = attachment.src;
      image.alt = attachment.name;
      image.title = attachment.name;
      body = image;
    } else {
      // A document has nothing to preview, so it shows what it is and what it
      // is called: the name is the only thing telling two of them apart.
      const chip = document.createElement("span");
      chip.className = "attachment-doc";
      chip.title = attachment.name;
      const kind = document.createElement("span");
      kind.className = "attachment-doc-icon";
      const dot = attachment.name.lastIndexOf(".");
      kind.textContent = dot > 0 ? attachment.name.slice(dot + 1, dot + 5).toUpperCase() : "TXT";
      const label = document.createElement("span");
      label.className = "attachment-doc-name";
      label.textContent = attachment.name;
      chip.append(kind, label);
      body = chip;
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.appendChild(icon(ICON.close));
    remove.setAttribute("aria-label", t("removeAttachment", { name: attachment.name }));
    remove.addEventListener("click", () => {
      attachments.splice(index, 1);
      renderAttachments();
      refreshSend();
    });
    wrapper.append(body, remove);
    attachmentsElement.appendChild(wrapper);
  });
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release(): void;
}

/**
 * Decode an image file without asking the page's CSP for anything unusual.
 *
 * The first attempt is `createImageBitmap`, which decodes the file directly and
 * is not an image load at all. The only path used to be an
 * `<img>` pointed at a `blob:` URL — which the CSP, allowing `img-src data:`
 * alone, refused: every photo failed with "EncodingError: Loading error" and no
 * image could ever be attached. The CSP now grants `blob:` for this fallback,
 * which browsers that reject `createImageBitmap`'s orientation option still use.
 */
async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // Unsupported option or format: the element path below decides.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/**
 * Decode, downscale and re-encode an image before it can be attached.
 *
 * Re-encoding through a canvas is the point: what leaves here is pixels the
 * browser decoded and this code drew, so metadata and any non-image payload
 * carried by the original file do not survive into the turn — and the format is
 * one every vision runtime reads (llama.cpp does not read WebP). The size is
 * capped by `fitImage` so a photo carries no resolution the model will not see,
 * and the result is shrunk further until it fits under the host's per-image
 * limit, which silently drops anything larger.
 */
async function imageData(file: File): Promise<string> {
  const decoded = await decodeImage(file);
  try {
    let shrink = 1;
    let quality = 0.86;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const size = fitImage(decoded.width, decoded.height, shrink);
      const canvas = document.createElement("canvas");
      canvas.width = size.width;
      canvas.height = size.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("This browser cannot prepare the image");
      // A PNG keeps its transparency on the first try; JPEG has none, so it is
      // drawn on white rather than on the black a transparent pixel becomes.
      const keepPng = file.type === "image/png" && attempt === 0;
      if (!keepPng) {
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      context.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL(keepPng ? "image/png" : "image/jpeg", quality);
      if (url.length <= MAX_IMAGE_DATA_URL_CHARS) return url;
      shrink *= 0.8;
      quality = Math.max(0.62, quality - 0.08);
    }
    throw new Error("image too large");
  } finally {
    decoded.release();
  }
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_EXTENSIONS.test(file.name);
}

/**
 * Attach the files a drop, paste or picker produced.
 *
 * Bounded, and refused while busy unless the host queues chat messages. In image mode a picture needs no
 * model that can see — it is going to the service that draws — and a document
 * is refused instead, because that service cannot read one. Otherwise an image
 * against a model that cannot see is refused out loud — but only after the host has looked at the
 * model again, because the model behind a local profile changes whenever
 * someone starts a different one on the workstation. A file that fails to
 * decode is reported and skipped rather than failing the batch: one unreadable
 * item should not lose the others.
 */
export async function addFiles(files: FileList | File[]): Promise<void> {
  if (!attachmentAllowed()) return;
  const list = Array.from(files);
  if (list.some(isImageFile) && !session.supportsImages && !imageModeOn()) {
    const checking = showToast(t("visionChecking"));
    await refreshCapabilities();
    checking.dismiss();
  }
  for (const file of list) {
    if (isImageFile(file)) {
      // An image on a text-only model is refused out loud. Skipping it in
      // silence would let someone watch it appear in the composer and believe
      // the model had looked at it.
      if (!session.supportsImages && !imageModeOn()) {
        showToast(visionRefusal(), "error");
        continue;
      }
      if (countOf("image") >= MAX_IMAGE_ATTACHMENTS) {
        showToast(t("imageLimit", { count: MAX_IMAGE_ATTACHMENTS }));
        continue;
      }
      try {
        const name = file.name || t("imageAttachmentName", { index: countOf("image") + 1 });
        attachments.push({ kind: "image", src: await imageData(file), name });
      } catch {
        showToast(t("imageUnreadable", { name: file.name || "image" }), "error");
      }
      continue;
    }
    if (imageModeOn()) {
      showToast(t("imageModePicturesOnly", { name: file.name }), "error");
      continue;
    }
    if (!isTextDocument(file)) {
      showToast(t("onlyImagesAndText", { name: file.name }), "error");
      continue;
    }
    if (file.size > MAX_DOCUMENT_BYTES) {
      showToast(t("tooLarge", { name: file.name }), "error");
      continue;
    }
    if (countOf("document") >= MAX_DOCUMENT_ATTACHMENTS) {
      showToast(t("documentLimit", { count: MAX_DOCUMENT_ATTACHMENTS }));
      continue;
    }
    try {
      const text = await file.text();
      if (text.trim() === "") {
        showToast(t("noReadableText", { name: file.name }));
        continue;
      }
      attachments.push({ kind: "document", name: file.name, text });
    } catch (error) {
      showToast(errorMessage(error), "error");
    }
  }
  renderAttachments();
  refreshSend();
}

/**
 * Attach a picture the image service made, to be edited again.
 *
 * It goes through `addFiles` like a file from the picker, on purpose: the same
 * bounds, the same re-encoding, the same limit of four. A picture that came
 * from this host is still a picture arriving in the composer.
 */
export async function attachPicture(picture: Blob, name: string): Promise<void> {
  await addFiles([new File([picture], name, { type: "image/png" })]);
}

function countOf(kind: Attachment["kind"]): number {
  return attachments.filter((attachment) => attachment.kind === kind).length;
}

/**
 * Whether a file is text this page can decode by itself.
 *
 * Browsers report an empty or wrong type for many files, so the extension is
 * consulted as well. Anything else is refused with its name, rather than
 * attached as bytes nobody can read.
 */
function isTextDocument(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  if (TEXT_MIME_TYPES.has(file.type)) return true;
  const dot = file.name.lastIndexOf(".");
  if (dot < 0) return false;
  return TEXT_EXTENSIONS.has(file.name.slice(dot).toLowerCase());
}

/**
 * One readiness rule shared by picker, paste and drag-and-drop.
 *
 * Vision is not part of it: a document is readable by every model, so the gate
 * is only about whether this session can take a message at all.
 */
export function attachmentAllowed(): boolean {
  // Chat documents and images can wait in the host queue. The image service
  // cannot: it keeps the old busy refusal even on a queueing host.
  return !session.busy || (session.queuesMessages && !imageModeOn());
}

/** Browsers and webviews expose external file drags through either collection. */
function hasDraggedFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false;
  return Array.from(transfer.types).includes("Files") ||
    Array.from(transfer.items).some((item) => item.kind === "file");
}

export function resetFileDrop(): void {
  fileDragDepth = 0;
  dropHint.hidden = true;
}

/**
 * The browser UI and webview run this same client. Listening on
 * the window makes the full chat a target on both surfaces, while cancelling
 * every file drop prevents the browser from navigating away to a local file.
 */
export function wireFileDrop(): void {
  window.addEventListener("dragenter", (event) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (!attachmentAllowed()) return;
    fileDragDepth += 1;
    dropHint.hidden = false;
  });
  window.addEventListener("dragover", (event) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = attachmentAllowed() ? "copy" : "none";
    }
  });
  window.addEventListener("dragleave", () => {
    if (fileDragDepth === 0) return;
    fileDragDepth -= 1;
    if (fileDragDepth === 0) dropHint.hidden = true;
  });
  window.addEventListener("dragend", resetFileDrop);
  window.addEventListener("drop", (event) => {
    const transfer = event.dataTransfer;
    if (!hasDraggedFiles(transfer)) return;
    event.preventDefault();
    const accept = attachmentAllowed();
    resetFileDrop();
    if (accept && transfer) void addFiles(transfer.files);
  });
}
