/**
 * A SQLite database encrypted at rest and decrypted into `:memory:`.
 *
 * FTS5 and the vectors cannot be searched while encrypted, so the whole image
 * is: `serialize()` → AES-256-GCM under a fresh salt → temporary file →
 * `rename`. Opening reads the file, decrypts it and `deserialize`s it into an
 * in-memory connection, so schema, triggers, bm25 and every query stay as they
 * are — and paths and names leave the disk too.
 *
 *   {"lhenc":1,"alg":"A256GCM","kid":"…","salt":"…","purpose":"memory"}\n<ciphertext || tag>
 *
 * The salt is new at every save, so it doubles as the version: a reader that
 * finds another salt in the file reloads. Writers take a lock file
 * (`open(…, "wx")`), reload if the salt changed, apply their change and save,
 * so two hosts on one store do not lose each other's writes. The WAL is gone:
 * the cost is a whole-image rewrite per save (about 0.25 s for 49 MB).
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { StorageIntegrityError } from "./jsonlCodec.js";
import type { StorageKeys } from "./keyring.js";

export type DatabasePurpose = "memory" | "code-index";

export interface EncryptedDatabase {
  readonly db: DatabaseSync;
  /** The encrypted file. */
  readonly path: string;
  /** Reload when another process saved a newer image. */
  refreshIfChanged(): void;
  /** Apply a change under the lock, on the newest image, then save it. */
  write<T>(change: () => T): T;
  /** Save the current image under the lock (last writer wins: for derived data). */
  persist(): void;
  close(): void;
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const HEADER_PROBE_BYTES = 512;

function segmentKey(masterKey: Buffer, salt: Buffer, purpose: DatabasePurpose): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, salt, `localharness/v1/${purpose}`, 32));
}

function aad(purpose: DatabasePurpose, salt: string): Buffer {
  return Buffer.from(`lh1|${purpose}|${salt}|image`, "utf8");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The lock file of one store: created exclusively, removed when stale (30 s, or a dead pid). */
function acquireLock(lockPath: string): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let stale = false;
    try {
      const holder = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number; at?: number };
      stale =
        typeof holder.at !== "number" ||
        Date.now() - holder.at > LOCK_STALE_MS ||
        (typeof holder.pid === "number" && holder.pid !== process.pid && !pidAlive(holder.pid));
    } catch {
      // Half-written by its owner a moment ago: wait, unless it stays unreadable.
      stale = Date.now() > deadline - LOCK_WAIT_MS / 2;
    }
    if (stale) {
      rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new StorageIntegrityError("locked by another LocalHarness process for more than 10 s", lockPath);
    }
    sleepSync(25);
  }
}

/** rename(2), retried a few times: on Windows a reader holding the file makes it fail briefly. */
function renameRetrying(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || attempt >= 8) throw error;
      sleepSync(25 * (attempt + 1));
    }
  }
}

/** The header of an encrypted image, or undefined when there is no file. */
function readHeader(path: string): { salt: string; kid: string; purpose: string; length: number } | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(HEADER_PROBE_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, read).indexOf(0x0a);
    if (newline === -1) throw new StorageIntegrityError("not an encrypted LocalHarness database (no header)", path);
    const header = JSON.parse(buffer.subarray(0, newline).toString("utf8")) as {
      lhenc?: number;
      alg?: string;
      kid?: string;
      salt?: string;
      purpose?: string;
    };
    if (header.lhenc !== 1 || header.alg !== "A256GCM" || typeof header.salt !== "string" || typeof header.kid !== "string") {
      throw new StorageIntegrityError("not an encrypted LocalHarness database", path);
    }
    return { salt: header.salt, kid: header.kid, purpose: String(header.purpose), length: newline + 1 };
  } catch (error) {
    if (error instanceof StorageIntegrityError) throw error;
    throw new StorageIntegrityError(`unreadable encryption header (${String(error)})`, path);
  } finally {
    closeSync(fd);
  }
}

/** Decrypt the image in `path`; throws StorageIntegrityError when it cannot be trusted. */
export function decryptDatabaseImage(path: string, keys: StorageKeys, purpose: DatabasePurpose): { image: Uint8Array; salt: string } | undefined {
  const header = readHeader(path);
  if (!header) return undefined;
  if (header.purpose !== purpose) {
    throw new StorageIntegrityError(`this file holds a ${header.purpose} database, not ${purpose}`, path);
  }
  const masterKey = keys.byKid.get(header.kid);
  if (!masterKey) {
    throw new StorageIntegrityError(`written with key ${header.kid}, which this keyring does not hold`, path);
  }
  const file = readFileSync(path);
  const sealed = file.subarray(header.length);
  if (sealed.length < 16) throw new StorageIntegrityError("the encrypted database is truncated", path);
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      segmentKey(masterKey, Buffer.from(header.salt, "base64"), purpose),
      Buffer.alloc(12),
      { authTagLength: 16 },
    );
    decipher.setAAD(aad(purpose, header.salt));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const image = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
    // An image taken from a WAL database will not deserialize: bytes 18 and
    // 19 of the header (file format write/read version) must say "legacy".
    if (image.length >= 20) {
      image[18] = 1;
      image[19] = 1;
    }
    return { image, salt: header.salt };
  } catch {
    throw new StorageIntegrityError("the encrypted database failed authentication: altered, truncated or another key", path);
  }
}

/** Encrypt one image to `path` atomically (temporary file, then rename). Returns the new salt. */
export function writeDatabaseImage(path: string, image: Uint8Array, keys: StorageKeys, purpose: DatabasePurpose): string {
  const masterKey = keys.byKid.get(keys.active);
  if (!masterKey) throw new StorageIntegrityError(`the active key ${keys.active} is not unlocked`);
  const saltBytes = randomBytes(32);
  const salt = saltBytes.toString("base64");
  const cipher = createCipheriv("aes-256-gcm", segmentKey(masterKey, saltBytes, purpose), Buffer.alloc(12), {
    authTagLength: 16,
  });
  cipher.setAAD(aad(purpose, salt));
  const header = `${JSON.stringify({ lhenc: 1, alg: "A256GCM", kid: keys.active, salt, purpose })}\n`;
  const body = Buffer.concat([cipher.update(image), cipher.final(), cipher.getAuthTag()]);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, Buffer.concat([Buffer.from(header, "utf8"), body]), { mode: 0o600 });
    renameRetrying(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return salt;
}

/**
 * Open (or start) an encrypted database. `schema` runs on every open, like
 * the plain stores' `CREATE … IF NOT EXISTS`. Throws when this runtime's
 * SQLite cannot serialize: the caller then goes on without memory.
 */
export async function openEncryptedDatabase(
  path: string,
  keys: StorageKeys,
  purpose: DatabasePurpose,
  schema: string,
): Promise<EncryptedDatabase> {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(":memory:");
  const handle = db as DatabaseSync & {
    serialize?: () => Uint8Array;
    deserialize?: (image: Uint8Array) => void;
  };
  if (typeof handle.serialize !== "function" || typeof handle.deserialize !== "function") {
    db.close();
    throw new StorageIntegrityError(
      `this runtime's SQLite (Node ${process.versions.node}) cannot serialize a database, so an encrypted store cannot be opened`,
    );
  }
  const serialize = () => handle.serialize!();
  const deserialize = (image: Uint8Array) => handle.deserialize!(image);
  const lockPath = `${path}.lock`;
  let loadedSalt: string | undefined;

  const reload = (): void => {
    const header = readHeader(path);
    if (!header || header.salt === loadedSalt) return;
    const loaded = decryptDatabaseImage(path, keys, purpose);
    if (!loaded) return;
    deserialize(loaded.image);
    loadedSalt = loaded.salt;
  };
  const save = (): void => {
    loadedSalt = writeDatabaseImage(path, serialize(), keys, purpose);
  };
  const locked = <T>(body: () => T): T => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    acquireLock(lockPath);
    try {
      return body();
    } finally {
      rmSync(lockPath, { force: true });
    }
  };

  reload();
  db.exec(schema);
  return {
    db,
    path,
    refreshIfChanged: reload,
    write: (change) =>
      locked(() => {
        reload();
        const result = change();
        save();
        return result;
      }),
    persist: () => locked(save),
    close: () => db.close(),
  };
}
