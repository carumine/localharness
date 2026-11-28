import { createECDH, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base64urlDecode,
  buildPushRequest,
  checkVapidKeys,
  decryptPushPayload,
  encryptPushPayload,
  generateVapidKeys,
  MAX_PUSH_PAYLOAD_BYTES,
  parseVapidAuthorization,
  vapidAuthorization,
} from "../src/notify/webPush.js";

/**
 * RFC 8291, Appendix A: every input of one encryption fixed, and the exact
 * body that results. Matching it byte for byte is what says this is the
 * standard's encryption and not merely something self-consistent.
 */
const RFC8291 = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

/** A browser's side of a subscription: its key pair and secret. */
function browserKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    auth,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
  };
}

describe("Web Push message encryption (RFC 8291 / RFC 8188 aes128gcm)", () => {
  it("reproduces the RFC 8291 test vector exactly", () => {
    const body = encryptPushPayload(
      base64urlDecode(RFC8291.plaintext),
      { p256dh: RFC8291.uaPublic, auth: RFC8291.authSecret },
      { senderPrivateKey: base64urlDecode(RFC8291.asPrivate), salt: base64urlDecode(RFC8291.salt) },
    );
    expect(body.toString("base64url")).toBe(RFC8291.body);
  });

  it("decrypts the RFC 8291 body with the user agent's private key", () => {
    const plaintext = decryptPushPayload(
      base64urlDecode(RFC8291.body),
      base64urlDecode(RFC8291.uaPrivate),
      base64urlDecode(RFC8291.authSecret),
    );
    expect(plaintext.toString("utf8")).toBe("When I grow up, I want to be a watermelon");
  });

  it("round-trips with fresh keys and a random salt, and never repeats a body", () => {
    const browser = browserKeys();
    const first = encryptPushPayload('{"kind":"finished"}', browser.keys);
    const second = encryptPushPayload('{"kind":"finished"}', browser.keys);
    expect(first.equals(second)).toBe(false);
    expect(first.readUInt32BE(16)).toBe(4096);
    expect(first.readUInt8(20)).toBe(65);
    expect(decryptPushPayload(first, browser.privateKey, browser.auth).toString()).toBe('{"kind":"finished"}');
  });

  it("refuses a payload larger than one record and malformed subscription keys", () => {
    const browser = browserKeys();
    expect(() => encryptPushPayload("x".repeat(MAX_PUSH_PAYLOAD_BYTES + 1), browser.keys)).toThrow(/at most/);
    // Header 86 bytes + plaintext + delimiter 1 + tag 16: exactly one 4096-byte record.
    expect(encryptPushPayload("x".repeat(MAX_PUSH_PAYLOAD_BYTES), browser.keys).length).toBe(4096);
    expect(() => encryptPushPayload("x", { p256dh: "AAAA", auth: browser.keys.auth })).toThrow(/p256dh/);
    expect(() => encryptPushPayload("x", { p256dh: browser.keys.p256dh, auth: "AAAA" })).toThrow(/auth/);
  });
});

describe("VAPID (RFC 8292)", () => {
  it("signs a JWT for the endpoint's origin that the public key verifies", () => {
    const keys = generateVapidKeys();
    expect(base64urlDecode(keys.publicKey)).toHaveLength(65);
    expect(base64urlDecode(keys.privateKey)).toHaveLength(32);
    const header = vapidAuthorization("https://push.example/send/abc?x=1", keys, "mailto:someone@example.com", 1_000_000);
    const parsed = parseVapidAuthorization(header);
    expect(parsed?.valid).toBe(true);
    expect(parsed?.publicKey).toBe(keys.publicKey);
    expect(parsed?.claims).toEqual({ aud: "https://push.example", exp: 1_000_000 + 12 * 3600, sub: "mailto:someone@example.com" });
    const [head] = header.slice("vapid t=".length).split(".");
    expect(JSON.parse(base64urlDecode(head!).toString())).toEqual({ typ: "JWT", alg: "ES256" });
  });

  it("detects a signature made by another key, and a key file whose halves do not match", () => {
    const keys = generateVapidKeys();
    const other = generateVapidKeys();
    const header = vapidAuthorization("https://push.example/x", keys, "mailto:a@example.com");
    expect(parseVapidAuthorization(header.replace(keys.publicKey, other.publicKey))?.valid).toBe(false);
    expect(() => checkVapidKeys(keys)).not.toThrow();
    expect(() => checkVapidKeys({ publicKey: other.publicKey, privateKey: keys.privateKey })).toThrow(/do not belong/);
  });

  it("builds the push request headers a push service expects", () => {
    const keys = generateVapidKeys();
    const browser = browserKeys();
    const request = buildPushRequest(
      { endpoint: "https://push.example/send/1", keys: browser.keys },
      '{"kind":"approval"}',
      keys,
      { subject: "mailto:a@example.com", ttlSeconds: 900, urgency: "high", topic: "approval" },
    );
    expect(request.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "900",
      urgency: "high",
      topic: "approval",
    });
    expect(parseVapidAuthorization(request.headers.authorization!)?.valid).toBe(true);
    expect(decryptPushPayload(request.body, browser.privateKey, browser.auth).toString()).toBe('{"kind":"approval"}');
  });
});
