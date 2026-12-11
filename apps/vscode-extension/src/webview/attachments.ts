/**
 * Image attachments (pasted or picked screenshots). This module owns the
 * pending list, so the composer only asks to add, take or clear it.
 *
 * Attachments are downscaled here and carried to the host as self-contained
 * data URLs; the host re-validates every one of them before it can reach the
 * model or the append-only transcript.
 */

import { thumbs } from "./dom.js";

/** Most images one user turn may carry; the host enforces the same cap. */
export const MAX_IMAGES = 16;

const attachments: string[] = [];

export function attachmentCount(): number {
  return attachments.length;
}

/** Hand the pending images to the composer and clear the tray. */
export function takeAttachments(): string[] {
  const taken = attachments.splice(0, attachments.length);
  renderAttachments();
  return taken;
}

/** Restore a rejected draft's images (the host kept them for the user). */
export function replaceAttachments(images: unknown): void {
  attachments.length = 0;
  if (Array.isArray(images)) attachments.push(...images);
  renderAttachments();
}

export function clearAttachments(): void {
  attachments.length = 0;
  renderAttachments();
}

/**
 * Decode, downscale and attach one picked or pasted file. A file that is not an
 * image, or that cannot be decoded, is simply not attached.
 */
export async function attachImage(file: File | null): Promise<void> {
  if (file?.type.indexOf("image/") !== 0) return;
  if (attachments.length >= MAX_IMAGES) return;
  try {
    const encoded = await encodeForUpload(await fileToDataUrl(file));
    if (attachments.length < MAX_IMAGES) {
      attachments.push(encoded);
      renderAttachments();
    }
  } catch {
    // An unreadable or undecodable image is simply not attached.
  }
}

export function renderAttachments(): void {
  thumbs.replaceChildren();
  thumbs.hidden = attachments.length === 0;
  attachments.forEach((url, index) => {
    const wrap = document.createElement("div");
    wrap.className = "thumb";
    const img = document.createElement("img");
    img.src = url;
    const remove = document.createElement("button");
    remove.className = "thumb-rm";
    remove.title = "Remove image";
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      attachments.splice(index, 1);
      renderAttachments();
    });
    wrap.append(img, remove);
    thumbs.appendChild(wrap);
  });
}

/**
 * Decode a data URL, cap its longest edge and re-encode. PNG keeps screenshot
 * text crisp; oversized results fall back to JPEG to bound the payload.
 */
function encodeForUpload(dataUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1568;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const width = Math.max(1, Math.round(img.width * scale));
      const height = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("no 2d context"));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      let out = canvas.toDataURL("image/png");
      if (out.length > 700 * 1024) out = canvas.toDataURL("image/jpeg", 0.85);
      resolve(out);
    };
    img.onerror = () => reject(new Error("image decode failed"));
    img.src = dataUrl;
  });
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(file);
  });
}
