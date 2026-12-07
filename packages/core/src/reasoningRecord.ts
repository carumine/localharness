/**
 * What of a generation's reasoning reaches the transcript, when a profile asks
 * for it (`transcripts.reasoning: true`).
 *
 * Two rules, applied in this order:
 *
 * 1. Masking. The reasoning is free text a model wrote after reading files and
 *    command output, so it can quote whatever those held. The rules are the
 *    ones LocalHarness already applies before text leaves its hands: the
 *    credential assignments and URL credentials of the support report, the
 *    keywords of the consultant's diff filter, private-key blocks, bearer
 *    headers, the well-known token shapes, plus the values of the host's own
 *    credential-named environment variables. Masking comes first so that a cut
 *    can never leave half of a secret the patterns no longer recognize.
 * 2. Bounding. One generation of a local model can reason for tens of
 *    thousands of tokens; the stored text is at most `maxBytes` of UTF-8. A
 *    cut keeps the head (the plan) and the tail (what decided the action),
 *    marks the gap in the text and says so in the event.
 *
 * Nothing here changes what the model is sent: the result is a transcript
 * record only.
 */

import { utf8Bytes } from "./bytes.js";

/** Default bound of one generation's stored reasoning: 256 KiB of UTF-8. */
export const DEFAULT_REASONING_MAX_BYTES = 262_144;

/** Smallest bound a profile may set: below it the head and tail say nothing. */
export const MIN_REASONING_MAX_BYTES = 1_024;

/** Host-supplied rule for recording reasoning; absent means not recorded. */
export interface TranscriptReasoningPolicy {
  /** Ceiling on the stored text, UTF-8 bytes. */
  maxBytes: number;
  /**
   * Exact values to mask wherever they appear (credential-named environment
   * variables, the model API key). Values shorter than 8 characters are
   * ignored: masking a short common word everywhere would destroy the text.
   */
  secretValues?: readonly string[];
}

/** One generation's reasoning as the transcript stores it. */
export interface RecordedReasoning {
  text: string;
  originalBytes: number;
  truncated: boolean;
  redactions: number;
}

const REDACTED = "<redacted>";

/** Private-key blocks, closed or running to the end of the text. */
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu;

/** `scheme://user:password@host`: the user-info goes, the host stays. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu;

/** `Authorization: Bearer <token>` and its bare forms. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token)(\s+)([A-Za-z0-9._~+/=-]{8,})/gu;

/**
 * Credential-named keys followed by `:` or `=` and a value: `password: x`,
 * `DB_PASSWORD=x`, `"apiKey": "x"`. The keyword list is the consultant's diff
 * filter's; the value forms are the support report's.
 */
const ASSIGNMENT =
  /((?:[A-Za-z0-9_.-]*?)(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|pwd|private[_-]?key|credentials?|authorization)[A-Za-z0-9_-]*["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s,;}\])]+)/giu;

/** Values an assignment may carry that are evidently not secrets. */
const HARMLESS_VALUE =
  /^(?:["'`]{2}|["'`]?(?:\d{1,7}|true|false|null|none|undefined|bearer|basic|<redacted>|\*+|\.\.\.)["'`]?)$/iu;

/** Well-known token shapes, wherever they stand. */
const TOKEN_SHAPES = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/gu,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/gu,
  /\bglpat-[A-Za-z0-9_-]{20,}/gu,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gu,
];

/** Token shapes of the release scanner (scripts/release-preflight.mjs) the list above does not cover. */
const PREFLIGHT_SHAPES = [/\bAIza[0-9A-Za-z_-]{30,}/gu, /\bpk-[A-Za-z0-9]{20,}/gu];

/** Where secret-looking content stands in a text, by motive; the same motives `redactSecretText` masks. */
export function secretSpans(text: string): Array<{ start: number; end: number; motive: string }> {
  const spans: Array<{ start: number; end: number; motive: string }> = [];
  const collect = (pattern: RegExp, motive: string, accept?: (match: RegExpMatchArray) => boolean) => {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))) {
      if (match.index === undefined || (accept && !accept(match))) continue;
      spans.push({ start: match.index, end: match.index + match[0].length, motive });
    }
  };
  collect(PRIVATE_KEY_BLOCK, "private-key");
  collect(URL_CREDENTIALS, "url-credentials");
  collect(AUTH_SCHEME, "auth-header");
  collect(ASSIGNMENT, "credential-assignment", (match) => !HARMLESS_VALUE.test(match[2] ?? ""));
  for (const shape of [...TOKEN_SHAPES, ...PREFLIGHT_SHAPES]) collect(shape, "token-shape");
  return spans;
}

/**
 * Mask secret-looking content in free text. Returns the masked text and how
 * many replacements were made; the count is what the transcript records, the
 * values themselves are gone.
 */
export function redactSecretText(
  text: string,
  secretValues: readonly string[] = [],
): { text: string; redactions: number } {
  let redactions = 0;
  let safe = text;
  const values = [...new Set(secretValues)]
    .filter((value) => typeof value === "string" && value.length >= 8)
    // Longest first, so a value that contains another is masked whole.
    .sort((left, right) => right.length - left.length);
  for (const value of values) {
    const parts = safe.split(value);
    if (parts.length > 1) {
      redactions += parts.length - 1;
      safe = parts.join(REDACTED);
    }
  }
  safe = safe.replace(PRIVATE_KEY_BLOCK, () => {
    redactions += 1;
    return "<redacted private key>";
  });
  safe = safe.replace(URL_CREDENTIALS, (_match, scheme: string) => {
    redactions += 1;
    return `${scheme}${REDACTED}@`;
  });
  safe = safe.replace(AUTH_SCHEME, (_match, scheme: string, space: string) => {
    redactions += 1;
    return `${scheme}${space}${REDACTED}`;
  });
  safe = safe.replace(ASSIGNMENT, (match, key: string, value: string) => {
    if (HARMLESS_VALUE.test(value)) return match;
    redactions += 1;
    return `${key}${REDACTED}`;
  });
  for (const shape of TOKEN_SHAPES) {
    safe = safe.replace(shape, () => {
      redactions += 1;
      return REDACTED;
    });
  }
  return { text: safe, redactions };
}

/**
 * Whether a text holds a secret by the strong rules only: an exact value of
 * `secretValues` (8 characters or more, as redactSecretText reads them), a
 * private-key block, credentials in a URL, an authorization scheme with its
 * token, a well-known token shape (the release scanner's included). The
 * credential-assignment rule is left out on purpose: `token: x` and
 * `password = y` are mostly code the model is writing, and the same text is
 * already whole in the tool results of the same file. This decides whether
 * the exact reasoning a rebuild reads is written (`reasoning_replay`); the
 * masking of everything that leaves LocalHarness stays redactSecretText.
 */
export function hasStrongSecret(text: string, secretValues: readonly string[] = []): boolean {
  for (const value of secretValues) {
    if (typeof value === "string" && value.length >= 8 && text.includes(value)) return true;
  }
  const strong = [PRIVATE_KEY_BLOCK, URL_CREDENTIALS, AUTH_SCHEME, ...TOKEN_SHAPES, ...PREFLIGHT_SHAPES];
  return strong.some((pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")).test(text));
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** True for a UTF-8 continuation byte (10xxxxxx). */
function continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/**
 * Keep at most `maxBytes` of `text`, half from the head and half from the
 * tail, never splitting a character. The marker in the gap is extra: the
 * bound is on what the model wrote, not on the note that says it was cut.
 */
function headAndTail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  let headEnd = Math.floor(maxBytes / 2);
  while (headEnd > 0 && continuation(bytes[headEnd])) headEnd -= 1;
  let tailStart = bytes.byteLength - (maxBytes - headEnd);
  while (tailStart < bytes.byteLength && continuation(bytes[tailStart])) tailStart += 1;
  const omitted = tailStart - headEnd;
  return {
    text:
      decoder.decode(bytes.subarray(0, headEnd)) +
      `\n[... ${omitted} bytes of reasoning cut by LocalHarness (transcripts.reasoningMaxBytes) ...]\n` +
      decoder.decode(bytes.subarray(tailStart)),
    truncated: true,
  };
}

/** Mask, then bound, one generation's reasoning for the transcript. */
export function recordReasoning(
  raw: string,
  policy: TranscriptReasoningPolicy,
): RecordedReasoning {
  const masked = redactSecretText(raw, policy.secretValues);
  const bounded = headAndTail(masked.text, Math.max(MIN_REASONING_MAX_BYTES, policy.maxBytes));
  return {
    text: bounded.text,
    originalBytes: utf8Bytes(raw),
    truncated: bounded.truncated,
    redactions: masked.redactions,
  };
}
