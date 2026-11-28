/**
 * Turn composition: what the user typed becomes what the model receives.
 *
 * Mention expansion carries a security rule that must not be re-derived per
 * host — MCP mentions are read from the ORIGINAL prose only — plus a
 * capability rule: image mentions may become multimodal parts only on a server
 * with a vision projector. Both live here; hosts keep their own wording for the
 * resulting notes.
 */

import {
  expandFileMentions,
  expandMcpMentions,
  fencedBlock,
} from "@localharness/tools-node";

export type MentionKind = "file" | "image" | "mcp" | "upload";

/**
 * Bounds for documents uploaded with a message, mirroring the mention limits.
 * A document costs context like any other attachment, so it is capped the same
 * way rather than trusted because a person chose it by hand.
 */
export const MAX_UPLOADS = 8;
export const MAX_UPLOAD_TEXT_CHARS = 128 * 1024;

/** A document attached from the user's device, already decoded to text. */
export interface UploadedDocument {
  /** File name as shown to the user; becomes the block label. */
  name: string;
  /** Decoded contents. Untrusted: it is fenced, never interpreted. */
  text: string;
}

/** One mention the host should report as attached or skipped. */
export interface MentionNote {
  kind: MentionKind;
  /**
   * Workspace-relative path, or `server:uri` for an MCP resource. A skipped
   * MCP label already carries the server-reported reason appended by the
   * expander, so `reason` stays undefined for those.
   */
  label: string;
  /** Why it was skipped; absent on attachments. */
  reason?: string;
}

export interface ComposedTurn {
  /** Message text the model actually receives, attachments included. */
  text: string;
  /** Image data URLs from mentions; empty when the server is text-only. */
  images: string[];
  attached: MentionNote[];
  skipped: MentionNote[];
}

export interface ComposeTurnOptions {
  /** Probed vision support; false skips image mentions VISIBLY. */
  supportsImages: boolean;
  /**
   * Documents uploaded with this message. They become fenced blocks after the
   * prose, exactly like a mentioned file — which is why they work on a
   * text-only server too: a document is readable by every model, an image
   * only by one with a vision projector.
   */
  documents?: UploadedDocument[];
  /** MCP resource reader; absent when no MCP servers are configured. */
  readMcpResource?: (
    server: string,
    uri: string,
  ) => Promise<{ text: string; truncated: boolean }>;
}

/**
 * A file name is shown to the user AND used as a block label, so it must not
 * be able to forge structure: a newline or a bracket in a crafted name would
 * close the label and let the rest pose as prose around the fence.
 */
function documentLabel(name: string): string {
  const flat = String(name ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[[\]]/g, "_")
    .trim();
  return flat === "" ? "untitled" : flat.slice(0, 120);
}

/**
 * Expand `@path` and `@mcp:server:uri` mentions into the outgoing message.
 * Failures never abort the turn: an unreadable mention is reported, so the
 * user can see the missing context instead of the host silently rewriting
 * their request.
 */
export async function composeUserTurn(
  text: string,
  workspaceRoot: string,
  options: ComposeTurnOptions,
): Promise<ComposedTurn> {
  const expansion = await expandFileMentions(text, workspaceRoot);
  // MCP mentions scan the ORIGINAL prose, never the file-expanded text: a
  // mention smuggled inside attached file content must not trigger an external
  // read the user did not type.
  const mcp = options.readMcpResource
    ? await expandMcpMentions(text, { readResource: options.readMcpResource })
    : { blocks: [], attached: [], skipped: [] };

  const imagePaths = new Set(expansion.images.map((image) => image.path));
  const attached: MentionNote[] = [];
  const skipped: MentionNote[] = [];
  for (const label of expansion.attached) {
    if (!imagePaths.has(label)) {
      attached.push({ kind: "file", label });
    } else if (options.supportsImages) {
      attached.push({ kind: "image", label });
    } else {
      // Sending it anyway would fail the whole turn server-side, so a
      // text-only server turns an attached image into a visible skip.
      skipped.push({ kind: "image", label, reason: "server is text-only" });
    }
  }
  for (const label of expansion.skipped) {
    skipped.push({
      kind: "file",
      label,
      reason: "not a readable file in the workspace",
    });
  }
  for (const label of mcp.attached) attached.push({ kind: "mcp", label });
  for (const label of mcp.skipped) skipped.push({ kind: "mcp", label });

  // Uploads are appended AFTER expansion, and the MCP scan above ran on the
  // original prose: a document cannot smuggle a mention that triggers a read
  // the user never typed. The same guarantee already held for file content.
  const uploadBlocks: string[] = [];
  for (const document of options.documents ?? []) {
    const label = documentLabel(document.name);
    if (uploadBlocks.length >= MAX_UPLOADS) {
      skipped.push({ kind: "upload", label, reason: "too many documents" });
      continue;
    }
    const body = typeof document.text === "string" ? document.text : "";
    if (body.trim() === "") {
      skipped.push({ kind: "upload", label, reason: "no readable text" });
      continue;
    }
    // Truncation is announced inside the block: a model that reads half a
    // document must be able to tell, or it will answer about the missing half
    // with the same confidence as about the half it saw.
    const bounded = body.length > MAX_UPLOAD_TEXT_CHARS
      ? `${body.slice(0, MAX_UPLOAD_TEXT_CHARS)}\n[truncated: document longer than ${MAX_UPLOAD_TEXT_CHARS} characters]`
      : body;
    uploadBlocks.push(fencedBlock(`document: ${label}`, bounded));
    attached.push({ kind: "upload", label });
  }

  const blocks = [...mcp.blocks, ...uploadBlocks];

  return {
    text: blocks.length > 0
      ? `${expansion.text}\n\n${blocks.join("\n\n")}`
      : expansion.text,
    images: options.supportsImages
      ? expansion.images.map((image) => image.dataUrl)
      : [],
    attached,
    skipped,
  };
}
