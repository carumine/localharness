/**
 * Web search with nothing to set up.
 *
 * The first version of this file talked to a search service the user had to
 * run or pay for, and name in the profile. That kept the choice of provider in
 * the user's hands, and it kept search switched off on every machine that had
 * no such service — which was every machine. A tool nobody can turn on
 * protects nothing.
 *
 * So the engines are built in: the plain-HTML result pages that search sites
 * serve to browsers without JavaScript, read through the same guarded
 * transport as any other page. No account, no key, no endpoint, no process to
 * keep alive. What it costs is said in the open: the query goes to the engine
 * named in every result, these pages are rate limited and their markup can
 * change, so there is more than one engine and a failure says which one
 * failed and why.
 *
 * An engine returns METADATA ONLY: title, url, snippet. It never returns page
 * bodies, and the tool never fetches them on the model's behalf. The split is
 * what makes a citation checkable: `web_search` says a URL claims something,
 * `web_fetch` goes and gets it under the same guard as any other URL, and the
 * transcript shows both steps happening.
 */

import {
  classTokens,
  decodeEntities,
  readAttribute,
  scanMarkup,
} from "./extract.js";
import { fetchDocument, WebFetchError } from "./http.js";
import type { GuardOptions } from "./guard.js";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchRequest {
  query: string;
  maxResults: number;
  signal?: AbortSignal;
}

export interface SearchEngine {
  /** Name recorded in the transcript, so a result's origin is auditable. */
  readonly name: string;
  search(request: SearchRequest): Promise<SearchResult[]>;
}

/** Bounds applied to whatever an engine returns, before the model sees it. */
const MAX_TITLE_CHARS = 300;
const MAX_SNIPPET_CHARS = 800;
const MAX_URL_CHARS = 2_048;

export function boundResult(raw: {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
}): SearchResult | undefined {
  if (typeof raw.url !== "string" || raw.url.length > MAX_URL_CHARS) return undefined;
  // A result whose URL the guard would refuse is dropped here rather than
  // offered to the model as something it could ask to fetch.
  let parsed: URL;
  try {
    parsed = new URL(raw.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const title = typeof raw.title === "string" ? raw.title.slice(0, MAX_TITLE_CHARS) : "";
  const snippet =
    typeof raw.snippet === "string" ? raw.snippet.slice(0, MAX_SNIPPET_CHARS) : "";
  return { title: title.trim(), url: parsed.toString(), snippet: snippet.trim() };
}

/** A result as a page spelled it, before bounding. */
interface ScrapedResult {
  url: string | undefined;
  title: string;
  snippet: string;
}

function tidy(text: string): string {
  return decodeEntities(text).replace(/\s+/g, " ").trim();
}

function bounded(scraped: ScrapedResult[], maxResults: number): SearchResult[] {
  const seen = new Set<string>();
  const results: SearchResult[] = [];
  for (const entry of scraped) {
    const result = boundResult({
      url: entry.url,
      title: tidy(entry.title),
      snippet: tidy(entry.snippet),
    });
    // The same page listed twice is one result, not two.
    if (result === undefined || seen.has(result.url)) continue;
    seen.add(result.url);
    results.push(result);
    if (results.length >= maxResults) break;
  }
  return results;
}

/**
 * DuckDuckGo wraps every result in its own redirect (`/l/?uddg=<target>`).
 * The target is unwrapped here so the model is handed the page's address and
 * a later fetch does not tell the engine which result was read. A link that
 * stays on the engine's own site is an advertisement or navigation.
 */
function duckDuckGoTarget(href: string | undefined): string | undefined {
  if (!href) return undefined;
  let url: URL;
  try {
    url = new URL(href, "https://duckduckgo.com");
  } catch {
    return undefined;
  }
  if (!url.hostname.endsWith("duckduckgo.com")) return url.toString();
  const target = url.pathname === "/l/" ? url.searchParams.get("uddg") : null;
  if (!target) return undefined;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  return url.hostname.endsWith("duckduckgo.com") ? undefined : url.toString();
}

/** Read the result list out of DuckDuckGo's no-JavaScript result page. */
export function parseDuckDuckGoHtml(html: string): ScrapedResult[] {
  const results: ScrapedResult[] = [];
  let current: ScrapedResult | undefined;
  let capture: "title" | "snippet" | undefined;
  scanMarkup(html, {
    open(name, attributes) {
      if (name !== "a") return;
      const classes = classTokens(attributes);
      if (classes.includes("result__a")) {
        current = {
          url: duckDuckGoTarget(readAttribute(attributes, "href")),
          title: "",
          snippet: "",
        };
        results.push(current);
        capture = "title";
      } else if (classes.includes("result__snippet") && current) {
        capture = "snippet";
      }
    },
    close(name) {
      if (name === "a") capture = undefined;
    },
    text(value) {
      if (capture && current) current[capture] += value;
    },
    raw() {},
  });
  return results;
}

const BRAVE_TITLE_CLASSES = ["title", "search-snippet-title", "snippet-title"];
const BRAVE_SNIPPET_CLASSES = ["generic-snippet", "snippet-description", "snippet-content"];

/**
 * Read the result list out of Brave Search's result page.
 *
 * The page is rendered by a framework whose class names carry build hashes,
 * so only the attributes that describe MEANING are relied on: a result is the
 * element marked `data-type="web"`, its address is the first absolute link
 * inside it, and the title and snippet are the elements named for that.
 */
export function parseBraveHtml(html: string): ScrapedResult[] {
  const results: ScrapedResult[] = [];
  let current: ScrapedResult | undefined;
  let capture: { field: "title" | "snippet"; name: string; depth: number } | undefined;
  scanMarkup(html, {
    open(name, attributes) {
      if (capture && name === capture.name) capture.depth += 1;
      if (
        attributes.includes("data-type") &&
        readAttribute(attributes, "data-type") === "web"
      ) {
        current = { url: undefined, title: "", snippet: "" };
        results.push(current);
        capture = undefined;
        return;
      }
      if (!current) return;
      if (name === "a" && current.url === undefined) {
        const href = readAttribute(attributes, "href");
        if (href && /^https?:\/\//i.test(href)) current.url = href;
        return;
      }
      if (capture) return;
      const classes = classTokens(attributes);
      if (current.title === "" && classes.some((token) => BRAVE_TITLE_CLASSES.includes(token))) {
        capture = { field: "title", name, depth: 1 };
      } else if (
        current.snippet === "" &&
        classes.some((token) => BRAVE_SNIPPET_CLASSES.includes(token))
      ) {
        capture = { field: "snippet", name, depth: 1 };
      }
    },
    close(name) {
      if (capture && name === capture.name) {
        capture.depth -= 1;
        if (capture.depth === 0) capture = undefined;
      }
    },
    text(value) {
      if (capture && current) current[capture.field] += value;
    },
    raw() {},
  });
  return results;
}

export interface SearchEngineOptions extends GuardOptions {
  /** Where the result page lives. Tests point it at a local server. */
  endpoint?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

async function resultPage(
  url: URL,
  options: SearchEngineOptions,
  request: SearchRequest,
): Promise<{ status: number; body: string }> {
  return fetchDocument(url.toString(), {
    limits: {
      maxBytes: options.maxBytes ?? 2_097_152,
      // Short on purpose: a slow engine should give way to the next one
      // while there is still time to ask it.
      timeoutMs: options.timeoutMs ?? 10_000,
      maxRedirects: 2,
    },
    ...(options.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
    ...(options.resolve ? { resolve: options.resolve } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
  });
}

export class DuckDuckGoEngine implements SearchEngine {
  readonly name = "duckduckgo";

  constructor(private readonly options: SearchEngineOptions = {}) {}

  async search(request: SearchRequest): Promise<SearchResult[]> {
    const url = new URL(this.options.endpoint ?? "https://html.duckduckgo.com/html/");
    url.searchParams.set("q", request.query);
    const page = await resultPage(url, this.options, request);
    // Not an error status, and not an answer either: 202 is the page that
    // asks a browser to prove itself after too many requests from an address.
    if (page.status === 202) {
      throw new WebFetchError(
        "DuckDuckGo is rate limiting this address (HTTP 202)",
        "WEB_RATE_LIMITED",
        202,
      );
    }
    return bounded(parseDuckDuckGoHtml(page.body), request.maxResults);
  }
}

export class BraveEngine implements SearchEngine {
  readonly name = "brave";

  constructor(private readonly options: SearchEngineOptions = {}) {}

  async search(request: SearchRequest): Promise<SearchResult[]> {
    const url = new URL(this.options.endpoint ?? "https://search.brave.com/search");
    url.searchParams.set("q", request.query);
    url.searchParams.set("source", "web");
    const page = await resultPage(url, this.options, request);
    return bounded(parseBraveHtml(page.body), request.maxResults);
  }
}

/** The engines every host gets, in the order they are asked. */
export function defaultSearchEngines(options: SearchEngineOptions = {}): SearchEngine[] {
  return [new DuckDuckGoEngine(options), new BraveEngine(options)];
}

/** Why an engine that was asked did not supply the results. */
export interface SearchAttempt {
  engine: string;
  /** "no results", or the failure in the engine's own words. */
  outcome: string;
  failed: boolean;
}

export interface SearchOutcome {
  /** The engine whose results these are; undefined when none had any. */
  engine: string | undefined;
  results: SearchResult[];
  /** Engines asked before the one that answered, and what became of them. */
  attempts: SearchAttempt[];
}

/** How long a rate-limited engine is left alone when it does not say. */
const DEFAULT_REST_MS = 10 * 60_000;
const MAX_REST_MS = 30 * 60_000;
/** The least time between two requests to the same engine. */
const MIN_INTERVAL_MS = 1_500;

/**
 * Asks the engines in order until one has results.
 *
 * An engine that said "too many requests" is moved to the back for a while
 * rather than asked again at once: repeating the request is what keeps the
 * limit in force, and every later search would pay that round trip first.
 */
export class SearchRotation {
  private readonly restingUntil = new Map<string, number>();
  private readonly lastAsked = new Map<string, number>();
  private readonly now: () => number;
  private readonly pause: (ms: number) => Promise<void>;
  private readonly minIntervalMs: number;

  constructor(
    private readonly engines: readonly SearchEngine[],
    options: {
      now?: () => number;
      /** Injected in tests so pacing costs no real time. */
      pause?: (ms: number) => Promise<void>;
      minIntervalMs?: number;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.pause =
      options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_MS;
  }

  /**
   * A model asks for five searches in one breath; an engine reads five
   * requests in one second as a robot and stops answering for minutes.
   * Spacing them costs a second and keeps the engine.
   */
  private async pace(engine: SearchEngine): Promise<void> {
    const last = this.lastAsked.get(engine.name);
    if (last !== undefined) {
      const wait = last + this.minIntervalMs - this.now();
      if (wait > 0) await this.pause(wait);
    }
    this.lastAsked.set(engine.name, this.now());
  }

  async search(request: SearchRequest): Promise<SearchOutcome> {
    const time = this.now();
    const resting = (engine: SearchEngine) =>
      (this.restingUntil.get(engine.name) ?? 0) > time;
    const order = [
      ...this.engines.filter((engine) => !resting(engine)),
      ...this.engines.filter(resting),
    ];
    const attempts: SearchAttempt[] = [];
    for (const engine of order) {
      if (request.signal?.aborted) throw new WebFetchError("cancelled", "WEB_CANCELLED");
      await this.pace(engine);
      if (request.signal?.aborted) throw new WebFetchError("cancelled", "WEB_CANCELLED");
      try {
        const results = await engine.search(request);
        this.restingUntil.delete(engine.name);
        if (results.length > 0) return { engine: engine.name, results, attempts };
        attempts.push({ engine: engine.name, outcome: "no results", failed: false });
      } catch (error) {
        if (request.signal?.aborted) throw error;
        if (error instanceof WebFetchError && error.code === "WEB_RATE_LIMITED") {
          const rest =
            error.retryAfterSeconds === undefined
              ? DEFAULT_REST_MS
              : Math.min(error.retryAfterSeconds * 1_000, MAX_REST_MS);
          this.restingUntil.set(engine.name, this.now() + rest);
        }
        attempts.push({
          engine: engine.name,
          outcome: error instanceof Error ? error.message : String(error),
          failed: true,
        });
      }
    }
    if (attempts.length > 0 && attempts.every((attempt) => attempt.failed)) {
      throw new WebFetchError(
        `no search engine answered (${describeAttempts(attempts)})`,
        "WEB_SEARCH_UNAVAILABLE",
      );
    }
    return { engine: undefined, results: [], attempts };
  }
}

export function describeAttempts(attempts: readonly SearchAttempt[]): string {
  return attempts.map((attempt) => `${attempt.engine}: ${attempt.outcome}`).join("; ");
}
