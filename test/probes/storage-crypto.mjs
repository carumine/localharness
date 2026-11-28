#!/usr/bin/env node
/**
 * What the storage encryption needs from a runtime, measured in that runtime.
 *
 *   node test/probes/storage-crypto.mjs
 *   ELECTRON_RUN_AS_NODE=1 <path to the VS Code or Electron binary> test/probes/storage-crypto.mjs
 *
 * AES-256-GCM with a 16-byte tag, HKDF-SHA256, scrypt N=2^17 r=8 p=1 with
 * maxmem 256 MiB (timed), and the SQLite image round trip of step 4
 * (serialize/deserialize). ChaCha20-Poly1305 and Argon2id are reported for
 * information: the format does not use them because VS Code's Electron
 * (BoringSSL) lacks both. Prints one JSON object; exits 1 if a required
 * primitive is missing.
 */

import { createCipheriv, createDecipheriv, getCiphers, hkdfSync, randomBytes, scrypt } from "node:crypto";

const result = { runtime: process.versions.electron ? `electron ${process.versions.electron}` : "node", node: process.versions.node, openssl: process.versions.openssl };

try {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from("lh1|probe"));
  const sealed = Buffer.concat([cipher.update("probe"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from("lh1|probe"));
  decipher.setAuthTag(tag);
  result.aes256gcm = Buffer.concat([decipher.update(sealed), decipher.final()]).toString() === "probe";
} catch (error) {
  result.aes256gcm = `no: ${error.message}`;
}

try {
  result.hkdf = Buffer.from(hkdfSync("sha256", randomBytes(32), randomBytes(32), "localharness/v1/probe", 32)).length === 32;
} catch (error) {
  result.hkdf = `no: ${error.message}`;
}

result.chacha20poly1305 = getCiphers().includes("chacha20-poly1305");

const started = performance.now();
try {
  await new Promise((resolve, reject) =>
    scrypt("probe passphrase", randomBytes(32), 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
  result.scryptN17Ms = Math.round(performance.now() - started);
} catch (error) {
  result.scryptN17Ms = `no: ${error.message}`;
}

try {
  const crypto = await import("node:crypto");
  if (typeof crypto.argon2Sync === "function") {
    crypto.argon2Sync("argon2id", { message: "p", nonce: randomBytes(16), parallelism: 1, tagLength: 32, memory: 19456, passes: 2 });
    result.argon2id = true;
  } else result.argon2id = false;
} catch (error) {
  result.argon2id = `no: ${error.code ?? error.message}`;
}

try {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('probe');");
  if (typeof db.serialize === "function" && typeof db.deserialize === "function") {
    const image = db.serialize();
    const copy = new DatabaseSync(":memory:");
    copy.deserialize(image);
    result.sqliteImage = copy.prepare("SELECT x FROM t").get()?.x === "probe";
  } else result.sqliteImage = "no serialize/deserialize";
} catch (error) {
  result.sqliteImage = `no: ${error.message}`;
}

console.log(JSON.stringify(result));
const required = result.aes256gcm === true && result.hkdf === true && typeof result.scryptN17Ms === "number";
process.exit(required ? 0 : 1);
