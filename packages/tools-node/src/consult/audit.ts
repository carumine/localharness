/**
 * The audit log of external consultations: `~/.localharness/audit/consult.jsonl`.
 *
 * Append-only, 0600, one record per line, through the same line codec as the
 * transcripts — encrypted when the profile's storage is. A record is written
 * BEFORE the request leaves and another after it, so a consultation that
 * crashed half-way still left its trace, and a write that fails stops the
 * consultation instead of sending without a record.
 *
 * What a record holds: when, which profile and class, the recipient, the
 * SHA-256 and size of the exact bytes, the scanner's outcome by category, who
 * approved it on which surface; afterwards the outcome, the SHA-256 of the
 * answer and the usage. The text itself only when the chat is recorded.
 */

import { appendFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ensurePrivateDirectory, PRIVATE_FILE_MODE } from "../chat/transcriptWriter.js";
import { type LineCodec, plainCodec } from "../storage/jsonlCodec.js";

export function defaultConsultAuditPath(): string {
  return join(homedir(), ".localharness", "audit", "consult.jsonl");
}

export interface ConsultAuditRecord {
  at: string;
  /** `request` before the bytes leave, `outcome` after. */
  phase: "request" | "outcome";
  /** Ties the two records of one consultation together. */
  id: string;
  [field: string]: unknown;
}

export interface ConsultAudit {
  readonly path: string;
  append(record: ConsultAuditRecord): Promise<void>;
}

/**
 * One codec segment per record (header plus the line), so several writers
 * on one file — a CLI and a web host, the two catalogues of the editor — and
 * a write that failed half-way never make the file undecodable. Writes are
 * chained, so one writer's records keep their order.
 */
export function createConsultAudit(options: { path?: string; codec?: () => LineCodec } = {}): ConsultAudit {
  const path = options.path ?? defaultConsultAuditPath();
  let chain: Promise<void> = Promise.resolve();
  return {
    path,
    append(record) {
      const next = chain.then(async () => {
        // One segment per record: other sessions and processes append to this
        // file too, and a failed write must not leave a later record without
        // the header or the counter it needs (found by a review).
        const codec = options.codec ? options.codec() : plainCodec;
        const header = codec.header();
        let data = header === undefined ? "" : `${header}\n`;
        data += `${codec.encode(JSON.stringify(record))}\n`;
        await ensurePrivateDirectory(dirname(path));
        await appendFile(path, data, { encoding: "utf8", mode: PRIVATE_FILE_MODE, flag: "a" });
        if (process.platform !== "win32") await chmod(path, PRIVATE_FILE_MODE);
      });
      // A failed write fails this call; the next one starts clean.
      chain = next.catch(() => undefined);
      return next;
    },
  };
}
