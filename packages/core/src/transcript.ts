/**
 * Append-only transcript. UI, telemetry and the model context must all be
 * derived from these events so they can never disagree about what happened.
 */

import type { TranscriptEvent } from "@localharness/protocol";
import { utf8Bytes } from "./bytes.js";

/** Distributive omit that preserves the discriminated union. */
type Draft<T> = T extends unknown ? Omit<T, "seq" | "timestamp"> : never;
export type TranscriptDraft = Draft<TranscriptEvent>;

export type TranscriptListener = (event: TranscriptEvent) => void;

export class Transcript {
  private readonly events: TranscriptEvent[] = [];
  private seq: number;
  private bytes: number;

  /**
   * The listener is synchronous by design: persistence and UI projection see
   * the exact event immediately after it becomes transcript truth. Consumers
   * may copy or serialize events, but they do not get authority to amend them.
   *
   * `startSeq` lets a resumed session keep appending to an existing JSONL
   * file without ever reusing a sequence number already written to disk.
   */
  constructor(
    private readonly listener?: TranscriptListener,
    startSeq = 0,
    initialBytes = 0,
  ) {
    this.seq = startSeq;
    this.bytes = initialBytes;
  }

  /**
   * Turn an unstamped domain event into an immutable historical fact. Sequence
   * numbers provide deterministic ordering even when timestamps collide; the
   * listener runs only after storage, so an observer can never see an event
   * that the transcript itself has not accepted.
   */
  append(draft: TranscriptDraft): TranscriptEvent {
    const event = {
      ...draft,
      seq: this.seq++,
      timestamp: new Date().toISOString(),
    } as TranscriptEvent;
    this.events.push(event);
    this.bytes += transcriptJsonlBytes([event]);
    this.listener?.(event);
    return event;
  }

  /**
   * Expose a readonly view instead of the mutable backing array. The transcript
   * is the audit log shared by model, host and UI, so callers may inspect its
   * history but must append new facts through append().
   */
  all(): readonly TranscriptEvent[] {
    return this.events;
  }

  /** JSONL bytes represented by the persisted prefix plus live events. */
  byteLength(): number {
    return this.bytes;
  }
}

/** Exact byte count produced by the canonical transcript writer. */
export function transcriptJsonlBytes(events: readonly TranscriptEvent[]): number {
  return events.reduce(
    (total, event) => total + utf8Bytes(`${JSON.stringify(event)}\n`),
    0,
  );
}
