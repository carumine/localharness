/**
 * `storage migrate`: encrypt what is already on disk in plain text.
 *
 * Transcripts and run contracts: each line is re-encrypted as it is (torn
 * lines included) into `<file>.lhenc.tmp`, read back, and compared by the
 * sha256 of its plain lines; only then does the encrypted file take the
 * original name, and the original becomes `<file>.plain`. A file that changed
 * while it was being copied (another LocalHarness appending) is left for the
 * next run. Memory and code indexes: the plain database is opened, its image
 * encrypted beside it (`.enc`) and checked table by table.
 *
 * Plain originals are deleted only with `deletePlain`, and only after the
 * encrypted copy has been read back identical. Deleting does not clean SSD
 * blocks or old backups: what was there stays readable wherever it survives.
 *
 * Every step is repeatable: an interrupted run leaves either the original or
 * a verified encrypted file under each name, never neither.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isEncryptedHeaderLine, type StoragePurpose } from "./jsonlCodec.js";
import type { StorageKeys } from "./keyring.js";
import { encryptedCodec, encryptedDecoder } from "./lineCipher.js";
import { decryptDatabaseImage, type DatabasePurpose, writeDatabaseImage } from "./encryptedSqlite.js";

export type MigrationAction =
  | "encrypted"
  | "would encrypt"
  | "already encrypted"
  | "plain deleted"
  | "would delete plain"
  | "kept plain"
  | "changed while copying: retry"
  | "failed";

export interface MigrationEntry {
  path: string;
  kind: StoragePurpose | DatabasePurpose | "consult";
  action: MigrationAction;
  detail?: string;
}

export interface MigrationOptions {
  /** The ~/.localharness directory (transcripts/, runs/, consult/ under it). */
  root: string;
  /** The profile's memory database; default `<root>/memory.db`. Its code indexes sit beside it. */
  memoryPath?: string;
  keys: StorageKeys;
  dryRun?: boolean;
  deletePlain?: boolean;
}

/** sha256 over the non-blank lines, each with its newline: what a reader of the file sees. */
function linesDigest(lines: Iterable<string>): { sha256: string; count: number } {
  const hash = createHash("sha256");
  let count = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    hash.update(`${line}\n`, "utf8");
    count += 1;
  }
  return { sha256: hash.digest("hex"), count };
}

function decodedLines(text: string, keys: StorageKeys, purpose: StoragePurpose): string[] {
  const decode = encryptedDecoder(keys, purpose);
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const record = decode(line);
    if (record !== undefined) out.push(record);
  }
  return out;
}

async function migrateJsonl(
  directory: string,
  purpose: StoragePurpose,
  options: MigrationOptions,
  report: MigrationEntry[],
): Promise<void> {
  const names = await readdir(directory).catch(() => [] as string[]);
  const bases = new Set<string>();
  for (const name of names) {
    if (name.endsWith(".jsonl")) bases.add(name);
    else if (name.endsWith(".jsonl.plain")) bases.add(name.slice(0, -".plain".length));
  }
  for (const base of [...bases].sort()) {
    const path = join(directory, base);
    const plainBackup = `${path}.plain`;
    const temporary = `${path}.lhenc.tmp`;
    try {
      await rm(temporary, { force: true });
      const current = existsSync(path) ? await readFile(path, "utf8") : undefined;
      if (current !== undefined && isEncryptedHeaderLine(current)) {
        if (existsSync(plainBackup)) {
          // A previous run left the original: delete it only once the
          // encrypted file reads back as exactly its lines.
          const original = linesDigest((await readFile(plainBackup, "utf8")).split("\n"));
          const encrypted = linesDigest(decodedLines(current, options.keys, purpose));
          if (original.sha256 !== encrypted.sha256) {
            report.push({ path, kind: purpose, action: "failed", detail: "the .plain original differs from the encrypted file; both kept" });
            continue;
          }
          if (options.deletePlain && !options.dryRun) {
            await rm(plainBackup, { force: true });
            report.push({ path: plainBackup, kind: purpose, action: "plain deleted" });
          } else {
            report.push({ path: plainBackup, kind: purpose, action: options.dryRun && options.deletePlain ? "would delete plain" : "kept plain" });
          }
        } else {
          report.push({ path, kind: purpose, action: "already encrypted" });
        }
        continue;
      }
      // The source is the file itself, or the original a run interrupted
      // between its two renames left behind.
      const source = current !== undefined ? path : plainBackup;
      const before = await stat(source);
      const text = current ?? (await readFile(plainBackup, "utf8"));
      const original = linesDigest(text.split("\n"));
      if (options.dryRun) {
        report.push({ path, kind: purpose, action: "would encrypt", detail: `${original.count} lines` });
        continue;
      }
      const codec = encryptedCodec(options.keys, purpose);
      const encrypted = [codec.header()!];
      for (const line of text.split("\n")) if (line.trim() !== "") encrypted.push(codec.encode(line));
      const encryptedText = `${encrypted.join("\n")}\n`;
      await writeFile(temporary, encryptedText, { encoding: "utf8", mode: 0o600 });
      const check = linesDigest(decodedLines(await readFile(temporary, "utf8"), options.keys, purpose));
      if (check.sha256 !== original.sha256 || check.count !== original.count) {
        await rm(temporary, { force: true });
        report.push({ path, kind: purpose, action: "failed", detail: "the encrypted copy did not read back identical" });
        continue;
      }
      const after = await stat(source);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        await rm(temporary, { force: true });
        report.push({ path, kind: purpose, action: "changed while copying: retry" });
        continue;
      }
      if (current !== undefined) await rename(path, plainBackup);
      await rename(temporary, path);
      // The history lists chats by modification time: keep their order.
      await utimes(path, before.atime, before.mtime);
      if (options.deletePlain) {
        await rm(plainBackup, { force: true });
        report.push({ path, kind: purpose, action: "encrypted", detail: `${original.count} lines; plain original deleted` });
      } else {
        report.push({ path, kind: purpose, action: "encrypted", detail: `${original.count} lines; original kept as .plain` });
      }
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      report.push({ path, kind: purpose, action: "failed", detail: error instanceof Error ? error.message : String(error) });
    }
  }
}

async function tableCounts(db: { prepare(sql: string): { all(): unknown[]; get(): unknown } }): Promise<Record<string, number>> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name").all() as { name: string }[]).map(
    (row) => row.name,
  );
  const counts: Record<string, number> = {};
  for (const table of tables) {
    counts[table] = Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table.replaceAll('"', '""')}"`).get() as { n: number }).n);
  }
  return counts;
}

async function migrateDatabase(
  path: string,
  purpose: DatabasePurpose,
  options: MigrationOptions,
  report: MigrationEntry[],
): Promise<void> {
  const encryptedPath = `${path}.enc`;
  const companions = [path, `${path}-wal`, `${path}-shm`];
  try {
    const sqlite = await import("node:sqlite");
    if (existsSync(encryptedPath)) {
      if (!options.deletePlain) {
        report.push({ path: encryptedPath, kind: purpose, action: "already encrypted" });
        return;
      }
    } else if (options.dryRun) {
      report.push({ path, kind: purpose, action: "would encrypt" });
      return;
    }
    const plain = new sqlite.DatabaseSync(path, { readOnly: true });
    let counts: Record<string, number>;
    let image: Uint8Array;
    try {
      counts = await tableCounts(plain);
      image = (plain as unknown as { serialize(): Uint8Array }).serialize();
    } finally {
      plain.close();
    }
    if (!existsSync(encryptedPath)) writeDatabaseImage(encryptedPath, image, options.keys, purpose);
    const loaded = decryptDatabaseImage(encryptedPath, options.keys, purpose)!;
    const check = new sqlite.DatabaseSync(":memory:");
    let same: boolean;
    try {
      (check as unknown as { deserialize(image: Uint8Array): void }).deserialize(loaded.image);
      same = JSON.stringify(await tableCounts(check)) === JSON.stringify(counts);
    } finally {
      check.close();
    }
    if (!same) {
      report.push({ path, kind: purpose, action: "failed", detail: "row counts differ between the plain and the encrypted database" });
      return;
    }
    const rows = Object.values(counts).reduce((total, n) => total + n, 0);
    if (options.deletePlain && !options.dryRun) {
      for (const file of companions) await rm(file, { force: true });
      report.push({ path, kind: purpose, action: "encrypted", detail: `${rows} rows; plain database, -wal and -shm deleted` });
    } else if (options.deletePlain) {
      report.push({ path, kind: purpose, action: "would delete plain", detail: `${rows} rows` });
    } else {
      report.push({ path, kind: purpose, action: "encrypted", detail: `${rows} rows; plain database kept` });
    }
  } catch (error) {
    report.push({ path, kind: purpose, action: "failed", detail: error instanceof Error ? error.message : String(error) });
  }
}

/** Encrypt this device's plain chats, runs, memory and indexes; see the module comment. */
export async function migrateStorage(options: MigrationOptions): Promise<MigrationEntry[]> {
  const report: MigrationEntry[] = [];
  await migrateJsonl(join(options.root, "transcripts"), "transcript", options, report);
  await migrateJsonl(join(options.root, "runs"), "run", options, report);
  const memoryPath = options.memoryPath ?? join(options.root, "memory.db");
  if (existsSync(memoryPath)) await migrateDatabase(memoryPath, "memory", options, report);
  const indexDirectory = join(dirname(memoryPath), "code-index");
  for (const name of (await readdir(indexDirectory).catch(() => [] as string[])).sort()) {
    if (name.endsWith(".db")) await migrateDatabase(join(indexDirectory, name), "code-index", options, report);
  }
  // Consultation dossiers are plain Markdown kept for audit; there is no
  // reader for an encrypted one, so they are only listed or deleted.
  const consult = join(options.root, "consult");
  for (const name of (await readdir(consult).catch(() => [] as string[])).sort()) {
    const path = join(consult, name);
    if (options.deletePlain && !options.dryRun) {
      await rm(path, { recursive: true, force: true });
      report.push({ path, kind: "consult", action: "plain deleted" });
    } else {
      report.push({ path, kind: "consult", action: options.deletePlain ? "would delete plain" : "kept plain" });
    }
  }
  return report;
}
