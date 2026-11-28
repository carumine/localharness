/**
 * Fetch against a REAL local HTTP server, following the scriptedServer
 * precedent: a fake that answers in-memory would prove the parsing works and
 * nothing about sockets, streams, redirects or a body that never ends —
 * which is where every interesting failure lives.
 *
 * The server binds to loopback, so every test passes allowPrivateNetwork to
 * reach it. The guard itself is exercised in guard.test.ts; here the subject
 * is transport behaviour under hostile responses.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeBody, fetchDocument, WebFetchError } from "../src/web/access/http.js";

let server: Server;
let base: string;
/** Connections the server cut before answering, reset by the tests that count. */
let resets = 0;

/** Modes are selected by path, so one server covers every scenario. */
beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    switch (url.pathname) {
      case "/ok":
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end("<html><head><title>Hi</title></head><body><p>Hello</p></body></html>");
        return;
      case "/json":
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
        return;
      case "/binary":
        response.writeHead(200, { "content-type": "image/png" });
        response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      case "/huge-declared": {
        // Declares ten gigabytes and then streams. A reader that trusts the
        // header (to preallocate, or to decide "too big" only afterwards)
        // either dies or reads forever; the cap has to come from the bytes.
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-length": "10000000000",
        });
        const pump = setInterval(() => response.write("x".repeat(8_192)), 1);
        response.on("close", () => clearInterval(pump));
        return;
      }
      case "/endless": {
        response.writeHead(200, { "content-type": "text/plain" });
        const timer = setInterval(() => response.write("x".repeat(4_096)), 1);
        response.on("close", () => clearInterval(timer));
        return;
      }
      case "/slow":
        response.writeHead(200, { "content-type": "text/plain" });
        setTimeout(() => response.end("late"), 5_000).unref();
        return;
      case "/silent":
        // Accepts the connection and never says a word, not even a status.
        setTimeout(() => response.destroy(), 5_000).unref();
        return;
      case "/reset-once":
        resets += 1;
        if (resets === 1) {
          request.socket.destroy();
          return;
        }
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("second time lucky");
        return;
      case "/reset-always":
        resets += 1;
        request.socket.destroy();
        return;
      case "/redirect-once":
        response.writeHead(302, { location: "/ok" });
        response.end();
        return;
      case "/redirect-loop":
        response.writeHead(302, { location: "/redirect-loop" });
        response.end();
        return;
      case "/redirect-metadata":
        // The laundering attack: a public URL that bounces to link-local.
        response.writeHead(302, { location: "http://169.254.169.254/latest/" });
        response.end();
        return;
      case "/redirect-to-file":
        response.writeHead(302, { location: "file:///etc/passwd" });
        response.end();
        return;
      case "/redirect-to-ssh":
        response.writeHead(302, { location: "http://example.com:22/" });
        response.end();
        return;
      case "/rate-limited":
        response.writeHead(429, { "retry-after": "42" });
        response.end("slow down");
        return;
      case "/boom":
        response.writeHead(500, { "content-type": "text/plain" });
        response.end("server error");
        return;
      case "/echo-headers":
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(request.headers));
        return;
      case "/redirect-to-echo":
        response.writeHead(302, { location: "/echo-headers" });
        response.end();
        return;
      case "/gzip":
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip",
        });
        response.end(gzipSync("<p>Compressed hello</p>"));
        return;
      case "/brotli":
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "br",
        });
        response.end(brotliCompressSync("Brotli hello"));
        return;
      case "/gzip-bomb":
        // Sixteen megabytes of zeros in about sixteen kilobytes on the wire.
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "gzip",
        });
        response.end(gzipSync(Buffer.alloc(16 * 1_048_576)));
        return;
      case "/gzip-broken":
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "gzip",
        });
        response.end("this is not gzip at all");
        return;
      case "/zstd":
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "zstd",
        });
        response.end("opaque");
        return;
      case "/latin1-header":
        response.writeHead(200, { "content-type": "text/html; charset=ISO-8859-1" });
        response.end(Buffer.from("<p>Città più bella</p>", "latin1"));
        return;
      case "/latin1-meta":
        response.writeHead(200, { "content-type": "text/html" });
        // 0xE9 is "é" in both charsets; 0x80 is the euro sign in windows-1252
        // only, so it tells the declared charset apart from plain Latin-1.
        response.end(
          Buffer.concat([
            Buffer.from(
              '<html><head><meta charset="windows-1252"></head><body>perch',
              "latin1",
            ),
            Buffer.from([0xe9, 0x20, 0x80]),
            Buffer.from("5</body></html>", "latin1"),
          ]),
        );
        return;
      case "/csv":
        response.writeHead(200, { "content-type": "text/csv" });
        response.end("a,b\n1,2\n");
        return;
      case "/feed":
        response.writeHead(200, { "content-type": "application/atom+xml" });
        response.end("<feed><title>F</title></feed>");
        return;
      default:
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("nope");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const limits = { maxBytes: 32_768, timeoutMs: 3_000, maxRedirects: 3 };
const options = { limits, allowPrivateNetwork: true };

describe("fetchDocument", () => {
  it("reads a normal HTML page and reports the final URL", async () => {
    const document = await fetchDocument(`${base}/ok`, options);
    expect(document.status).toBe(200);
    expect(document.body).toContain("Hello");
    expect(document.finalUrl).toBe(`${base}/ok`);
    expect(document.redirectChain).toEqual([]);
    expect(document.truncated).toBe(false);
  });

  it("reads JSON as text", async () => {
    const document = await fetchDocument(`${base}/json`, options);
    expect(JSON.parse(document.body)).toEqual({ ok: true });
  });

  it("refuses a binary content type instead of feeding bytes to the model", async () => {
    await expect(fetchDocument(`${base}/binary`, options)).rejects.toMatchObject({
      code: "WEB_UNSUPPORTED_TYPE",
    });
  });

  it("caps on the STREAM, not on the Content-Length the server declared", async () => {
    const document = await fetchDocument(`${base}/huge-declared`, options);
    expect(document.truncated).toBe(true);
    expect(document.bytesRead).toBe(limits.maxBytes);
  });

  it("stops a body that never ends", async () => {
    const document = await fetchDocument(`${base}/endless`, options);
    expect(document.truncated).toBe(true);
    expect(document.bytesRead).toBe(limits.maxBytes);
  });

  it("times out a response that never arrives", async () => {
    await expect(
      fetchDocument(`${base}/slow`, {
        ...options,
        limits: { ...limits, timeoutMs: 300 },
      }),
    ).rejects.toMatchObject({ code: "WEB_TIMEOUT" });
  });

  it("times out a server that never answers, within the budget it was given", async () => {
    // The budget is the caller's, by the clock: neither the five seconds the
    // shared connection pool would allow nor the operating system's patience.
    const started = Date.now();
    await expect(
      fetchDocument(`${base}/silent`, {
        ...options,
        limits: { ...limits, timeoutMs: 300 },
      }),
    ).rejects.toMatchObject({
      code: "WEB_TIMEOUT",
      message: "timed out after 300 ms",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("tries once more when the connection is cut before any answer", async () => {
    resets = 0;
    const document = await fetchDocument(`${base}/reset-once`, options);
    expect(document.body).toBe("second time lucky");
  });

  it("tries once more and no further", async () => {
    resets = 0;
    await expect(fetchDocument(`${base}/reset-always`, options)).rejects.toMatchObject({
      code: "WEB_REQUEST_FAILED",
    });
    expect(resets).toBe(2);
  });

  it("follows one redirect and records the chain", async () => {
    const document = await fetchDocument(`${base}/redirect-once`, options);
    expect(document.body).toContain("Hello");
    expect(document.finalUrl).toBe(`${base}/ok`);
    expect(document.redirectChain).toEqual([`${base}/ok`]);
  });

  it("gives up on a redirect loop", async () => {
    await expect(
      fetchDocument(`${base}/redirect-loop`, options),
    ).rejects.toMatchObject({ code: "WEB_TOO_MANY_REDIRECTS" });
  });

  // The laundering attack: hop 1 is allowed, hop 2 is not. Only a guard that
  // runs per hop catches it. These two targets are refused whatever
  // allowPrivateNetwork says, so they isolate "the guard ran on hop 2" from
  // "the address rule happened to be on".
  it("re-applies the guard at every hop: a redirect to file:// is blocked", async () => {
    await expect(
      fetchDocument(`${base}/redirect-to-file`, options),
    ).rejects.toThrow(/scheme/);
  });

  it("re-applies the guard at every hop: a redirect to port 22 is blocked", async () => {
    await expect(
      fetchDocument(`${base}/redirect-to-ssh`, options),
    ).rejects.toThrow(/port 22/);
  });

  it("blocks a redirect to cloud metadata under a default profile", async () => {
    await expect(
      fetchDocument("http://169.254.169.254/latest/", {
        limits,
        allowPrivateNetwork: false,
      }),
    ).rejects.toThrow(/private or link-local/);
  });

  it("surfaces rate limiting with the server's own Retry-After", async () => {
    const error = await fetchDocument(`${base}/rate-limited`, options).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(WebFetchError);
    expect(error).toMatchObject({
      code: "WEB_RATE_LIMITED",
      status: 429,
      retryAfterSeconds: 42,
    });
  });

  it("reports a 500 as a failure carrying the status", async () => {
    await expect(fetchDocument(`${base}/boom`, options)).rejects.toMatchObject({
      code: "WEB_HTTP_ERROR",
      status: 500,
    });
  });

  it("sends extra headers to the endpoint the caller named", async () => {
    const document = await fetchDocument(`${base}/echo-headers`, {
      ...options,
      headers: { "x-subscription-token": "secret-key" },
    });
    expect(JSON.parse(document.body)["x-subscription-token"]).toBe("secret-key");
  });

  it("does NOT forward those headers across a redirect", async () => {
    // A credential must not follow a hop the origin server chose, or a
    // redirect becomes a way to harvest the API key.
    const document = await fetchDocument(`${base}/redirect-to-echo`, {
      ...options,
      headers: { "x-subscription-token": "secret-key" },
    });
    expect(JSON.parse(document.body)["x-subscription-token"]).toBeUndefined();
  });

  it("honours cancellation", async () => {
    const controller = new AbortController();
    const pending = fetchDocument(`${base}/slow`, {
      ...options,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "WEB_CANCELLED" });
  });

  it("does not send an identity-revealing browser user agent by default", async () => {
    const document = await fetchDocument(`${base}/echo-headers`, options);
    expect(JSON.parse(document.body)["user-agent"]).toContain("LocalHarness");
  });

  it("asks for compression, and only for what it can inflate under the cap", async () => {
    const document = await fetchDocument(`${base}/echo-headers`, options);
    expect(JSON.parse(document.body)["accept-encoding"]).toBe("gzip, br");
  });
});

describe("fetchDocument compression", () => {
  it("inflates a gzip body", async () => {
    const document = await fetchDocument(`${base}/gzip`, options);
    expect(document.body).toBe("<p>Compressed hello</p>");
    expect(document.truncated).toBe(false);
  });

  it("inflates a brotli body", async () => {
    const document = await fetchDocument(`${base}/brotli`, options);
    expect(document.body).toBe("Brotli hello");
  });

  it("caps what a compressed body expands INTO, not what crossed the wire", async () => {
    // The wire carries a few kilobytes; a cap counted there would let them
    // become sixteen megabytes of memory.
    const document = await fetchDocument(`${base}/gzip-bomb`, options);
    expect(document.truncated).toBe(true);
    expect(document.bytesRead).toBe(limits.maxBytes);
    expect(document.body.length).toBe(limits.maxBytes);
  });

  it("reports a body that is not what its encoding claims", async () => {
    await expect(fetchDocument(`${base}/gzip-broken`, options)).rejects.toMatchObject({
      code: "WEB_REQUEST_FAILED",
      message: expect.stringMatching(/could not be decompressed/),
    });
  });

  it("refuses an encoding it never asked for instead of returning its bytes", async () => {
    await expect(fetchDocument(`${base}/zstd`, options)).rejects.toMatchObject({
      code: "WEB_UNSUPPORTED_TYPE",
    });
  });
});

describe("fetchDocument text", () => {
  it("decodes with the charset the header declares", async () => {
    // Read as UTF-8 these bytes do not fail: they become U+FFFD, and the
    // model quotes a page that never said that.
    const document = await fetchDocument(`${base}/latin1-header`, options);
    expect(document.body).toBe("<p>Città più bella</p>");
  });

  it("decodes with the charset the document declares when the header is silent", async () => {
    const document = await fetchDocument(`${base}/latin1-meta`, options);
    expect(document.body).toContain("perché €5");
  });

  it("accepts text that is not HTML, and structured types by their suffix", async () => {
    expect((await fetchDocument(`${base}/csv`, options)).body).toBe("a,b\n1,2\n");
    expect((await fetchDocument(`${base}/feed`, options)).contentType).toBe(
      "application/atom+xml",
    );
  });
});

describe("decodeBody", () => {
  it("lets a byte-order mark outrank the header", () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello", "utf16le")]);
    expect(decodeBody(utf16, "text/plain; charset=utf-8", "text/plain")).toBe("hello");
  });

  it("falls back to UTF-8 when the declared charset does not exist", () => {
    expect(decodeBody(Buffer.from("caffè"), "text/plain; charset=x-klingon", "text/plain")).toBe(
      "caffè",
    );
  });

  it("does not look for a declaration inside a document that is not markup", () => {
    const body = Buffer.from('{"note":"<meta charset=\\"utf-16le\\">"}');
    expect(decodeBody(body, "application/json", "application/json")).toContain("note");
  });
});
