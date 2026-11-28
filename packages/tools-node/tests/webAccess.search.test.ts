/**
 * The built-in search engines against pages recorded from them, and against a
 * local server that answers the way they do when they will not: the rate-limit
 * page, an empty result list, a page whose markup no longer matches.
 *
 * Recorded pages rather than live calls: the suite must pass on a machine with
 * no network and must not depend on anyone's uptime. The fixtures are the
 * engines' own markup cut down to three results, so a parser that only works
 * on tidy HTML fails here first.
 */

import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebFetchError } from "../src/web/access/http.js";
import {
  boundResult,
  BraveEngine,
  DuckDuckGoEngine,
  parseBraveHtml,
  parseDuckDuckGoHtml,
  SearchRotation,
  type SearchEngine,
  type SearchResult,
} from "../src/web/access/search.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/web/${name}`, import.meta.url), "utf8");

const DUCKDUCKGO_PAGE = fixture("duckduckgo.html");
const BRAVE_PAGE = fixture("brave.html");

let server: Server;
let base: string;
const queries: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    queries.push(`${url.pathname}?${url.searchParams.toString()}`);
    const html = (status: number, body: string) => {
      response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      response.end(body);
    };
    switch (url.pathname) {
      case "/ddg":
        return html(200, DUCKDUCKGO_PAGE);
      case "/ddg-limited":
        // What the engine really sends after too many requests: not an error
        // status, and a page with no results in it.
        return html(202, "<html><body><form id='challenge-form'></form></body></html>");
      case "/brave":
        return html(200, BRAVE_PAGE);
      case "/brave-limited":
        response.writeHead(429, { "retry-after": "120" });
        response.end();
        return;
      case "/empty":
        return html(200, "<html><body><div class='no-results'>No results.</div></body></html>");
      default:
        response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const local = (path: string) => ({ endpoint: `${base}${path}`, allowPrivateNetwork: true });

describe("parseDuckDuckGoHtml", () => {
  it("reads title, target and snippet out of a recorded page", () => {
    const results = parseDuckDuckGoHtml(DUCKDUCKGO_PAGE);
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({
      url: "https://nodejs.org/api/zlib.html",
      title: "Zlib | Node.js v26.10.0 Documentation",
    });
    expect(results[0]!.snippet).toContain("compression functionality");
  });

  it("unwraps the engine's redirect, so the model is handed the page itself", () => {
    for (const result of parseDuckDuckGoHtml(DUCKDUCKGO_PAGE)) {
      expect(result.url).not.toContain("duckduckgo.com");
    }
  });

  it("gives no address to a link that stays on the engine's own site", () => {
    const [advert] = parseDuckDuckGoHtml(
      '<a class="result__a" href="//duckduckgo.com/y.js?ad_domain=shop.example&amp;x=1">Buy now</a>',
    );
    expect(advert?.url).toBeUndefined();
  });

  it("finds nothing in a page that is not a result list", () => {
    expect(parseDuckDuckGoHtml("<html><body><p>Hello</p></body></html>")).toEqual([]);
  });
});

describe("parseBraveHtml", () => {
  it("reads title, address and snippet out of a recorded page", () => {
    const results = parseBraveHtml(BRAVE_PAGE);
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({
      url: "https://nodejs.org/api/zlib.html",
      title: "Zlib | Node.js v26.10.0 Documentation",
    });
    expect(results[0]!.snippet).toContain("compression functionality");
    expect(results[1]!.url).toBe("https://www.w3schools.com/nodejs/nodejs_zlib.asp");
  });

  it("does not depend on the build hashes in the class names", () => {
    const rehashed = BRAVE_PAGE.replace(/svelte-[a-z0-9]+/g, "svelte-zzzzzz");
    expect(parseBraveHtml(rehashed)).toEqual(parseBraveHtml(BRAVE_PAGE));
  });
});

describe("DuckDuckGoEngine", () => {
  it("sends the query and returns bounded results", async () => {
    const engine = new DuckDuckGoEngine(local("/ddg"));
    const results = await engine.search({ query: "node zlib brotli", maxResults: 5 });
    expect(queries.at(-1)).toBe("/ddg?q=node+zlib+brotli");
    expect(results.map((entry) => entry.url)).toContain("https://nodejs.org/api/zlib.html");
    for (const entry of results) {
      expect(entry.title).not.toMatch(/[<>]|&amp;/);
      expect(entry.snippet).not.toMatch(/<\/?b>/);
    }
  });

  it("honours maxResults", async () => {
    const engine = new DuckDuckGoEngine(local("/ddg"));
    expect(await engine.search({ query: "q", maxResults: 1 })).toHaveLength(1);
  });

  it("reads the 202 challenge page as rate limiting, not as an empty answer", async () => {
    // Read as "no results", this page would have the model conclude that
    // nothing exists on a topic the engine simply declined to search.
    const engine = new DuckDuckGoEngine(local("/ddg-limited"));
    await expect(engine.search({ query: "q", maxResults: 3 })).rejects.toMatchObject({
      code: "WEB_RATE_LIMITED",
    });
  });

  it("names itself for the transcript", () => {
    expect(new DuckDuckGoEngine().name).toBe("duckduckgo");
  });
});

describe("BraveEngine", () => {
  it("sends the query and returns bounded results", async () => {
    const engine = new BraveEngine(local("/brave"));
    const results = await engine.search({ query: "node zlib brotli", maxResults: 2 });
    expect(queries.at(-1)).toBe("/brave?q=node+zlib+brotli&source=web");
    expect(results).toHaveLength(2);
    expect(results[0]!.url).toBe("https://nodejs.org/api/zlib.html");
  });

  it("surfaces rate limiting with the engine's own Retry-After", async () => {
    const engine = new BraveEngine(local("/brave-limited"));
    await expect(engine.search({ query: "q", maxResults: 3 })).rejects.toMatchObject({
      code: "WEB_RATE_LIMITED",
      retryAfterSeconds: 120,
    });
  });
});

/** An engine scripted per call, recording how often it was asked. */
class ScriptedEngine implements SearchEngine {
  calls = 0;
  constructor(
    readonly name: string,
    private readonly answer: () => SearchResult[] | Error,
  ) {}
  async search(): Promise<SearchResult[]> {
    this.calls += 1;
    const answer = this.answer();
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

const hit: SearchResult = { title: "T", url: "https://example.com/", snippet: "s" };
const limited = (retryAfter?: number) =>
  new WebFetchError("rate limited", "WEB_RATE_LIMITED", 429, retryAfter);
const request = { query: "q", maxResults: 5 };

describe("SearchRotation", () => {
  it("answers from the first engine and never asks the second", async () => {
    const first = new ScriptedEngine("first", () => [hit]);
    const second = new ScriptedEngine("second", () => [hit]);
    const outcome = await new SearchRotation([first, second]).search(request);
    expect(outcome).toMatchObject({ engine: "first", attempts: [] });
    expect(second.calls).toBe(0);
  });

  it("falls back when the first engine fails, and says why", async () => {
    const first = new ScriptedEngine("first", () => limited());
    const second = new ScriptedEngine("second", () => [hit]);
    const outcome = await new SearchRotation([first, second]).search(request);
    expect(outcome.engine).toBe("second");
    expect(outcome.attempts).toEqual([
      { engine: "first", outcome: "rate limited", failed: true },
    ]);
  });

  it("falls back when the first engine has nothing", async () => {
    const first = new ScriptedEngine("first", () => []);
    const second = new ScriptedEngine("second", () => [hit]);
    const outcome = await new SearchRotation([first, second]).search(request);
    expect(outcome.engine).toBe("second");
    expect(outcome.attempts[0]).toMatchObject({ outcome: "no results", failed: false });
  });

  it("leaves a rate-limited engine alone until its rest is over", async () => {
    let now = 1_000_000;
    let firstIsLimited = true;
    const first = new ScriptedEngine("first", () => (firstIsLimited ? limited(60) : [hit]));
    const second = new ScriptedEngine("second", () => [hit]);
    const rotation = new SearchRotation([first, second], {
      now: () => now,
      pause: async () => {},
    });

    await rotation.search(request);
    expect(first.calls).toBe(1);

    // Still resting: the second engine answers and the first is not asked.
    now += 30_000;
    expect((await rotation.search(request)).engine).toBe("second");
    expect(first.calls).toBe(1);

    // Rest over: it is asked first again.
    now += 31_000;
    firstIsLimited = false;
    expect((await rotation.search(request)).engine).toBe("first");
    expect(first.calls).toBe(2);
  });

  it("spaces two requests to the same engine instead of firing them together", async () => {
    let now = 5_000;
    const pauses: number[] = [];
    const engine = new ScriptedEngine("only", () => [hit]);
    const rotation = new SearchRotation([engine], {
      now: () => now,
      pause: async (ms) => {
        pauses.push(ms);
        now += ms;
      },
    });
    await rotation.search(request);
    now += 400;
    await rotation.search(request);
    now += 10_000;
    await rotation.search(request);
    // Only the second came too soon, and it waited what was missing.
    expect(pauses).toEqual([1_100]);
  });

  it("still asks a resting engine when it is the only one left", async () => {
    const answers: Array<SearchResult[] | Error> = [limited(600), [hit]];
    const only = new ScriptedEngine("only", () => answers.shift() ?? []);
    const rotation = new SearchRotation([only], {
      now: () => 1_000_000,
      pause: async () => {},
    });
    await expect(rotation.search(request)).rejects.toMatchObject({
      code: "WEB_SEARCH_UNAVAILABLE",
    });
    expect((await rotation.search(request)).engine).toBe("only");
  });

  it("reports no results as an answer when the engines replied", async () => {
    const outcome = await new SearchRotation([
      new ScriptedEngine("first", () => []),
      new ScriptedEngine("second", () => []),
    ]).search(request);
    expect(outcome).toMatchObject({ engine: undefined, results: [] });
    expect(outcome.attempts).toHaveLength(2);
  });

  it("fails, naming every engine, when none of them replied", async () => {
    const rotation = new SearchRotation([
      new ScriptedEngine("first", () => limited()),
      new ScriptedEngine("second", () => new Error("socket hang up")),
    ]);
    await expect(rotation.search(request)).rejects.toMatchObject({
      code: "WEB_SEARCH_UNAVAILABLE",
      message: expect.stringMatching(/first: rate limited; second: socket hang up/),
    });
  });

  it("does not report a mix of empty and failed as a failure", async () => {
    // One engine answered, with nothing: that is "no results", and blaming
    // the network for it would be the wrong lesson.
    const outcome = await new SearchRotation([
      new ScriptedEngine("first", () => limited()),
      new ScriptedEngine("second", () => []),
    ]).search(request);
    expect(outcome.engine).toBeUndefined();
  });

  it("stops asking once the turn was cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const first = new ScriptedEngine("first", () => [hit]);
    await expect(
      new SearchRotation([first]).search({ ...request, signal: controller.signal }),
    ).rejects.toMatchObject({ code: "WEB_CANCELLED" });
    expect(first.calls).toBe(0);
  });

  it("answers from the real engines end to end", async () => {
    const rotation = new SearchRotation([
      new DuckDuckGoEngine(local("/ddg-limited")),
      new BraveEngine(local("/brave")),
    ]);
    const outcome = await rotation.search({ query: "node zlib brotli", maxResults: 3 });
    expect(outcome.engine).toBe("brave");
    expect(outcome.attempts[0]).toMatchObject({ engine: "duckduckgo", failed: true });
    expect(outcome.results).toHaveLength(3);
  });

  it("treats an engine that answers with an empty list as having none", async () => {
    const rotation = new SearchRotation([new DuckDuckGoEngine(local("/empty"))]);
    expect((await rotation.search(request)).engine).toBeUndefined();
  });
});

describe("boundResult", () => {
  it("truncates over-long fields", () => {
    const result = boundResult({
      url: "https://example.com/",
      title: "t".repeat(1_000),
      snippet: "s".repeat(5_000),
    });
    expect(result?.title.length).toBe(300);
    expect(result?.snippet.length).toBe(800);
  });

  it("drops a non-string or non-http URL", () => {
    // Offering the model a javascript: or file: URL invites it to try
    // fetching one; the filter happens before the model ever sees them.
    expect(boundResult({ url: 42 })).toBeUndefined();
    expect(boundResult({ url: "ftp://example.com" })).toBeUndefined();
    expect(boundResult({ url: "javascript:alert(1)" })).toBeUndefined();
    expect(boundResult({ url: "file:///etc/passwd" })).toBeUndefined();
    expect(boundResult({ url: "not a url" })).toBeUndefined();
  });
});
