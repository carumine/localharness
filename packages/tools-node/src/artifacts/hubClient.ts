/**
 * The publisher's half of an artifact hub: one POST per publish, and a hub
 * that is down costs this chat nothing.
 *
 * The rule this file exists to keep is that the hub holds a COPY and never
 * takes part in the turn. The publisher waits for ONE bounded attempt
 * (`pushOnce`, a timeout) because the address is what the user is about to
 * open, and telling them a link that is not there would be worse than the few
 * seconds the attempt costs. When that attempt does not land, the retries
 * continue on their own (`push`, `pushDetached`) with unref'd timers, so a CLI
 * that has finished its turn can still exit with a push queued. The bytes are
 * already on disk in this machine's store when the push begins: a hub that is
 * offline, full, unauthenticated or gone leaves the artifact, the transcript
 * and the local preview exactly as they were, and says so in one line.
 *
 * What is retried and what is not:
 *
 *   network, timeout, 5xx   retried a bounded number of times with a backoff.
 *                           A hub restarting behind a proxy is the ordinary
 *                           case, and the push is idempotent by id, so a
 *                           delivery that lands twice is answered `duplicate`.
 *   401, 403                stops for this chat with one message. A wrong
 *                           token does not become right by asking again.
 *   4xx (400, 409, 413, 507) stops too: the hub said this body is not
 *                           acceptable, or it has no room. Retrying either is
 *                           noise, not work.
 *
 * The token comes from a file, never from the URL or the command line, where
 * `ps` and the shell history would keep it — the same rule the hub follows for
 * its own token, and the file must be private to its owner for the same reason.
 */

import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { ARTIFACT_PUSH_SCHEMA_VERSION, type ArtifactPush, type PublishedArtifact } from "@localharness/protocol";

/** How long one attempt may take before it counts as a hub that is not there. */
export const HUB_PUSH_TIMEOUT_MS = 15_000;

/**
 * Retries after a first attempt that found no hub. `push()` makes `1 + retries`
 * attempts; a publisher that already waited for one `pushOnce()` and then hands
 * the rest to `pushDetached()` makes one more than that.
 */
export const HUB_PUSH_RETRIES = 2;

/** Wait before each retry. Short enough to fix a proxy blip, long enough to matter. */
const HUB_PUSH_BACKOFF_MS = [500, 2_000] as const;

/** Same floor as the hub's own token: short enough to type, long enough not to guess. */
export const MIN_HUB_TOKEN_CHARS = 24;

/** Longest hub reply this client will read before giving up on the body. */
const MAX_REPLY_CHARS = 4_096;

export class ArtifactHubConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactHubConfigError";
  }
}

/** The HTTP seam, so a test can answer without a network. */
export interface HubFetchInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

export interface HubFetchReply {
  status: number;
  text(): Promise<string>;
}

export type HubFetch = (url: string, init: HubFetchInit) => Promise<HubFetchReply>;

/** How a push ended, in the words the host reports to the user. */
export type ArtifactHubPushResult =
  | { status: "published"; url?: string }
  | { status: "duplicate"; url?: string }
  | { status: "rejected"; code: string; message: string }
  | { status: "unauthorized"; message: string }
  | { status: "unreachable"; message: string };

/**
 * What `artifact_publish` needs from a hub and nothing more: where a page is
 * opened, and how to send one. Keeping the tool behind this seam means the
 * tool's tests need no client, no token and no network — a fake of these two
 * members is the whole hub.
 */
export interface ArtifactHubTarget {
  /** Base of the address the hub serves this artifact at, no trailing slash. */
  publicBaseUrl: string;
  /**
   * Send one copy. Bounded by a timeout, never throws: the tool reports what
   * comes back and hands out an address only when the answer is `published`
   * or `duplicate`.
   */
  push(artifact: PublishedArtifact, content: Uint8Array, sha256: string): Promise<ArtifactHubPushResult>;
}

export interface ArtifactHubClientOptions {
  /** The hub's ingest route, e.g. `https://chat.example.org/api/published`. */
  url: string;
  /** The push token, already read from its file. */
  token: string;
  /** Label of this machine in the hub's listing. Default the host name. */
  origin?: string;
  /** Injectable for tests and for a host with its own transport. */
  fetchImpl?: HubFetch;
  timeoutMs?: number;
  retries?: number;
  /** Wait before each retry; the last entry is repeated when there are more. */
  backoffMs?: readonly number[];
  /** One line per push outcome, for the host's log or the CLI. */
  onResult?: (artifact: PublishedArtifact, result: ArtifactHubPushResult) => void;
}

/** The body of one push: the publish's facts, the bytes, and the hash tying them together. */
export function encodeArtifactPush(
  artifact: PublishedArtifact,
  content: Uint8Array,
  sha256: string,
  origin?: string,
): ArtifactPush {
  // The hub sets the address a page opens at; this machine's own address is
  // not the receiver's fact, so it is dropped rather than sent and ignored.
  const { url: _localUrl, ...withoutUrl } = artifact;
  return {
    schemaVersion: ARTIFACT_PUSH_SCHEMA_VERSION,
    ...(origin === undefined || origin === "" ? {} : { origin }),
    artifact: withoutUrl,
    sha256,
    contentBase64: Buffer.from(content).toString("base64"),
  };
}

/**
 * Read and check the hub's push token. The content never appears in a message:
 * what goes wrong is described by the file's path and the rule it breaks.
 */
export async function readArtifactHubTokenFile(path: string, flag = "artifacts.hub.tokenFile"): Promise<string> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch {
    throw new ArtifactHubConfigError(`${flag} ${path} cannot be read`);
  }
  if (!info.isFile()) throw new ArtifactHubConfigError(`${flag} ${path} is not a regular file`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new ArtifactHubConfigError(`${flag} ${path} is accessible to other users; run chmod 600 on it`);
  }
  const token = (await readFile(path, "utf8")).trim();
  if (token.length < MIN_HUB_TOKEN_CHARS) {
    throw new ArtifactHubConfigError(
      `${flag} ${path} must hold at least ${MIN_HUB_TOKEN_CHARS} characters (the hub's token, for example: openssl rand -base64 32)`,
    );
  }
  if (!/^[\x21-\x7e]+$/u.test(token)) {
    throw new ArtifactHubConfigError(`${flag} ${path} must hold one line of printable characters, without spaces`);
  }
  return token;
}

/**
 * The label a hub lists this machine under, cut to what the push accepts.
 *
 * `os.hostname()` is whatever the operating system says, and a name with a
 * character outside the pattern, or longer than it allows, would make the hub
 * refuse every push from here with a message about the body. Characters the
 * pattern does not take are dropped, the name is cut to its length, and a name
 * with nothing left is no label at all.
 */
export function hubOriginLabel(name: string): string | undefined {
  const label = name
    .replace(/[^A-Za-z0-9._-]+/gu, "")
    .replace(/^[._-]+/u, "")
    .slice(0, 60);
  return label.length === 0 ? undefined : label;
}

export class ArtifactHubClient {
  private readonly url: string;
  private readonly token: string;
  private readonly origin: string | undefined;
  private readonly fetchImpl: HubFetch;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: readonly number[];
  private readonly onResult?: (artifact: PublishedArtifact, result: ArtifactHubPushResult) => void;
  /** Set on 401/403: a token that was refused once is not worth re-sending. */
  private refused = false;

  constructor(options: ArtifactHubClientOptions) {
    this.url = options.url;
    this.token = options.token;
    this.origin = hubOriginLabel(options.origin ?? hostname());
    this.fetchImpl = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? HUB_PUSH_TIMEOUT_MS;
    this.retries = options.retries ?? HUB_PUSH_RETRIES;
    this.backoffMs = options.backoffMs ?? HUB_PUSH_BACKOFF_MS;
    this.onResult = options.onResult;
  }

  /** True once the hub has refused the token: further pushes are skipped, not queued. */
  get refusedByHub(): boolean {
    return this.refused;
  }

  /**
   * One attempt, no retry: the shape a publisher uses when it intends to tell
   * the user what happened. Bounded by the timeout, so a hub that is not there
   * costs one timeout and nothing more.
   */
  pushOnce(artifact: PublishedArtifact, content: Uint8Array, sha256: string): Promise<ArtifactHubPushResult> {
    if (this.refused) {
      return Promise.resolve({
        status: "unauthorized",
        message: "the hub refused this token earlier; the push was not sent",
      });
    }
    return this.attempt(JSON.stringify(encodeArtifactPush(artifact, content, sha256, this.origin)));
  }

  /**
   * Send one publish and wait for the answer, retrying what is worth retrying.
   * Never throws: every failure ends as a result the caller can report.
   */
  async push(artifact: PublishedArtifact, content: Uint8Array, sha256: string): Promise<ArtifactHubPushResult> {
    let last: ArtifactHubPushResult = { status: "unreachable", message: "the push was never attempted" };
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      if (attempt > 0) await delay(this.backoffMs[Math.min(attempt - 1, this.backoffMs.length - 1)]!);
      last = await this.pushOnce(artifact, content, sha256);
      if (last.status !== "unreachable") return last;
    }
    return last;
  }

  /**
   * Send one publish without making anyone wait. The returned value is nothing:
   * the outcome arrives through `onResult` when it arrives, and the turn the
   * model is in the middle of does not care.
   */
  pushDetached(artifact: PublishedArtifact, content: Uint8Array, sha256: string): void {
    void this.push(artifact, content, sha256).then(
      (result) => this.onResult?.(artifact, result),
      (error: unknown) =>
        this.onResult?.(artifact, {
          status: "unreachable",
          message: error instanceof Error ? error.message : String(error),
        }),
    );
  }

  private async attempt(body: string): Promise<ArtifactHubPushResult> {
    let reply: HubFetchReply;
    try {
      reply = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${this.token}`,
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // A hub that does not answer, answers late, or drops the connection: all
      // the same thing to a copy, and all worth one more try.
      return { status: "unreachable", message: error instanceof Error ? error.message : String(error) };
    }

    const text = await readReplyText(reply);
    if (reply.status >= 200 && reply.status < 300) {
      const reported = parseReplyUrl(text);
      return {
        status: reported.duplicate ? "duplicate" : "published",
        ...(reported.url === undefined ? {} : { url: reported.url }),
      };
    }
    if (reply.status === 401 || reply.status === 403) {
      this.refused = true;
      return {
        status: "unauthorized",
        message: `the hub refused the push token (HTTP ${reply.status}); check artifacts.hub.tokenFile`,
      };
    }
    if (reply.status >= 500 && reply.status !== 507) {
      return { status: "unreachable", message: `the hub answered HTTP ${reply.status}` };
    }
    const reported = parseReplyError(text);
    return {
      status: "rejected",
      code: reported.code ?? `HTTP_${reply.status}`,
      message: reported.message ?? `the hub answered HTTP ${reply.status}`,
    };
  }
}

/** Read at most a bounded reply: a hub that streams 40 MB of error is not our problem. */
async function readReplyText(reply: HubFetchReply): Promise<string> {
  try {
    const text = await reply.text();
    return text.length > MAX_REPLY_CHARS ? text.slice(0, MAX_REPLY_CHARS) : text;
  } catch {
    return "";
  }
}

function parseReplyUrl(text: string): { duplicate: boolean; url?: string } {
  try {
    const parsed = JSON.parse(text) as { duplicate?: unknown; url?: unknown };
    return {
      duplicate: parsed.duplicate === true,
      ...(typeof parsed.url === "string" && parsed.url.length > 0 && parsed.url.length <= 2_048
        ? { url: parsed.url }
        : {}),
    };
  } catch {
    return { duplicate: false };
  }
}

function parseReplyError(text: string): { code?: string; message?: string } {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; code?: unknown; message?: unknown };
    const code = typeof parsed.code === "string" && parsed.code.length <= 64 ? parsed.code : undefined;
    const message =
      typeof parsed.message === "string" && parsed.message.length > 0 && parsed.message.length <= 512
        ? parsed.message
        : typeof parsed.error === "string" && parsed.error.length > 0 && parsed.error.length <= 512
          ? parsed.error
          : undefined;
    return { ...(code === undefined ? {} : { code }), ...(message === undefined ? {} : { message }) };
  } catch {
    return {};
  }
}

/** An unref'd sleep: a queued retry never keeps a finished process alive. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
