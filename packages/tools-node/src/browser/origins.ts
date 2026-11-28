/**
 * The allowed origins of a browser session, enforced by the host in two layers.
 *
 * 1. At launch, `--host-resolver-rules` maps every host name to nothing except
 *    localhost and the allowed hosts: sub-resources, WebSockets, service
 *    workers and new tabs all resolve names, and all of them are covered.
 * 2. Per target, the Fetch domain fails every request whose origin is not
 *    allowed. That covers literal IP addresses, which may not go through the
 *    resolver, and gives the report its list of blocked requests.
 *
 * A navigation to `file:`, `chrome:`, `data:` or `javascript:` is refused before
 * the browser is touched: those are not origins a profile can name.
 */

import { LOOPBACK_ORIGIN } from "@localharness/core";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True for the names and addresses that mean "this machine". */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

/** Schemes the browser may load that are not network origins. */
const LOCAL_SCHEMES = new Set(["data:", "blob:", "about:"]);

export class OriginGuard {
  private readonly loopback: boolean;
  private readonly origins: ReadonlySet<string>;

  constructor(readonly allowed: readonly string[]) {
    this.loopback = allowed.includes(LOOPBACK_ORIGIN);
    this.origins = new Set(allowed.filter((entry) => entry !== LOOPBACK_ORIGIN));
  }

  /**
   * May the browser reach this URL? ws(s) is read as http(s) on the same host;
   * data:, blob: and about: carry no network origin and are allowed as
   * sub-resources (a navigation to them is refused by `navigationRefusal`).
   */
  isAllowed(url: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (LOCAL_SCHEMES.has(parsed.protocol)) return true;
    const protocol =
      parsed.protocol === "ws:" ? "http:" : parsed.protocol === "wss:" ? "https:" : parsed.protocol;
    if (protocol !== "http:" && protocol !== "https:") return false;
    if (this.loopback && isLoopbackHost(parsed.hostname)) return true;
    const origin = `${protocol}//${parsed.host}`;
    return this.origins.has(origin);
  }

  /** Why `browser_open` refuses this URL, or undefined when it may open it. */
  navigationRefusal(url: string): string | undefined {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return `not an absolute URL: ${url}`;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `only http(s) pages can be opened, not ${parsed.protocol}`;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return "a URL with credentials is refused: log in through the page with browser_type secret=…";
    }
    return this.isAllowed(url)
      ? undefined
      : `${parsed.origin} is not an allowed origin of this profile (allowed: ${this.describe()}); add it to browser.allowedOrigins`;
  }

  /** The allowed origins in words, for tool descriptions and refusals. */
  describe(): string {
    return this.allowed
      .map((entry) => (entry === LOOPBACK_ORIGIN ? "localhost/127.0.0.1/[::1] on any port" : entry))
      .join(", ");
  }

  /**
   * The value of `--host-resolver-rules`: every name maps to nothing, except
   * localhost (with loopback) and the allowed hosts.
   */
  resolverRules(): string {
    // Chromium applies MAP * to literal IPs too (measured with Edge on Windows: 127.0.0.1 failed with
    // ERR_NAME_NOT_RESOLVED), so the loopback addresses and any allowed literal IP must be excluded by name.
    const hosts = new Set<string>(this.loopback ? ["localhost", "127.0.0.1", "[::1]"] : []);
    for (const origin of this.origins) hosts.add(new URL(origin).hostname);
    return ["MAP * ~NOTFOUND", ...[...hosts].map((host) => `EXCLUDE ${host}`)].join(", ");
  }

  /** The hosts whose certificate errors may be ignored (`ignoreHttpsErrors`). */
  httpsOrigins(): string[] {
    return [...this.origins].filter((origin) => origin.startsWith("https:"));
  }
}
