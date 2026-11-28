/**
 * The device's storage key, kept on disk only wrapped by a passphrase.
 *
 * One random 32-byte master key (MK) per device encrypts every transcript and
 * run contract (through a per-segment HKDF key, see lineCipher.ts). The MK is
 * stored in `~/.localharness/keyring.json` (0600) only wrapped:
 * AES-256-GCM under a key derived from the passphrase with scrypt
 * (N=2^17, r=8, p=1: the OWASP floor when Argon2id is unavailable, and it is
 * unavailable in VS Code's Electron). Changing the passphrase rewraps the MK
 * and touches no data; rotating adds a new active MK and keeps the old ones
 * for reading.
 *
 * Losing both the passphrase and the recovery key loses the data, by design.
 * The recovery key is the MK itself in base32, shown once by `storage init`.
 *
 * Nothing here logs or returns a passphrase. Errors name files and key ids,
 * never key material.
 */

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  scrypt as scryptCallback,
} from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isSensitiveEnvironmentName } from "../common.js";
import { StorageIntegrityError } from "./jsonlCodec.js";

/** The unlocked keys of this device: every master key by id, and the one new files use. */
export interface StorageKeys {
  /** Key id (16 hex) new segments are written with. */
  readonly active: string;
  readonly byKid: ReadonlyMap<string, Buffer>;
}

export interface KdfParams {
  N: number;
  r: number;
  p: number;
}

/** scrypt N=2^17, r=8, p=1 (OWASP minimum without Argon2id); 128·N·r = 128 MiB of memory. */
export const DEFAULT_KDF: KdfParams = { N: 2 ** 17, r: 8, p: 1 };
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const KEY_BYTES = 32;

interface StoredKey {
  kid: string;
  iv: string;
  wrapped: string;
  created: string;
}

interface KeyringFile {
  version: 1;
  kdf: KdfParams & { name: "scrypt"; salt: string };
  active: string;
  keys: StoredKey[];
}

/** ~/.localharness/keyring.json */
export function defaultKeyringPath(): string {
  return join(homedir(), ".localharness", "keyring.json");
}

/** 8 bytes of HKDF(MK, "localharness/v1/kid"), as 16 hex characters. */
export function keyId(masterKey: Buffer): string {
  return Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), "localharness/v1/kid", 8)).toString("hex");
}

function scrypt(passphrase: string, salt: Buffer, params: KdfParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      passphrase.normalize("NFC"),
      salt,
      KEY_BYTES,
      { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

function wrapAad(kid: string): Buffer {
  return Buffer.from(`lh1|keyring|${kid}`, "utf8");
}

function wrap(kek: Buffer, masterKey: Buffer): StoredKey {
  const kid = keyId(masterKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", kek, iv, { authTagLength: 16 });
  cipher.setAAD(wrapAad(kid));
  const wrapped = Buffer.concat([cipher.update(masterKey), cipher.final(), cipher.getAuthTag()]);
  return { kid, iv: iv.toString("base64"), wrapped: wrapped.toString("base64"), created: new Date().toISOString() };
}

function unwrap(kek: Buffer, stored: StoredKey): Buffer {
  const data = Buffer.from(stored.wrapped, "base64");
  const decipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(stored.iv, "base64"), { authTagLength: 16 });
  decipher.setAAD(wrapAad(stored.kid));
  decipher.setAuthTag(data.subarray(data.length - 16));
  const key = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
  if (keyId(key) !== stored.kid) throw new Error("key id mismatch");
  return key;
}

async function readKeyring(path: string): Promise<KeyringFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new StorageIntegrityError("no keyring yet: run `localharness storage init` first", path);
    }
    throw error;
  }
  const parsed = JSON.parse(text) as KeyringFile;
  if (
    parsed?.version !== 1 ||
    parsed.kdf?.name !== "scrypt" ||
    !Array.isArray(parsed.keys) ||
    parsed.keys.length === 0 ||
    !parsed.keys.some((key) => key.kid === parsed.active)
  ) {
    throw new StorageIntegrityError("not a LocalHarness keyring (version 1)", path);
  }
  return parsed;
}

async function writeKeyring(path: string, keyring: KeyringFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(keyring, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function kekFor(keyring: KeyringFile, passphrase: string): Promise<Buffer> {
  return scrypt(passphrase, Buffer.from(keyring.kdf.salt, "base64"), keyring.kdf);
}

async function openWith(keyring: KeyringFile, passphrase: string, path: string): Promise<StorageKeys> {
  const kek = await kekFor(keyring, passphrase);
  const byKid = new Map<string, Buffer>();
  for (const stored of keyring.keys) {
    try {
      byKid.set(stored.kid, unwrap(kek, stored));
    } catch {
      throw new StorageIntegrityError("wrong passphrase (or a damaged keyring)", path);
    }
  }
  return { active: keyring.active, byKid };
}

function newKeyring(kek: Buffer, salt: Buffer, kdf: KdfParams, masterKey: Buffer): KeyringFile {
  const stored = wrap(kek, masterKey);
  return {
    version: 1,
    kdf: { name: "scrypt", ...kdf, salt: salt.toString("base64") },
    active: stored.kid,
    keys: [stored],
  };
}

export interface KeyringOptions {
  /** Default ~/.localharness/keyring.json. */
  path?: string;
  /** scrypt parameters for a new keyring; tests lower N. */
  kdf?: KdfParams;
}

/**
 * Create the keyring with a fresh master key. Refuses to overwrite one: a
 * second init would orphan every file written with the first key.
 */
export async function initKeyring(
  passphrase: string,
  options: KeyringOptions = {},
): Promise<{ keys: StorageKeys; recoveryKey: string; path: string }> {
  const path = options.path ?? defaultKeyringPath();
  if (await readFile(path).then(() => true, () => false)) {
    throw new StorageIntegrityError("a keyring already exists; use passwd, rotate or import-key", path);
  }
  if (passphrase.length < 8) throw new StorageIntegrityError("the passphrase must be at least 8 characters");
  const masterKey = randomBytes(KEY_BYTES);
  const salt = randomBytes(32);
  const kdf = options.kdf ?? DEFAULT_KDF;
  const keyring = newKeyring(await scrypt(passphrase, salt, kdf), salt, kdf, masterKey);
  await writeKeyring(path, keyring);
  return {
    keys: { active: keyring.active, byKid: new Map([[keyring.active, masterKey]]) },
    recoveryKey: encodeRecoveryKey(masterKey),
    path,
  };
}

/** True when this device has a keyring. */
export async function keyringExists(path: string = defaultKeyringPath()): Promise<boolean> {
  return readFile(path).then(() => true, () => false);
}

export interface UnlockOptions extends KeyringOptions {
  env?: NodeJS.ProcessEnv;
  /** `storage.keyEnv`: the variable holding the passphrase. */
  keyEnv?: string;
  /** Asks the user for the passphrase when no variable supplies it. */
  prompt?: () => Promise<string | undefined>;
}

/**
 * Unlock the keyring with the passphrase from `keyEnv`, or else from
 * `prompt`. A variable named in `keyEnv` must look sensitive to the child
 * environment filter, or the model's terminal would be able to read it.
 * Returns undefined when the user declined to give a passphrase.
 */
export async function unlockKeyring(options: UnlockOptions = {}): Promise<StorageKeys | undefined> {
  const path = options.path ?? defaultKeyringPath();
  if (options.keyEnv !== undefined && !isSensitiveEnvironmentName(options.keyEnv)) {
    throw new StorageIntegrityError(
      `storage.keyEnv "${options.keyEnv}" would be visible to the model's commands: use a name containing KEY, SECRET, TOKEN or PASSWORD (for example LOCALHARNESS_STORAGE_KEY)`,
    );
  }
  const keyring = await readKeyring(path);
  const fromEnv = options.keyEnv === undefined ? undefined : options.env?.[options.keyEnv];
  const passphrase = fromEnv !== undefined && fromEnv !== "" ? fromEnv : await options.prompt?.();
  if (passphrase === undefined || passphrase === "") return undefined;
  return openWith(keyring, passphrase, path);
}

/** Rewrap every master key under a new passphrase (new scrypt salt). The data is not touched. */
export async function changePassphrase(
  current: string,
  next: string,
  options: KeyringOptions = {},
): Promise<void> {
  const path = options.path ?? defaultKeyringPath();
  if (next.length < 8) throw new StorageIntegrityError("the passphrase must be at least 8 characters");
  const keyring = await readKeyring(path);
  const keys = await openWith(keyring, current, path);
  const salt = randomBytes(32);
  const kdf = options.kdf ?? { N: keyring.kdf.N, r: keyring.kdf.r, p: keyring.kdf.p };
  const kek = await scrypt(next, salt, kdf);
  await writeKeyring(path, {
    version: 1,
    kdf: { name: "scrypt", ...kdf, salt: salt.toString("base64") },
    active: keyring.active,
    keys: keyring.keys.map((stored) => ({ ...wrap(kek, keys.byKid.get(stored.kid)!), created: stored.created })),
  });
}

/** A new active master key; the old ones stay for reading the files they wrote. */
export async function rotateKey(passphrase: string, options: KeyringOptions = {}): Promise<StorageKeys> {
  const path = options.path ?? defaultKeyringPath();
  const keyring = await readKeyring(path);
  const keys = await openWith(keyring, passphrase, path);
  const masterKey = randomBytes(KEY_BYTES);
  const stored = wrap(await kekFor(keyring, passphrase), masterKey);
  await writeKeyring(path, { ...keyring, active: stored.kid, keys: [...keyring.keys, stored] });
  return { active: stored.kid, byKid: new Map([...keys.byKid, [stored.kid, masterKey]]) };
}

/** The recovery form of one master key (the active one by default). */
export function exportKey(keys: StorageKeys, kid: string = keys.active): string {
  const key = keys.byKid.get(kid);
  if (!key) throw new StorageIntegrityError(`no key ${kid} in this keyring`);
  return encodeRecoveryKey(key);
}

/**
 * Add a master key given in recovery form (from another device, or a backup).
 * Without a keyring, one is created with that key active; with one, the key
 * is added for reading and `activate` makes new files use it.
 */
export async function importKey(
  recoveryKey: string,
  passphrase: string,
  options: KeyringOptions & { activate?: boolean } = {},
): Promise<StorageKeys> {
  const path = options.path ?? defaultKeyringPath();
  const masterKey = decodeRecoveryKey(recoveryKey);
  if (!(await keyringExists(path))) {
    if (passphrase.length < 8) throw new StorageIntegrityError("the passphrase must be at least 8 characters");
    const salt = randomBytes(32);
    const kdf = options.kdf ?? DEFAULT_KDF;
    const keyring = newKeyring(await scrypt(passphrase, salt, kdf), salt, kdf, masterKey);
    await writeKeyring(path, keyring);
    return { active: keyring.active, byKid: new Map([[keyring.active, masterKey]]) };
  }
  const keyring = await readKeyring(path);
  const keys = await openWith(keyring, passphrase, path);
  const kid = keyId(masterKey);
  const keysList = keyring.keys.some((stored) => stored.kid === kid)
    ? keyring.keys
    : [...keyring.keys, wrap(await kekFor(keyring, passphrase), masterKey)];
  const active = options.activate ? kid : keyring.active;
  await writeKeyring(path, { ...keyring, active, keys: keysList });
  return { active, byKid: new Map([...keys.byKid, [kid, masterKey]]) };
}

/** What `storage status` shows: ids and dates, never key material. */
export async function describeKeyring(
  path: string = defaultKeyringPath(),
): Promise<{ path: string; active: string; keys: Array<{ kid: string; created: string }>; kdf: KdfParams } | undefined> {
  if (!(await keyringExists(path))) return undefined;
  const keyring = await readKeyring(path);
  return {
    path,
    active: keyring.active,
    keys: keyring.keys.map(({ kid, created }) => ({ kid, created })),
    kdf: { N: keyring.kdf.N, r: keyring.kdf.r, p: keyring.kdf.p },
  };
}

/**
 * Keys as one opaque string, for a secret store that already protects it
 * (VS Code's `context.secrets`: DPAPI, Keychain, libsecret).
 */
export function serializeKeys(keys: StorageKeys): string {
  return JSON.stringify({
    v: 1,
    active: keys.active,
    keys: [...keys.byKid].map(([kid, key]) => [kid, key.toString("base64")]),
  });
}

export function deserializeKeys(text: string): StorageKeys {
  const parsed = JSON.parse(text) as { v?: number; active?: string; keys?: Array<[string, string]> };
  if (parsed?.v !== 1 || typeof parsed.active !== "string" || !Array.isArray(parsed.keys)) {
    throw new StorageIntegrityError("not a serialized key set");
  }
  const byKid = new Map<string, Buffer>();
  for (const [kid, encoded] of parsed.keys) {
    const key = Buffer.from(encoded, "base64");
    if (key.length !== KEY_BYTES || keyId(key) !== kid) throw new StorageIntegrityError("damaged serialized key set");
    byKid.set(kid, key);
  }
  if (!byKid.has(parsed.active)) throw new StorageIntegrityError("serialized key set without its active key");
  return { active: parsed.active, byKid };
}

/** Base32 (RFC 4648, no padding) of one master key, in groups of four for copying by hand. */
export function encodeRecoveryKey(key: Buffer): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of key) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
  return output.match(/.{1,4}/gu)!.join("-");
}

export function decodeRecoveryKey(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = text.toUpperCase().replace(/[\s-]/gu, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of clean) {
    const index = alphabet.indexOf(character);
    if (index === -1) throw new StorageIntegrityError("not a recovery key (base32 expected)");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  if (bytes.length !== KEY_BYTES) throw new StorageIntegrityError("a recovery key holds 32 bytes");
  return Buffer.from(bytes);
}
