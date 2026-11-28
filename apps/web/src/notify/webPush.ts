/**
 * Web Push from the host's own process, with nothing but `node:crypto`.
 *
 * Two standards, each a few dozen lines:
 *
 *   - VAPID (RFC 8292): the host signs a short JWT with an ES256 key of its
 *     own, so the push service knows that every message for a subscription
 *     comes from the server the browser subscribed with;
 *   - message encryption (RFC 8291 over RFC 8188 `aes128gcm`): the payload is
 *     encrypted for the browser's key, end to end. The push service — Apple's,
 *     Google's, Mozilla's — relays bytes it cannot read.
 *
 * Why not the `web-push` package: it is the same two algorithms plus five
 * transitive dependencies (an ASN.1 parser, a JWS library, a proxy agent, an
 * option parser and its own ECE implementation) in a host whose runtime
 * dependencies are kept deliberately small and audited as shipped code. Node
 * has had ECDH, HKDF, AES-GCM and ECDSA in IEEE P1363 form for years; the
 * RFC 8291 test vector in `tests/webPush.test.ts` pins this implementation to
 * the standard byte for byte.
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

/** The host's VAPID key pair, both halves base64url as the browser expects them. */
export interface VapidKeys {
  /** Uncompressed P-256 point, 65 bytes: what `applicationServerKey` takes. */
  publicKey: string;
  /** The private scalar, 32 bytes. */
  privateKey: string;
}

/** What `PushSubscription.toJSON()` gives the page, and the page gives the host. */
export interface PushSubscriptionData {
  endpoint: string;
  keys: {
    /** The browser's P-256 public key, 65 bytes base64url. */
    p256dh: string;
    /** The browser's authentication secret, 16 bytes base64url. */
    auth: string;
  };
}

/** One record of the whole message: push services accept up to 4096 bytes of body. */
const RECORD_SIZE = 4096;
/** Body header (salt 16 + rs 4 + idlen 1 + keyid 65) plus the GCM tag and the delimiter. */
const OVERHEAD = 16 + 4 + 1 + 65 + 16 + 1;
/** The largest plaintext that still fits in one record. */
export const MAX_PUSH_PAYLOAD_BYTES = RECORD_SIZE - OVERHEAD;

export function base64urlDecode(value: string): Buffer {
  return Buffer.from(value.replace(/=+$/u, ""), "base64url");
}

/** A fresh P-256 key pair for VAPID. */
export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const point = publicKey.export({ format: "jwk" });
  return {
    publicKey: Buffer.concat([
      Buffer.from([0x04]),
      base64urlDecode(point.x!),
      base64urlDecode(point.y!),
    ]).toString("base64url"),
    privateKey: jwk.d!,
  };
}

/** A 65-byte uncompressed point, or an error saying which key is malformed. */
function uncompressedPoint(value: string, what: string): Buffer {
  const raw = base64urlDecode(value);
  if (raw.length !== 65 || raw[0] !== 0x04) {
    throw new Error(`${what} is not an uncompressed P-256 public key`);
  }
  return raw;
}

function vapidPrivateKey(keys: VapidKeys) {
  const point = uncompressedPoint(keys.publicKey, "the VAPID public key");
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
}

/** Check that a key pair read back from disk is a pair: the private key signs what the public one verifies. */
export function checkVapidKeys(keys: VapidKeys): void {
  const probe = Buffer.from("localharness-vapid-probe");
  uncompressedPoint(keys.publicKey, "the VAPID public key"); // a malformed public key keeps its own message
  let privateKey: ReturnType<typeof vapidPrivateKey>;
  try {
    privateKey = vapidPrivateKey(keys);
  } catch (error) {
    // Newer OpenSSL builds (Node 24.x on CI) refuse a JWK whose d does not match x/y at import, with
    // "Invalid JWK EC key"; older ones import it and the signature check below catches it. Same answer either way.
    throw new Error(`the VAPID public and private keys do not belong together (${(error as Error).message})`);
  }
  const signature = sign("sha256", probe, { key: privateKey, dsaEncoding: "ieee-p1363" });
  if (!verifyVapidSignature(keys.publicKey, probe, signature)) {
    throw new Error("the VAPID public and private keys do not belong together");
  }
}

function verifyVapidSignature(publicKey: string, data: Buffer, signature: Buffer): boolean {
  const point = uncompressedPoint(publicKey, "the VAPID public key");
  const key = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
  return verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature);
}

/**
 * The `Authorization` header of one push request (RFC 8292, section 3).
 *
 * `aud` is the origin of the push endpoint, `exp` at most 24 hours ahead (12
 * here, the usual margin for clock skew), and `sub` a contact for the push
 * service's operator — a `mailto:` or `https:` URI.
 */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({ aud: new URL(endpoint).origin, exp: nowSeconds + 12 * 3600, sub: subject }),
  ).toString("base64url");
  const unsigned = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: vapidPrivateKey(keys),
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${keys.publicKey}`;
}

/** Read a VAPID header back; used by tests and by nothing on the send path. */
export function parseVapidAuthorization(
  header: string,
): { claims: { aud: string; exp: number; sub: string }; publicKey: string; valid: boolean } | undefined {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/u.exec(header);
  if (!match) return undefined;
  const [, head, body, signature, publicKey] = match as unknown as [string, string, string, string, string];
  const claims = JSON.parse(base64urlDecode(body).toString("utf8"));
  const valid = verifyVapidSignature(publicKey, Buffer.from(`${head}.${body}`), base64urlDecode(signature));
  return { claims, publicKey, valid };
}

/** The deterministic inputs RFC 8291's test vector fixes; random in real use. */
export interface EncryptionSeed {
  /** The sender's ephemeral private key, 32 bytes. */
  senderPrivateKey?: Buffer;
  salt?: Buffer;
}

function keyMaterial(
  ecdhSecret: Buffer,
  authSecret: Buffer,
  receiverPublic: Buffer,
  senderPublic: Buffer,
  salt: Buffer,
): { key: Buffer; nonce: Buffer } {
  // RFC 8291 section 3.4: the shared secret is mixed with the browser's auth
  // secret and both public keys, then RFC 8188 derives the record key and nonce.
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), receiverPublic, senderPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, info, 32));
  const key = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  return { key, nonce };
}

/**
 * Encrypt one payload for one subscription: the body of the push request.
 *
 * A single record with no padding: the plaintext, the 0x02 delimiter of a
 * last record, AES-128-GCM, prefixed by the RFC 8188 header that carries the
 * salt, the record size and the sender's ephemeral public key.
 */
export function encryptPushPayload(
  plaintext: Buffer | string,
  subscription: PushSubscriptionData["keys"],
  seed: EncryptionSeed = {},
): Buffer {
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");
  if (data.length > MAX_PUSH_PAYLOAD_BYTES) {
    throw new Error(`a push payload holds at most ${MAX_PUSH_PAYLOAD_BYTES} bytes`);
  }
  const receiverPublic = uncompressedPoint(subscription.p256dh, "the subscription key p256dh");
  const authSecret = base64urlDecode(subscription.auth);
  if (authSecret.length !== 16) throw new Error("the subscription secret auth is not 16 bytes");

  const sender = createECDH("prime256v1");
  if (seed.senderPrivateKey) sender.setPrivateKey(seed.senderPrivateKey);
  else sender.generateKeys();
  const senderPublic = sender.getPublicKey();
  const ecdhSecret = sender.computeSecret(receiverPublic);
  const salt = seed.salt ?? randomBytes(16);
  const { key, nonce } = keyMaterial(ecdhSecret, authSecret, receiverPublic, senderPublic, salt);

  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const sealed = Buffer.concat([cipher.update(Buffer.concat([data, Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(senderPublic.length, 20);
  return Buffer.concat([header, senderPublic, sealed]);
}

/**
 * The browser's half: decrypt a body with the receiver's private key.
 *
 * Only tests call it — it is what proves that what the host sends is what a
 * browser can open — but it is the exact inverse of `encryptPushPayload`.
 */
export function decryptPushPayload(body: Buffer, receiverPrivateKey: Buffer, authSecret: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const idLength = body.readUInt8(20);
  const senderPublic = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  const receiver = createECDH("prime256v1");
  receiver.setPrivateKey(receiverPrivateKey);
  const receiverPublic = receiver.getPublicKey();
  const ecdhSecret = receiver.computeSecret(senderPublic);
  const { key, nonce } = keyMaterial(ecdhSecret, authSecret, receiverPublic, senderPublic, salt);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const padded = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  // Strip the padding back to the last-record delimiter.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  if (padded[end] !== 0x02) throw new Error("not a single last record");
  return padded.subarray(0, end);
}

/** The headers and body of one push request, ready for `fetch`. */
export interface PushRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface PushRequestOptions {
  /** How long the push service keeps an undelivered message, in seconds. */
  ttlSeconds: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  /** A newer message with the same topic replaces an undelivered older one. */
  topic?: string;
  subject: string;
}

export function buildPushRequest(
  subscription: PushSubscriptionData,
  payload: string,
  keys: VapidKeys,
  options: PushRequestOptions,
): PushRequest {
  return {
    endpoint: subscription.endpoint,
    headers: {
      authorization: vapidAuthorization(subscription.endpoint, keys, options.subject),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(options.ttlSeconds),
      ...(options.urgency ? { urgency: options.urgency } : {}),
      ...(options.topic ? { topic: options.topic } : {}),
    },
    body: encryptPushPayload(payload, subscription.keys),
  };
}
