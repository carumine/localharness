/**
 * The guard is the only thing standing between a model-chosen string and a
 * socket, so its tests are a table rather than a narrative: every address
 * class that has ever been used to smuggle an SSRF past a naive check gets
 * a row, including the spellings that exist for no other purpose (decimal
 * IPv4, IPv4-mapped IPv6, 6to4).
 *
 * No test here touches DNS or the network: the resolver is injected.
 */

import { describe, expect, it } from "vitest";
import {
  checkUrlShape,
  isPrivateAddress,
  pinnedLookup,
  UrlBlockedError,
  vetUrl,
} from "../src/web/access/guard.js";

const PRIVATE_ADDRESSES = [
  ["IPv4 loopback", "127.0.0.1"],
  ["IPv4 loopback, alternate host", "127.255.255.254"],
  ["this-network", "0.0.0.0"],
  ["RFC1918 10/8", "10.0.0.5"],
  ["RFC1918 172.16/12", "172.16.0.1"],
  ["RFC1918 172.31 upper bound", "172.31.255.255"],
  ["RFC1918 192.168/16", "192.168.1.1"],
  ["CGNAT 100.64/10", "100.64.0.1"],
  ["link-local", "169.254.1.1"],
  ["cloud metadata", "169.254.169.254"],
  ["IETF protocol assignments", "192.0.0.1"],
  ["TEST-NET-1", "192.0.2.1"],
  ["benchmarking", "198.18.0.1"],
  ["TEST-NET-2", "198.51.100.1"],
  ["TEST-NET-3", "203.0.113.1"],
  ["multicast", "224.0.0.1"],
  ["broadcast", "255.255.255.255"],
  ["IPv6 loopback", "::1"],
  ["IPv6 unspecified", "::"],
  ["IPv6 link-local", "fe80::1"],
  ["IPv6 link-local upper middle", "fea0::1"],
  ["IPv6 link-local upper bound", "febf::1"],
  ["IPv6 unique local", "fd00::1"],
  ["IPv6 unique local fc00::/7", "fc00::1"],
  ["IPv6 multicast", "ff02::1"],
  ["IPv4-mapped loopback", "::ffff:127.0.0.1"],
  ["IPv4-mapped loopback, hexadecimal", "::ffff:7f00:1"],
  ["IPv4-mapped metadata, hexadecimal", "::ffff:a9fe:a9fe"],
  ["IPv4-mapped metadata", "::ffff:169.254.169.254"],
  ["IPv6 documentation", "2001:db8::1"],
  ["6to4 wrapper", "2002:7f00:1::1"],
  ["NAT64", "64:ff9b::7f00:1"],
] as const;

const PUBLIC_ADDRESSES = [
  ["documentation range is routable enough", "93.184.216.34"],
  ["public IPv4", "1.1.1.1"],
  ["172.15 is NOT RFC1918", "172.15.0.1"],
  ["172.32 is NOT RFC1918", "172.32.0.1"],
  ["100.128 is above CGNAT", "100.128.0.1"],
  ["public IPv6", "2606:4700:4700::1111"],
] as const;

describe("isPrivateAddress", () => {
  for (const [label, address] of PRIVATE_ADDRESSES) {
    it(`blocks ${label} (${address})`, () => {
      expect(isPrivateAddress(address)).toBe(true);
    });
  }
  for (const [label, address] of PUBLIC_ADDRESSES) {
    it(`allows ${label} (${address})`, () => {
      expect(isPrivateAddress(address)).toBe(false);
    });
  }
  it("treats a non-IP string as private, so a missed resolution fails closed", () => {
    expect(isPrivateAddress("example.com")).toBe(true);
  });
});

describe("checkUrlShape", () => {
  it("accepts ordinary http and https URLs", () => {
    expect(checkUrlShape("https://example.com/a?b=c").hostname).toBe("example.com");
    expect(checkUrlShape("http://example.com:8080/x").port).toBe("8080");
  });

  for (const url of [
    "file:///etc/passwd",
    "ftp://example.com/x",
    "gopher://example.com/",
    "data:text/html,hi",
    "javascript:alert(1)",
  ]) {
    it(`refuses the scheme in ${url}`, () => {
      expect(() => checkUrlShape(url)).toThrow(UrlBlockedError);
    });
  }

  it("refuses credentials embedded in the URL", () => {
    expect(() => checkUrlShape("https://user:pass@example.com/")).toThrow(
      /credentials/,
    );
  });

  for (const port of [22, 25, 53, 3306, 5432, 6379, 11211, 9200, 27017]) {
    it(`refuses port ${port}, where speaking HTTP is protocol confusion`, () => {
      expect(() => checkUrlShape(`http://example.com:${port}/`)).toThrow(/port/);
    });
  }

  // 80 is asserted through the default-port form, because URL normalizes an
  // explicit :80 away and `.port` comes back empty.
  for (const port of [8080, 8443, 3000, 8888, 59_123]) {
    it(`allows port ${port}: HTTP legitimately runs anywhere`, () => {
      expect(checkUrlShape(`http://example.com:${port}/`).port).toBe(String(port));
    });
  }

  it("allows the default ports", () => {
    expect(checkUrlShape("http://example.com/").protocol).toBe("http:");
    expect(checkUrlShape("https://example.com/").protocol).toBe("https:");
  });

  it("refuses a string that is not a URL at all", () => {
    expect(() => checkUrlShape("not a url")).toThrow(UrlBlockedError);
  });
});

describe("vetUrl", () => {
  const resolving = (addresses: string[]) => async () => addresses;

  it("passes a hostname that resolves to a public address", async () => {
    const target = await vetUrl("https://example.com/x", {
      resolve: resolving(["93.184.216.34"]),
    });
    expect(target.addresses).toEqual(["93.184.216.34"]);
  });

  it("blocks a hostname that resolves to loopback (the localtest.me trick)", async () => {
    await expect(
      vetUrl("https://localtest.me/x", { resolve: resolving(["127.0.0.1"]) }),
    ).rejects.toThrow(/private or link-local/);
  });

  it("blocks when ANY answer is private, not only when all of them are", async () => {
    // Which address the stack picks is not ours to decide, so a mixed answer
    // is treated as the dangerous one.
    await expect(
      vetUrl("https://mixed.example/x", {
        resolve: resolving(["93.184.216.34", "127.0.0.1"]),
      }),
    ).rejects.toThrow(/private or link-local/);
  });

  it("blocks a literal metadata IP without consulting DNS", async () => {
    await expect(
      vetUrl("http://169.254.169.254/latest/meta-data/", {
        resolve: async () => {
          throw new Error("resolver must not be called for a literal");
        },
      }),
    ).rejects.toThrow(/private or link-local/);
  });

  it("allows private destinations only when explicitly opted in", async () => {
    const target = await vetUrl("http://127.0.0.1:8888/search", {
      allowPrivateNetwork: true,
    });
    expect(target.addresses).toEqual(["127.0.0.1"]);
  });

  it("reports an unresolvable name as blocked rather than crashing", async () => {
    await expect(
      vetUrl("https://nope.invalid/", {
        resolve: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toThrow(/cannot resolve/);
  });

  it("treats an empty answer as unresolvable", async () => {
    await expect(
      vetUrl("https://empty.example/", { resolve: resolving([]) }),
    ).rejects.toThrow(/no addresses/);
  });
});

describe("pinnedLookup", () => {
  it("answers with the vetted address instead of resolving again", () => {
    const lookup = pinnedLookup(["93.184.216.34"]);
    let seen: unknown;
    lookup("example.com", {}, (_error, address, family) => {
      seen = { address, family };
    });
    expect(seen).toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("honours the all:true form the agent may use", () => {
    const lookup = pinnedLookup(["93.184.216.34", "1.1.1.1"]);
    let seen: unknown;
    lookup("example.com", { all: true }, (_error, address) => {
      seen = address;
    });
    expect(seen).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "1.1.1.1", family: 4 },
    ]);
  });

  it("errors rather than falling back when there is no vetted address", () => {
    const lookup = pinnedLookup([]);
    let error: Error | null = null;
    lookup("example.com", {}, (err) => {
      error = err;
    });
    expect(error).toBeInstanceOf(Error);
  });
});
