/**
 * view_image — readonly workspace image viewer.
 *
 * The decoded bytes travel only in RawExecution.images. The orchestrator adds
 * them to the next provider request as image_url content parts, while the
 * ToolOutcome and transcript retain the small textual observation below.
 */

import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { RawExecution, ToolAdapter, ToolImage, Verification } from "@localharness/protocol";
import {
  guardedExecute,
  observe,
  requireString,
  resolveRealWithinWorkspace,
  sha256,
  statKind,
} from "../common.js";
import {
  IMAGE_MIME_BY_EXTENSION,
  MAX_IMAGE_MENTION_BYTES,
} from "../chat/mentions.js";

export interface ViewImageOptions {
  /** The host's current probe/profile capability, when it can change. */
  isAvailable?: () => boolean;
}

interface ImageMetadata {
  mimeType: string;
  width?: number;
  height?: number;
}

function pngMetadata(bytes: Buffer): ImageMetadata | undefined {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) return undefined;
  if (bytes.toString("ascii", 12, 16) !== "IHDR") return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0
    ? { mimeType: "image/png", width, height }
    : undefined;
}

function gifMetadata(bytes: Buffer): ImageMetadata | undefined {
  const header = bytes.toString("ascii", 0, 6);
  if (bytes.length < 10 || (header !== "GIF87a" && header !== "GIF89a")) return undefined;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  return width > 0 && height > 0
    ? { mimeType: "image/gif", width, height }
    : undefined;
}

function bmpMetadata(bytes: Buffer): ImageMetadata | undefined {
  if (bytes.length < 26 || bytes.toString("ascii", 0, 2) !== "BM") return undefined;
  const dibSize = bytes.readUInt32LE(14);
  if (dibSize === 12 && bytes.length >= 22) {
    const width = bytes.readUInt16LE(18);
    const height = bytes.readUInt16LE(20);
    return width > 0 && height > 0
      ? { mimeType: "image/bmp", width, height }
      : undefined;
  }
  if (dibSize < 40) return undefined;
  const width = bytes.readInt32LE(18);
  const height = bytes.readInt32LE(22);
  return width > 0 && height !== 0
    ? { mimeType: "image/bmp", width, height: Math.abs(height) }
    : undefined;
}

function jpegMetadata(bytes: Buffer): ImageMetadata | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return undefined;
  }
  // Start Of Frame markers that carry dimensions. Other markers are skipped
  // by their declared length; this is enough for headers, not a full decoder.
  const sofMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
    0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (sofMarkers.has(marker) && length >= 7) {
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      return width > 0 && height > 0
        ? { mimeType: "image/jpeg", width, height }
        : undefined;
    }
    offset += length;
  }
  // A JPEG without a readable SOF is still a JPEG, but its dimensions are
  // optional in the textual observation.
  return { mimeType: "image/jpeg" };
}

/** Detect the actual bytes rather than trusting a model-supplied extension. */
function detectImage(bytes: Buffer): ImageMetadata | undefined {
  return (
    pngMetadata(bytes) ??
    gifMetadata(bytes) ??
    bmpMetadata(bytes) ??
    jpegMetadata(bytes)
  );
}

function failure(code: string, message: string, details?: Record<string, unknown>): RawExecution {
  return {
    observations: [observe("system", message)],
    changedPaths: [],
    error: { code, message, ...(details ? { details } : {}) },
  };
}

/**
 * Build the read-only image adapter. Availability is dynamic so a probe that
 * starts or stops vision does not require rebuilding the whole orchestrator.
 */
export function viewImageTool(
  workspaceRoot: string,
  options: ViewImageOptions = {},
): ToolAdapter {
  return {
    spec: {
      name: "view_image",
      description:
        "View a workspace drawing, screenshot or chart. After changing a page, " +
        "take a screenshot and view it before saying the work is done. " +
        "The path is workspace-relative; PNG, JPG/JPEG, GIF and BMP up to 4 MiB are supported.",
      parameters: {
        type: "object",
        required: ["path"],
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Workspace-relative image path" },
        },
      },
      readonly: true,
    },
    isAvailable: () => {
      try {
        return options.isAvailable?.() ?? true;
      } catch {
        return false;
      }
    },
    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const path = requireString(args, "path");
      const absolute = await resolveRealWithinWorkspace(workspaceRoot, path);
      if ((await statKind(absolute)) !== "file") {
        return failure("NOT_AN_IMAGE", `not a readable image file: ${path}`);
      }
      const info = await stat(absolute);
      if (info.size > MAX_IMAGE_MENTION_BYTES) {
        const message = `image is ${info.size} bytes (max ${MAX_IMAGE_MENTION_BYTES})`;
        return failure("IMAGE_TOO_LARGE", message, {
          sizeBytes: info.size,
          maxBytes: MAX_IMAGE_MENTION_BYTES,
        });
      }
      const bytes = await readFile(absolute);
      if (bytes.byteLength > MAX_IMAGE_MENTION_BYTES) {
        return failure("IMAGE_TOO_LARGE", `image exceeds ${MAX_IMAGE_MENTION_BYTES} bytes`);
      }
      const expectedMime = IMAGE_MIME_BY_EXTENSION[extname(path).toLowerCase()];
      const metadata = detectImage(bytes);
      if (!expectedMime || !metadata || metadata.mimeType !== expectedMime) {
        return failure(
          "NOT_AN_IMAGE",
          `file is not a supported PNG, JPG/JPEG, GIF or BMP image: ${path}`,
        );
      }
      const digest = sha256(bytes);
      const image: ToolImage = {
        path,
        dataUrl: `data:${metadata.mimeType};base64,${bytes.toString("base64")}`,
        sizeBytes: bytes.byteLength,
        sha256: digest,
        mimeType: metadata.mimeType,
        ...(metadata.width === undefined ? {} : { width: metadata.width }),
        ...(metadata.height === undefined ? {} : { height: metadata.height }),
      };
      const dimensions = metadata.width !== undefined && metadata.height !== undefined
        ? `, ${metadata.width}x${metadata.height}`
        : "";
      const label = path.replace(/[\r\n]/g, " ");
      return {
        observations: [
          observe(
            "system",
            `image ${label}${dimensions}; ${bytes.byteLength} bytes; sha256=${digest}`,
          ),
        ],
        changedPaths: [],
        images: [image],
        verificationHint: { observedSha256: digest },
      };
    }),
    /** Confirm that the exact bytes observed are still current. */
    async verify(args, raw): Promise<Verification> {
      const absolute = await resolveRealWithinWorkspace(
        workspaceRoot,
        requireString(args, "path"),
      );
      if ((await statKind(absolute)) !== "file") {
        return { status: "failure", details: `expected an image file at ${args.path}` };
      }
      const actualSha256 = sha256(await readFile(absolute));
      const observedSha256 = raw.verificationHint?.observedSha256;
      return actualSha256 === observedSha256
        ? {
            status: "success",
            details: `image still matches the observed read hash (sha256=${actualSha256})`,
            evidence: `sha256=${actualSha256}`,
          }
        : {
            status: "failure",
            details: `image changed while view_image was being verified: ${args.path}`,
            evidence: `observed=${observedSha256} actual=${actualSha256}`,
          };
    },
  };
}
