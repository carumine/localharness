/**
 * The private consultation's transport, against a fake fetch: the SDK builds
 * the request, nothing reaches the network.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { ConsultIntegrityError, createConsultTransport, sha256Hex } from "../src/consult.js";

const body = JSON.stringify({
  model: "claude-opus-5-5",
  max_tokens: 1000,
  system: "fixed",
  messages: [{ role: "user", content: "## Problem\nabstract\n\n## Question\nwhich?" }],
});

interface Captured {
  url: string;
  body: string;
  headers: Headers;
}

function fakeFetch(captured: Captured[], status = 200): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    captured.push({ url: String(input), body: String(init?.body), headers: new Headers(init?.headers) });
    const payload =
      status === 200
        ? {
            id: "msg_test",
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "Advice <IDENT_1>." }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 12, output_tokens: 4 },
          }
        : { type: "error", error: { type: "overloaded_error", message: "overloaded" } };
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("createConsultTransport", () => {
  it("sends the approved bytes once, with the key and without platform headers", async () => {
    const captured: Captured[] = [];
    const send = createConsultTransport({ apiKey: () => "test-key-not-real", fetch: fakeFetch(captured) });
    const result = await send({ body, sha256: sha256Hex(body), timeoutMs: 30_000 });
    expect(result).toMatchObject({ text: "Advice <IDENT_1>.", stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 4 } });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(captured[0]!.body).toBe(body);
    expect(sha256Hex(captured[0]!.body)).toBe(sha256Hex(body));
    // The SDK sends the key as a bearer credential; the value comes from consult.apiKeyEnv only.
    expect(captured[0]!.headers.get("authorization") ?? captured[0]!.headers.get("x-api-key")).toMatch(/test-key-not-real$/);
    expect([...captured[0]!.headers.keys()].filter((name) => name.startsWith("x-stainless"))).toEqual([]);
  });

  it("refuses a body whose hash is not the approved one, before any byte leaves", async () => {
    const captured: Captured[] = [];
    const send = createConsultTransport({ apiKey: () => "k", fetch: fakeFetch(captured) });
    await expect(send({ body, sha256: sha256Hex(`${body} `), timeoutMs: 30_000 })).rejects.toThrow(/not the one the user approved/);
    expect(captured).toHaveLength(0);
    expect(new ConsultIntegrityError("x").code).toBe("CONSULT_INTEGRITY");
  });

  it("does not retry a failed request", async () => {
    const captured: Captured[] = [];
    const send = createConsultTransport({ apiKey: () => "k", fetch: fakeFetch(captured, 529) });
    await expect(send({ body, sha256: sha256Hex(body), timeoutMs: 30_000 })).rejects.toThrow();
    expect(captured).toHaveLength(1);
  });

  it("sends nothing without a key", async () => {
    const captured: Captured[] = [];
    const send = createConsultTransport({ apiKey: () => undefined, fetch: fakeFetch(captured) });
    await expect(send({ body, sha256: sha256Hex(body), timeoutMs: 30_000 })).rejects.toThrow(/not set/);
    expect(captured).toHaveLength(0);
  });

  it("uses the gateway of consult.baseUrl", async () => {
    const captured: Captured[] = [];
    const send = createConsultTransport({ apiKey: () => "k", baseUrl: "https://gateway.example", fetch: fakeFetch(captured) });
    await send({ body, sha256: sha256Hex(body), timeoutMs: 30_000 });
    expect(captured[0]!.url).toBe("https://gateway.example/v1/messages");
  });

  it("does not follow a redirect: the approved bytes go to the previewed endpoint only", async () => {
    // Two loopback servers: A answers 307 towards B.
    let hitsB = 0;
    const listen = (server: Server) =>
      new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
    const b = createServer((request, response) => {
      hitsB += 1;
      request.resume();
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const portB = await listen(b);
    const a = createServer((request, response) => {
      request.resume();
      response.writeHead(307, { location: `http://127.0.0.1:${portB}/v1/messages` }).end();
    });
    const portA = await listen(a);
    try {
      const send = createConsultTransport({ apiKey: () => "k", baseUrl: `http://127.0.0.1:${portA}` });
      await expect(send({ body, sha256: sha256Hex(body), timeoutMs: 30_000 })).rejects.toThrow();
      expect(hitsB).toBe(0);
    } finally {
      a.close();
      b.close();
    }
  });
});
