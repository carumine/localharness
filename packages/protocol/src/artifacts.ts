/**
 * Published artifacts, as every surface reads them out of the transcript.
 *
 * `artifact_publish` copies a page, a document or a diagram into the host's
 * artifacts folder. The surfaces — the CLI, the VS Code chat (local and
 * remote), the web page — need the same few facts about each publish: what it
 * is, which version, when, and where to open it. They all receive the
 * transcript already, so the tool states those facts once, as one `system`
 * observation of its successful outcome, and each surface collects them from
 * the events it is given:
 * - nothing new to route: a resumed chat, a reconnect and a remote client
 *   rebuild the list from the events they replay;
 * - nothing host-specific: this module has no Node, VS Code or DOM types, so
 *   the browser bundles import it directly (`@localharness/protocol/artifacts`).
 *
 * The parser is strict on purpose. A surface joins `file` to its own
 * artifacts folder to read the copy, and opens `url` in a browser: a value
 * that does not have exactly the shape the tool writes is dropped, never
 * repaired.
 */

import type { TranscriptEvent } from "./events.js";

/** What an artifact is, which decides how a surface may show it. */
export type ArtifactKind = "html" | "markdown" | "svg";

/** The tool that publishes; only its outcomes are read. */
export const ARTIFACT_TOOL_NAME = "artifact_publish";

/** Prefix of the machine-readable observation; the rest of the line is JSON. */
export const ARTIFACT_OBSERVATION_PREFIX = "artifact_published ";

/** One publish, as the tool reports it and the surfaces list it. */
export interface PublishedArtifact {
  /** Stable short id of this version (12 hex chars). */
  id: string;
  /**
   * Identity across versions: a slug of the workspace file it was published
   * from. Publishing the same file again is the next version of this name.
   */
  name: string;
  title: string;
  kind: ArtifactKind;
  /** 1 for the first publish of a name, then +1 per publish. */
  version: number;
  /** Path of the copy relative to the artifacts folder, forward slashes. */
  file: string;
  /** ISO-8601 time of the publish. */
  publishedAt: string;
  sizeBytes: number;
  /** Address on the artifacts server, when one was reachable. */
  url?: string;
  description?: string;
}

const KINDS: ReadonlySet<string> = new Set<ArtifactKind>(["html", "markdown", "svg"]);

/** File extension of each kind in the store. */
export const ARTIFACT_EXTENSIONS: Readonly<Record<ArtifactKind, string>> = {
  html: ".html",
  markdown: ".md",
  svg: ".svg",
};

/**
 * Exactly the relative paths the tool writes: `<YYYY-MM-DD>/<slug>-<id12>.<ext>`.
 * No dot segments, no separators beyond the one after the date.
 */
const FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\/[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{12}\.(?:html|md|svg)$/;
const ID_PATTERN = /^[0-9a-f]{12}$/;
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether a relative path has the one shape the store uses. */
export function isArtifactFile(file: string): boolean {
  return FILE_PATTERN.test(file);
}

/** The line the tool emits for one publish. */
export function artifactObservationMessage(artifact: PublishedArtifact): string {
  return `${ARTIFACT_OBSERVATION_PREFIX}${JSON.stringify(artifact)}`;
}

/**
 * The address of one artifact under a base — a local server
 * (`http://192.0.2.10:8087`) or a hub (`https://chat.example.org/a`).
 *
 * One helper for both, because the rule is the same in each place: no trailing
 * slash on the base, and every path segment escaped, so a title that made it
 * into a slug can never add a segment or break out of the base.
 */
export function artifactUrlUnder(base: string, file: string): string {
  return `${base.replace(/\/+$/u, "")}/${file.split("/").map(encodeURIComponent).join("/")}`;
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

/**
 * Read one observation line back; undefined unless it is an artifact line
 * with every field in the shape the tool writes.
 */
export function parseArtifactObservation(message: string): PublishedArtifact | undefined {
  if (!message.startsWith(ARTIFACT_OBSERVATION_PREFIX)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(message.slice(ARTIFACT_OBSERVATION_PREFIX.length));
  } catch {
    return undefined;
  }
  return parsePublishedArtifactRecord(raw);
}

/**
 * One published artifact out of a JSON record, every field in the shape the
 * tool writes.
 *
 * The hub parses the same object inside a push envelope, so the two readers
 * share one rule: what the surfaces will not accept from their own transcript,
 * the hub will not accept from another machine either.
 */
export function parsePublishedArtifactRecord(raw: unknown): PublishedArtifact | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const id = boundedString(record.id, 12);
  const name = boundedString(record.name, 120);
  const title = boundedString(record.title, 200);
  const file = boundedString(record.file, 200);
  const publishedAt = boundedString(record.publishedAt, 40);
  const kind = record.kind;
  const version = record.version;
  const sizeBytes = record.sizeBytes;
  if (
    id === undefined ||
    !ID_PATTERN.test(id) ||
    name === undefined ||
    !NAME_PATTERN.test(name) ||
    title === undefined ||
    file === undefined ||
    !isArtifactFile(file) ||
    publishedAt === undefined ||
    Number.isNaN(Date.parse(publishedAt)) ||
    typeof kind !== "string" ||
    !KINDS.has(kind) ||
    !file.endsWith(ARTIFACT_EXTENSIONS[kind as ArtifactKind]) ||
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1 ||
    typeof sizeBytes !== "number" ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes < 0
  ) {
    return undefined;
  }
  const url = boundedString(record.url, 2_048);
  const description = boundedString(record.description, 500);
  return {
    id,
    name,
    title,
    kind: kind as ArtifactKind,
    version,
    file,
    publishedAt,
    sizeBytes,
    ...(url !== undefined && /^https?:\/\/[^\s]+$/.test(url) ? { url } : {}),
    ...(description === undefined ? {} : { description }),
  };
}

/**
 * The artifacts of one chat, fed with its events in order.
 *
 * Only a `succeeded` outcome of `artifact_publish` counts: the tool name comes
 * from the call's `tool_call_proposed`, so another tool printing the same
 * line publishes nothing.
 */
export class ArtifactCollector {
  private readonly toolByCall = new Map<string, string>();
  private readonly byName = new Map<string, PublishedArtifact[]>();

  /** Feed one event; returns the artifact it published, if any. */
  observe(event: TranscriptEvent): PublishedArtifact | undefined {
    if (event.type === "tool_call_proposed") {
      this.toolByCall.set(event.request.callId, event.request.name);
      return undefined;
    }
    if (event.type !== "tool_call_finished") return undefined;
    const tool = this.toolByCall.get(event.callId);
    this.toolByCall.delete(event.callId);
    if (tool !== ARTIFACT_TOOL_NAME || event.outcome.status !== "succeeded") return undefined;
    for (const observation of event.outcome.observations) {
      if (observation.source !== "system") continue;
      const artifact = parseArtifactObservation(observation.message);
      if (artifact === undefined) continue;
      const versions = this.byName.get(artifact.name) ?? [];
      if (versions.some((known) => known.id === artifact.id)) return undefined;
      versions.push(artifact);
      versions.sort((a, b) => a.version - b.version || a.publishedAt.localeCompare(b.publishedAt));
      this.byName.set(artifact.name, versions);
      return artifact;
    }
    return undefined;
  }

  /** The latest version of each artifact, most recent first. */
  latest(): PublishedArtifact[] {
    return [...this.byName.values()]
      .map((versions) => versions[versions.length - 1]!)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  }

  /** Every version of one artifact, oldest first. */
  versions(name: string): PublishedArtifact[] {
    return [...(this.byName.get(name) ?? [])];
  }

  /** Find one version by id. */
  find(id: string): PublishedArtifact | undefined {
    for (const versions of this.byName.values()) {
      const match = versions.find((artifact) => artifact.id === id);
      if (match) return match;
    }
    return undefined;
  }

  get size(): number {
    return this.byName.size;
  }

  clear(): void {
    this.toolByCall.clear();
    this.byName.clear();
  }
}

/** The latest version of each artifact a list of events published. */
export function artifactsFromEvents(events: readonly TranscriptEvent[]): PublishedArtifact[] {
  const collector = new ArtifactCollector();
  for (const event of events) collector.observe(event);
  return collector.latest();
}

/** `vN · html · 14:05`, the one-line label every list uses. */
export function artifactLabel(artifact: PublishedArtifact, locale?: string): string {
  const at = new Date(artifact.publishedAt);
  const time = Number.isNaN(at.getTime())
    ? ""
    : at.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return [`v${artifact.version}`, artifact.kind, time].filter((part) => part !== "").join(" · ");
}

/* ───────────── Pushing a publish to another machine (an artifact hub) ───────────── */

/** Wire version of a push. A hub refuses any other, and says so. */
export const ARTIFACT_PUSH_SCHEMA_VERSION = 1;

/**
 * Ceiling on the bytes of one artifact, wherever it travels: the same page,
 * the same cap, whether it is copied to disk next door or posted across the
 * house. The store and the hub both read this one number.
 */
export const ARTIFACT_MAX_CONTENT_BYTES = 20 * 1024 * 1024;

/**
 * Base64 ceiling for that content, padding included. Checked on the string,
 * before anything decodes: a client that sends 400 MB should be refused
 * without the hub ever holding 400 MB.
 */
export const ARTIFACT_PUSH_MAX_BASE64_CHARS = Math.ceil(ARTIFACT_MAX_CONTENT_BYTES / 3) * 4;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** A machine's label for the hub's listing: a name, never a path or a URL. */
const ORIGIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64's alphabet as a table, so the scan below is one pass with no regex. */
const BASE64_CODE = (() => {
  const table = new Uint8Array(128);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = 1;
  }
  return table;
})();

/**
 * Standard base64, checked by scanning.
 *
 * A repeating regex (`(?:[A-Za-z0-9+/]{4})*`) is the obvious way to write this
 * and it is wrong here: on a page at the 20 MiB ceiling the repetition recurses
 * per group and throws `RangeError: Maximum call stack size exceeded` — the
 * largest legal artifact would crash the reader that is supposed to accept it.
 * A loop has no such cliff, and the ceiling is checked before the scan.
 */
function isStandardBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const body = value.length - padding;
  for (let index = 0; index < body; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 128 || BASE64_CODE[code] === 0) return false;
  }
  return true;
}

/** Bytes a base64 string of this shape decodes to; only for valid input. */
function base64DecodedBytes(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/**
 * One publish as it crosses the network: the artifact's facts, the bytes, and
 * the hash that ties them together.
 *
 * `artifact.url` is the publishing machine's own address and the hub ignores
 * it: the address a page is opened at belongs to the hub, not to whoever sent
 * the bytes. `sha256` is what the receiver checks against the decoded content
 * — the writer's claim is never taken as the file's identity.
 */
export interface ArtifactPush {
  schemaVersion: 1;
  /** Label of the machine that published (e.g. `workstation`), for the hub's listing. */
  origin?: string;
  artifact: PublishedArtifact;
  /** Lowercase hex sha256 of the bytes `contentBase64` decodes to. */
  sha256: string;
  contentBase64: string;
}

/** Why a push is refused, in the words the hub answers with. */
export type ArtifactPushRejectionCode =
  | "PUSH_SCHEMA"
  | "PUSH_ARTIFACT"
  | "PUSH_ORIGIN"
  | "PUSH_HASH"
  | "PUSH_CONTENT"
  | "PUSH_TOO_LARGE";

export interface ArtifactPushRejection {
  code: ArtifactPushRejectionCode;
  message: string;
}

export type ArtifactPushParsing =
  | { ok: true; push: ArtifactPush }
  | { ok: false; code: ArtifactPushRejectionCode; message: string };

/**
 * Read one push body back, strictly.
 *
 * The hub writes what this accepts and nothing else, and it never derives a
 * path from the sender beyond the `file` pattern the store itself writes: a
 * client names WHICH version it is, never where on this machine it lands.
 */
export function parseArtifactPush(raw: unknown): ArtifactPushParsing {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "PUSH_SCHEMA", message: "the body must be one JSON object" };
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== ARTIFACT_PUSH_SCHEMA_VERSION) {
    return {
      ok: false,
      code: "PUSH_SCHEMA",
      message: `schemaVersion must be ${ARTIFACT_PUSH_SCHEMA_VERSION}`,
    };
  }

  const artifact = parsePublishedArtifactRecord(record.artifact);
  if (artifact === undefined) {
    return {
      ok: false,
      code: "PUSH_ARTIFACT",
      message: "artifact must hold one publish in the shape artifact_publish writes",
    };
  }

  const origin = record.origin;
  if (origin !== undefined && (typeof origin !== "string" || !ORIGIN_PATTERN.test(origin))) {
    return {
      ok: false,
      code: "PUSH_ORIGIN",
      message: "origin must be a short label of letters, digits, dot, dash and underscore",
    };
  }

  const sha256 = record.sha256;
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
    return { ok: false, code: "PUSH_HASH", message: "sha256 must be 64 lowercase hex characters" };
  }

  const contentBase64 = record.contentBase64;
  if (typeof contentBase64 !== "string" || !isStandardBase64(contentBase64)) {
    return { ok: false, code: "PUSH_CONTENT", message: "contentBase64 must be standard base64" };
  }
  if (contentBase64.length > ARTIFACT_PUSH_MAX_BASE64_CHARS) {
    return {
      ok: false,
      code: "PUSH_TOO_LARGE",
      message: `content is over the ${ARTIFACT_MAX_CONTENT_BYTES} byte ceiling of one artifact`,
    };
  }
  // The declared size and the bytes must agree before anything is written:
  // an entry that says 4 KB and holds 4 MB would lie in every listing.
  const decodedBytes = base64DecodedBytes(contentBase64);
  if (decodedBytes !== artifact.sizeBytes) {
    return {
      ok: false,
      code: "PUSH_CONTENT",
      message: `artifact.sizeBytes says ${artifact.sizeBytes}, the content holds ${decodedBytes}`,
    };
  }

  return {
    ok: true,
    push: {
      schemaVersion: ARTIFACT_PUSH_SCHEMA_VERSION,
      ...(origin === undefined ? {} : { origin }),
      artifact,
      sha256,
      contentBase64,
    },
  };
}
