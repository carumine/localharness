/**
 * Encrypted JSONL: still one line per record, so append, line-by-line reading,
 * a torn last line and size-based retention all keep working.
 *
 *   {"lhenc":1,"alg":"A256GCM","kid":"<16 hex>","salt":"<base64, 32 bytes>","purpose":"transcript"}
 *   {"n":0,"c":"<base64(ciphertext || 16-byte tag)>"}
 *   {"n":1,"c":"…"}
 *
 * Every writer opens a new segment with its own header: the segment key is
 * HKDF-SHA256(MK, salt, "localharness/v1/" + purpose), the nonce is four zero
 * bytes and the 64-bit record counter, and the AAD is `lh1|purpose|salt|n`.
 * Two processes appending to one file have different salts, hence different
 * keys, so a nonce never repeats under a key (NIST SP 800-38D §8.2.1).
 *
 * The counter in the AAD chains the records: a removed, swapped or altered
 * line is detected. A cut tail, or a whole file deleted, is not.
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { type LineCodec, StorageIntegrityError, type StoragePurpose } from "./jsonlCodec.js";
import type { StorageKeys } from "./keyring.js";

const ALG = "A256GCM";

function segmentKey(masterKey: Buffer, salt: Buffer, purpose: StoragePurpose): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, salt, `localharness/v1/${purpose}`, 32));
}

function nonce(n: number): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(BigInt(n), 4);
  return iv;
}

function aad(purpose: StoragePurpose, salt: string, n: number): Buffer {
  return Buffer.from(`lh1|${purpose}|${salt}|${n}`, "utf8");
}

interface Header {
  lhenc: number;
  alg: string;
  kid: string;
  salt: string;
  purpose: string;
}

/**
 * A codec that encrypts every record with the active key and reads files
 * written with any key of the keyring. One instance is one segment.
 */
export function encryptedCodec(keys: StorageKeys, purpose: StoragePurpose): LineCodec {
  const masterKey = keys.byKid.get(keys.active);
  if (!masterKey) throw new StorageIntegrityError(`the active key ${keys.active} is not unlocked`);
  const saltBytes = randomBytes(32);
  const salt = saltBytes.toString("base64");
  const key = segmentKey(masterKey, saltBytes, purpose);
  let counter = 0;

  return {
    header: () =>
      JSON.stringify({ lhenc: 1, alg: ALG, kid: keys.active, salt, purpose } satisfies Header),
    encode(line) {
      const n = counter++;
      const cipher = createCipheriv("aes-256-gcm", key, nonce(n), { authTagLength: 16 });
      cipher.setAAD(aad(purpose, salt, n));
      const sealed = Buffer.concat([cipher.update(line, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return `{"n":${n},"c":"${sealed.toString("base64")}"}`;
    },
    decoder: () => encryptedDecoder(keys, purpose),
  };
}

/** Read an encrypted file front to back; see `LineCodec.decoder` for the contract. */
export function encryptedDecoder(
  keys: StorageKeys,
  purpose: StoragePurpose,
): (line: string) => string | undefined {
  let segment: { key: Buffer; salt: string; expected: number } | undefined;
  let seenAny = false;
  return (line) => {
    const trimmed = line.trim();
    if (trimmed === "") return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // A torn line: a crash cut the last append. If records of the same
      // segment follow, the counter gap below reports the damage.
      return undefined;
    }
    const record = parsed as Partial<Header> & { n?: unknown; c?: unknown };
    if (record !== null && typeof record === "object" && "lhenc" in record) {
      if (record.lhenc !== 1 || record.alg !== ALG) {
        throw new StorageIntegrityError(`unsupported encryption header (lhenc ${String(record.lhenc)}, ${String(record.alg)})`);
      }
      if (record.purpose !== purpose) {
        throw new StorageIntegrityError(`this file holds ${String(record.purpose)} records, not ${purpose} records`);
      }
      const masterKey = typeof record.kid === "string" ? keys.byKid.get(record.kid) : undefined;
      if (!masterKey) {
        throw new StorageIntegrityError(`written with key ${String(record.kid)}, which this keyring does not hold (storage import-key)`);
      }
      if (typeof record.salt !== "string") throw new StorageIntegrityError("encryption header without a salt");
      const saltBytes = Buffer.from(record.salt, "base64");
      if (saltBytes.length !== 32) throw new StorageIntegrityError("encryption header with a malformed salt");
      segment = { key: segmentKey(masterKey, saltBytes, purpose), salt: record.salt, expected: 0 };
      seenAny = true;
      return undefined;
    }
    if (record !== null && typeof record === "object" && typeof record.n === "number" && typeof record.c === "string") {
      if (!segment) throw new StorageIntegrityError("an encrypted record before any header");
      if (record.n !== segment.expected) {
        throw new StorageIntegrityError(
          record.n > segment.expected
            ? `record ${segment.expected} is missing (found ${record.n}): a line was removed`
            : `record ${record.n} is out of order (expected ${segment.expected}): lines were moved or repeated`,
        );
      }
      const sealed = Buffer.from(record.c, "base64");
      if (sealed.length < 16) throw new StorageIntegrityError(`record ${record.n} is truncated`);
      try {
        const decipher = createDecipheriv("aes-256-gcm", segment.key, nonce(record.n), { authTagLength: 16 });
        decipher.setAAD(aad(purpose, segment.salt, record.n));
        decipher.setAuthTag(sealed.subarray(sealed.length - 16));
        const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
        segment.expected += 1;
        return plain.toString("utf8");
      } catch {
        throw new StorageIntegrityError(`record ${record.n} failed authentication: altered, or written with another key`);
      }
    }
    throw new StorageIntegrityError(
      seenAny
        ? "a plain-text line inside an encrypted file"
        : "this file is not encrypted, and storage.encryption is required: migrate it with `localharness storage migrate`",
    );
  };
}
