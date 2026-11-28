/**
 * The gate every outbound request passes before a socket exists.
 *
 * Two jobs, and the second is the one that is easy to get wrong.
 *
 * 1. Decide whether a URL is allowed at all: scheme, port, and the address
 *    family behind the hostname.
 * 2. Make sure the address that was CHECKED is the address that is
 *    CONNECTED TO. Resolving a name, approving the answer and then handing
 *    the NAME to the HTTP stack re-resolves it, and a DNS server that
 *    answers 93.184.216.34 the first time and 127.0.0.1 the second walks
 *    straight through the check. That is DNS rebinding, and the only robust
 *    defence is to never resolve twice: `pinnedLookup` validates inside the
 *    resolver callback and hands the vetted address to the agent, so the
 *    socket cannot land anywhere else.
 *
 * The deny list is written against RESOLVED ADDRESSES, never against the
 * hostname text. `localtest.me` resolves to 127.0.0.1 and no string rule
 * catches it; an IP rule catches everything, including the decimal, octal
 * and IPv6-mapped spellings that exist purely to defeat string rules.
 */

import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress } from "node:dns";

/** Schemes that may ever be requested. */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Ports refused outright.
 *
 * A deny list, not an allow list. An allow list sounds stricter and is worse
 * here: HTTP legitimately runs on any port — a self-hosted SearXNG, an
 * intranet wiki on 8081, a dev server on an ephemeral port — so an allow
 * list blocks real use while adding almost nothing, because the address
 * check already refuses the private ranges where the interesting services
 * actually live.
 *
 * What a port rule DOES buy is protection against protocol confusion: a
 * crafted HTTP request sent to SMTP or Redis can be read by that service as
 * its own command language. So the list is the set of ports where speaking
 * HTTP at them is never the intent — the same reasoning, and largely the
 * same numbers, as the fetch specification's "bad ports", plus the database
 * and cache ports that SSRF write-ups reach for first.
 */
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
  // Not in the browser list, but the classic SSRF destinations.
  3306, 5432, 6379, 9200, 11211, 27017,
]);

export type BlockReason =
  | "protocol"
  | "port"
  | "private-address"
  | "unresolvable"
  | "credentials";

export class UrlBlockedError extends Error {
  constructor(
    message: string,
    readonly reason: BlockReason,
    readonly code = "WEB_URL_BLOCKED",
  ) {
    super(message);
    this.name = "UrlBlockedError";
  }
}

/**
 * Classify an IPv4/IPv6 literal as private in the sense that matters here:
 * "reachable from this machine but not part of the public internet". That
 * covers loopback, RFC1918, CGNAT, link-local (which includes the cloud
 * metadata address 169.254.169.254), multicast, broadcast and the reserved
 * ranges, plus their IPv6 equivalents and IPv4-mapped forms.
 */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIPv4(address);
  if (family === 6) return isPrivateIPv6(address);
  // Not an IP literal at all: callers must resolve first. Treat as private
  // so an accidental hostname here fails closed rather than open.
  return true;
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isPrivateIPv6(address: string): boolean {
  const value = address.toLowerCase().split("%")[0] ?? "";
  // IPv4-mapped (::ffff:127.0.0.1) and IPv4-compatible forms delegate to the
  // v4 rules: the mapping is a spelling, not a different destination.
  const mapped = /^::(?:ffff:(?:0{1,4}:)?)?(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped?.[1]) return isPrivateIPv4(mapped[1]);
  const hextets = expandIPv6(value);
  if (!hextets) return true;
  const first = hextets[0]!;
  if (hextets.every((part) => part === 0)) return true; // unspecified
  if (hextets.slice(0, 7).every((part) => part === 0) && hextets[7] === 1) {
    return true; // loopback
  }
  // Both dotted and hexadecimal IPv4-mapped/compatible spellings reach the
  // same IPv4 socket. Checking only ::ffff:127.0.0.1 leaves
  // ::ffff:7f00:1 as a loopback bypass.
  if (
    hextets.slice(0, 5).every((part) => part === 0) &&
    (hextets[5] === 0 || hextets[5] === 0xffff)
  ) {
    const high = hextets[6]!;
    const low = hextets[7]!;
    return isPrivateIPv4(
      `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`,
    );
  }
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // deprecated site-local
  if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x2002) return true; // 6to4, wraps a v4 destination
  if (first === 0x2001 && hextets[1] === 0x0db8) return true; // documentation
  if (
    first === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets.slice(2, 6).every((part) => part === 0)
  ) {
    return true; // NAT64 well-known prefix
  }
  return false;
}

/** Expand a valid compressed IPv6 literal to eight numeric hextets. */
function expandIPv6(value: string): number[] | undefined {
  if (value.includes(".")) return undefined; // dotted mapped forms handled above
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] | undefined => {
    if (part === "") return [];
    const parsed = part.split(":").map((entry) => Number.parseInt(entry, 16));
    return parsed.some(
      (entry) => !Number.isInteger(entry) || entry < 0 || entry > 0xffff,
    )
      ? undefined
      : parsed;
  };
  const left = parse(halves[0] ?? "");
  const right = parse(halves[1] ?? "");
  if (!left || !right) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

export interface GuardOptions {
  /** Deliberately permit private/loopback destinations (config opt-in). */
  allowPrivateNetwork?: boolean;
  /** Injected resolver; tests use it instead of touching real DNS. */
  resolve?: (hostname: string) => Promise<string[]>;
}

/** A URL that passed static validation, with the addresses it resolved to. */
export interface VettedTarget {
  url: URL;
  addresses: string[];
}

/**
 * Static checks that need no network. Split out so the tool can reject an
 * obviously bad URL before spending a DNS round trip, and so tests can cover
 * this half without a resolver.
 */
export function checkUrlShape(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlBlockedError(`not a valid absolute URL: ${raw}`, "protocol");
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new UrlBlockedError(
      `scheme "${url.protocol}" is not allowed (http and https only)`,
      "protocol",
    );
  }
  // Credentials in a URL are either an accident or an attempt to make the
  // host authenticate somewhere on the model's behalf. Neither is wanted.
  if (url.username !== "" || url.password !== "") {
    throw new UrlBlockedError(
      "URLs carrying credentials are refused",
      "credentials",
    );
  }
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  if (BLOCKED_PORTS.has(port)) {
    throw new UrlBlockedError(
      `port ${port} belongs to a non-HTTP service and is refused`,
      "port",
    );
  }
  return url;
}

function defaultResolve(hostname: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      resolve((addresses as LookupAddress[]).map((entry) => entry.address));
    });
  });
}

/**
 * Full check: shape, then every address the hostname resolves to. EVERY
 * address must pass — a name that returns one public and one loopback answer
 * is rejected, because which one the stack picks is not ours to decide.
 */
export async function vetUrl(
  raw: string,
  options: GuardOptions = {},
): Promise<VettedTarget> {
  const url = checkUrlShape(raw);
  const literal = isIP(url.hostname.replace(/^\[|\]$/g, ""));
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (literal !== 0) {
    addresses = [hostname];
  } else {
    try {
      addresses = await (options.resolve ?? defaultResolve)(hostname);
    } catch (error) {
      throw new UrlBlockedError(
        `cannot resolve "${hostname}": ${error instanceof Error ? error.message : String(error)}`,
        "unresolvable",
      );
    }
    if (addresses.length === 0) {
      throw new UrlBlockedError(
        `"${hostname}" resolved to no addresses`,
        "unresolvable",
      );
    }
  }
  if (!options.allowPrivateNetwork) {
    const blocked = addresses.filter((address) => isPrivateAddress(address));
    if (blocked.length > 0) {
      throw new UrlBlockedError(
        `"${hostname}" resolves to a private or link-local address (${blocked.join(", ")}); ` +
          "set web.allowPrivateNetwork to reach intranet hosts deliberately",
        "private-address",
      );
    }
  }
  return { url, addresses };
}

/**
 * A `lookup` implementation for http.request/https.request that answers ONLY
 * with addresses already vetted for this exact request. The HTTP stack calls
 * it instead of the system resolver, so there is no second resolution to
 * poison: this is what makes the check in `vetUrl` binding rather than
 * advisory.
 */
export function pinnedLookup(
  addresses: readonly string[],
): (
  hostname: string,
  options: unknown,
  callback: (
    error: Error | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => void {
  return (_hostname, options, callback) => {
    const first = addresses[0];
    if (first === undefined) {
      callback(new Error("no vetted address for this request"), "", 0);
      return;
    }
    const family = isIP(first);
    const all = (options as { all?: boolean } | undefined)?.all === true;
    if (all) {
      callback(
        null,
        addresses.map((address) => ({ address, family: isIP(address) })),
      );
      return;
    }
    callback(null, first, family);
  };
}
