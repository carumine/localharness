/**
 * Handing a finished chat to a memory service, and checking what it answered.
 *
 * One request per chat: `POST <endpoint>` (the profile's URL, ending in
 * `/ingest/transcript`) with `Authorization: Bearer <token>` and a JSON body
 *
 *   {"version": 1, "chatId": "…", "profile": "…", "host": "…",
 *    "workspace": "…", "redacted": true, "events": [TranscriptEvent, …]}
 *
 * The service indexes the events and answers `2xx` with
 *
 *   {"sha256": "<hex SHA-256 of the request body, as received>",
 *    "events": <events it read>, "chunks": <chunks it stored>,
 *    "chatId": "<the chat id it stored them under>"}
 *
 * A delivery counts only when the acknowledgement matches what was sent: the
 * digest of the exact bytes, the number of events and the chat id. Anything
 * else — a transport error, a non-2xx status, a body that is not that object,
 * one field that disagrees — is a failure and the chat stays queued. A service
 * that receives the same chat again replaces what it holds for that id; one
 * that receives the same bytes again may answer from what it stored.
 *
 * The token never appears in a message, and neither does any event text: a
 * failure is described by its status and the field that disagreed.
 */

import { createHash } from "node:crypto";
import type { TranscriptEvent } from "@localharness/protocol";

export const CONSOLIDATE_PROTOCOL_VERSION = 1;
/** A body larger than this is not sent: no transcript the size limits allow should get here. */
export const MAX_CONSOLIDATE_BODY_BYTES = 64 * 1024 * 1024;
/** The acknowledgement is a few fields; a longer answer is not one. */
const MAX_ACK_CHARS = 64 * 1024;

export interface ConsolidateFetchInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

export interface ConsolidateFetchReply {
  status: number;
  text(): Promise<string>;
}

export type ConsolidateFetch = (url: string, init: ConsolidateFetchInit) => Promise<ConsolidateFetchReply>;

/** What the request says about the chat besides its events. */
export interface ConsolidateChatInfo {
  chatId: string;
  profile: string;
  host: string;
  workspace: string;
}

/** The service's answer, once checked against what was sent. */
export interface ConsolidateAck {
  sha256: string;
  events: number;
  chunks: number;
  chatId: string;
}

export type DeliveryOutcome =
  | { ok: true; ack: ConsolidateAck; bodyBytes: number }
  | { ok: false; reason: string; status?: number };

/** One request body, its digest and its size. */
export interface ConsolidateRequest {
  body: string;
  sha256: string;
  bytes: number;
}

/** The exact body for one chat, and the digest the acknowledgement must repeat. */
export function consolidateBody(
  info: ConsolidateChatInfo,
  events: readonly TranscriptEvent[],
  redacted: boolean,
): ConsolidateRequest {
  const body = JSON.stringify({
    version: CONSOLIDATE_PROTOCOL_VERSION,
    chatId: info.chatId,
    profile: info.profile,
    host: info.host,
    workspace: info.workspace,
    redacted,
    events,
  });
  const bytes = Buffer.byteLength(body, "utf8");
  return { body, sha256: createHash("sha256").update(body, "utf8").digest("hex"), bytes };
}

/**
 * Check an answer against the request. Returns the acknowledgement, or the
 * reason it is not one — naming the field, never its value beyond counts.
 */
export function verifyConsolidateAck(
  text: string,
  expected: { sha256: string; events: number; chatId: string },
): ConsolidateAck | string {
  if (text.length > MAX_ACK_CHARS) return "the acknowledgement is too long to be one";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "the acknowledgement is not JSON";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "the acknowledgement is not an object";
  }
  const ack = parsed as Record<string, unknown>;
  if (typeof ack.sha256 !== "string" || !/^[0-9a-f]{64}$/iu.test(ack.sha256)) {
    return "the acknowledgement has no sha256";
  }
  if (ack.sha256.toLowerCase() !== expected.sha256) {
    return "the acknowledgement's sha256 is not the digest of the body sent";
  }
  if (typeof ack.events !== "number" || !Number.isInteger(ack.events)) {
    return "the acknowledgement has no event count";
  }
  if (ack.events !== expected.events) {
    return `the service read ${ack.events} events, ${expected.events} were sent`;
  }
  if (typeof ack.chunks !== "number" || !Number.isInteger(ack.chunks) || ack.chunks < 0) {
    return "the acknowledgement has no chunk count";
  }
  if (ack.chatId !== expected.chatId) {
    return "the acknowledgement names another chat";
  }
  return { sha256: expected.sha256, events: ack.events, chunks: ack.chunks, chatId: expected.chatId };
}

/** The default transport: global `fetch`, reduced to what a delivery needs. */
const defaultFetch: ConsolidateFetch = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, text: () => response.text() };
};

/** A status, said the way a person fixing the setup needs to read it. */
function statusReason(status: number): string {
  if (status === 401 || status === 403) return `the service refused the token (HTTP ${status})`;
  if (status === 404) return "the service has no /ingest/transcript route (HTTP 404)";
  if (status === 413) return "the service refused the chat as too large (HTTP 413)";
  if (status === 503) return "the service is not ready (HTTP 503)";
  return `the service answered HTTP ${status}`;
}

/**
 * Post one chat and check the answer. Never throws: every failure is an
 * outcome, so a caller on its way out never has to guard it.
 */
export async function deliverChat(options: {
  url: string;
  token: string;
  info: ConsolidateChatInfo;
  events: readonly TranscriptEvent[];
  redacted: boolean;
  timeoutMs: number;
  fetchImpl?: ConsolidateFetch;
  /** The body already built with `consolidateBody` for these events, to avoid a second serialization. */
  request?: ConsolidateRequest;
}): Promise<DeliveryOutcome> {
  let request: ConsolidateRequest;
  try {
    request = options.request ?? consolidateBody(options.info, options.events, options.redacted);
  } catch {
    return { ok: false, reason: "the chat could not be serialized" };
  }
  if (request.bytes > MAX_CONSOLIDATE_BODY_BYTES) {
    return { ok: false, reason: `the chat is ${request.bytes} bytes, above the ${MAX_CONSOLIDATE_BODY_BYTES}-byte limit` };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  timer.unref?.();
  try {
    const reply = await (options.fetchImpl ?? defaultFetch)(options.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
      },
      body: request.body,
      signal: controller.signal,
    });
    const text = await reply.text();
    if (reply.status < 200 || reply.status > 299) {
      return { ok: false, reason: statusReason(reply.status), status: reply.status };
    }
    const ack = verifyConsolidateAck(text, {
      sha256: request.sha256,
      events: options.events.length,
      chatId: options.info.chatId,
    });
    if (typeof ack === "string") return { ok: false, reason: ack, status: reply.status };
    return { ok: true, ack, bodyBytes: request.bytes };
  } catch {
    return {
      ok: false,
      reason: controller.signal.aborted
        ? `no answer within ${options.timeoutMs} ms`
        : "the service could not be reached",
    };
  } finally {
    clearTimeout(timer);
  }
}
