/**
 * The one seam every persisted JSONL line passes through.
 *
 * Chats (`transcripts/`) and run contracts (`runs/`) are append-only files of
 * one JSON record per line. A codec decides what a record looks like on disk:
 * the plain codec writes it unchanged, so a profile without a `storage:`
 * section produces exactly the bytes it always did; an encrypting codec wraps
 * each record and opens every writer with a header line (a "segment").
 *
 * A codec instance is one segment: `header()` is asked once by the writer that
 * owns it, and `encode` is called in record order. Decoding is per file and
 * stateful, because a file can hold several segments (one per process or
 * session that appended to it).
 */

/**
 * What a persisted line belongs to; part of every encrypted record's AAD.
 *
 * The purpose is a domain, not a label: it feeds the key derivation, the AAD
 * and the segment header, and a decoder refuses a record whose header names
 * another purpose. `mirror` therefore keeps the hub's copies of chats that run
 * on other machines from being readable as this machine's transcripts, or
 * replayable as them. `consolidation` is the queue and the register of chats
 * handed to a memory service (`storage.consolidate`).
 */
export type StoragePurpose = "transcript" | "run" | "audit" | "mirror" | "consolidation";

export interface LineCodec {
  /**
   * The first line of this segment, without its newline, or undefined when the
   * format has no header (plain). Asked once, before the first record.
   */
  header(): string | undefined;
  /** One serialized record (no newline) to the line stored on disk. */
  encode(line: string): string;
  /**
   * A fresh decoder for one file read front to back. It returns the plain
   * record for a data line, undefined for a line that carries no record (a
   * segment header, a blank or a torn line), and throws when the file fails an
   * integrity check.
   */
  decoder(): (line: string) => string | undefined;
}

/** Records stored as they are: today's format, byte for byte. */
export const plainCodec: LineCodec = {
  header: () => undefined,
  encode: (line) => line,
  decoder: () => (line) => line,
};

/** Raised when a stored file cannot be trusted or cannot be read with the keys at hand. */
export class StorageIntegrityError extends Error {
  constructor(
    message: string,
    readonly filePath?: string,
  ) {
    super(filePath === undefined ? message : `${filePath}: ${message}`);
    this.name = "StorageIntegrityError";
  }
}

/** True when a line opens an encrypted segment (`{"lhenc":1,...}`). */
export function isEncryptedHeaderLine(line: string): boolean {
  return line.trimStart().startsWith('{"lhenc":');
}
