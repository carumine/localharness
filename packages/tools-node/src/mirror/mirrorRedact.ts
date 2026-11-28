/**
 * The owner's optional second look at what it is about to show another machine.
 *
 * Two things this deliberately is not. It is not `protectOutgoing`: that scanner
 * is built for a question leaving towards a model, and a secret, a line of code
 * or an encoded blob there *blocks* — applied to a mirror it would refuse the
 * whole chat because a tool result contained a `for` loop. It is not a privacy
 * filter either: paths, hostnames and workspace names stay, because a copy of a
 * chat that hides them is not worth watching.
 *
 * What it does is the narrow thing: mask what the core scanner calls a secret —
 * private key blocks, `user:pass@host`, `Authorization: Bearer …`, values
 * assigned to a credential-named key, and the well-known token shapes — using
 * the same masker the transcript's own reasoning record uses, so the mirror
 * hides exactly what the local transcript already hides and nothing more.
 *
 * It never mutates: the events belong to the recorder, which is still writing
 * them and may re-read them. An event with nothing to mask comes back as the
 * same reference, which is the case for nearly every event and keeps the cost
 * at one scan per string.
 */

import { redactSecretText } from "@localharness/core";
import type { TranscriptEvent } from "@localharness/protocol";

export interface MirrorRedactorOptions {
  /**
   * Exact values to mask wherever they appear — the host's own environment
   * secrets, typically. Shorter than 8 characters they are dropped: a four-letter
   * value would mask half the transcript.
   */
  secretValues?: readonly string[];
  /** Called once per event that changed, with how many replacements it needed. */
  onRedact?: (info: { eventType: string; redactions: number }) => void;
  /** Guard against a structure that is not the flat JSON a transcript is. */
  maxDepth?: number;
}

export interface MirrorRedactor {
  /** A copy with secrets masked, or the very same event when there was nothing. */
  redact(event: TranscriptEvent): TranscriptEvent;
  /** Events changed so far, for the host's log line. */
  readonly redactedEvents: number;
  /** Replacements made so far, across every event. */
  readonly redactions: number;
}

/** The key every transcript event has and the hub reads. Never masked. */
const PROTECTED_KEYS = new Set(["type"]);

const DEFAULT_MAX_DEPTH = 48;

export function createMirrorRedactor(options: MirrorRedactorOptions = {}): MirrorRedactor {
  const secretValues = options.secretValues ?? [];
  const maxDepth = Math.max(1, options.maxDepth ?? DEFAULT_MAX_DEPTH);
  let redactedEvents = 0;
  let redactions = 0;

  const redact = (event: TranscriptEvent): TranscriptEvent => {
    let changed = 0;
    // A memo, not a "seen" set: an object reached twice must come back masked
    // both times. Returning the original on the second visit would have been a
    // leak through an alias, which is the one way this filter could fail quietly.
    const copies = new Map<object, unknown>();
    const walk = (value: unknown, key: string | undefined, depth: number): unknown => {
      if (typeof value === "string") {
        if (key !== undefined && PROTECTED_KEYS.has(key)) return value;
        const masked = redactSecretText(value, secretValues);
        if (masked.redactions === 0) return value;
        changed += masked.redactions;
        return masked.text;
      }
      if (value === null || typeof value !== "object") return value;
      if (depth >= maxDepth) return value;
      const known = copies.get(value);
      if (known !== undefined) return known;
      if (Array.isArray(value)) {
        const mapped: unknown[] = [];
        copies.set(value, mapped);
        for (const item of value) mapped.push(walk(item, undefined, depth + 1));
        return mapped;
      }
      const source = value as Record<string, unknown>;
      const copy: Record<string, unknown> = {};
      // Recorded before recursing: a structure that points back at itself then
      // resolves to the copy in progress instead of recursing until the depth cap.
      copies.set(value, copy);
      for (const [childKey, child] of Object.entries(source)) {
        copy[childKey] = walk(child, childKey, depth + 1);
      }
      return copy;
    };
    const result = walk(event, undefined, 0) as TranscriptEvent;
    if (changed === 0) return event;
    redactedEvents += 1;
    redactions += changed;
    try {
      options.onRedact?.({ eventType: (event as { type?: string }).type ?? "unknown", redactions: changed });
    } catch {
      // A host that cannot log is not a reason to send less.
    }
    return result;
  };

  return {
    redact,
    get redactedEvents() {
      return redactedEvents;
    },
    get redactions() {
      return redactions;
    },
  };
}
