/**
 * A deterministic OpenAI-compatible server, for tests that must cross a real
 * socket.
 *
 * Every LocalHarness host talks to a model over HTTP, and until now no test made
 * that crossing: the suite substitutes a `GenerateFn` and stops one layer above
 * the transport. What that skips is exactly what breaks in the field — SSE
 * framing, tool-call fragments split across chunks, a stream aborted mid-token,
 * an endpoint that answers 500 instead of a delta. So this server speaks the
 * wire protocol `@localharness/provider-llamacpp` expects and nothing else.
 *
 * It is scripted, not simulated. A scenario declares the turns the model will
 * "produce", in order; the server hands them out one per `POST
 * /v1/chat/completions` and records every request it received. No sampling, no
 * randomness, no clock-dependent behaviour: the same script produces the same
 * bytes on every run and on every machine. When the script runs out the server
 * answers 500 rather than inventing a turn, because a host that made one more
 * call than the scenario expected is a finding, not a detail to paper over.
 *
 * Plain ESM on purpose: vitest imports it, the Extension Host E2E spawns it as
 * a child process (`main.mjs`), and an operator can start it by hand. A build
 * step in between would be one more thing to keep in sync.
 */

import { createServer } from "node:http";

/**
 * @typedef {object} ScriptedToolCall
 * @property {string} name Tool name, as the host registered it.
 * @property {unknown} [arguments] Arguments object, JSON-encoded by the server.
 * @property {string} [rawArguments] Verbatim argument string; wins over
 *   `arguments` and is how a malformed call is scripted.
 * @property {string} [id] Call id; defaults to `call_<index>`.
 * @property {number} [splitAfter] Split the argument string into fragments of
 *   this many characters, to exercise multi-chunk assembly.
 */

/**
 * @typedef {object} ScriptedTurn
 * @property {string} [name] Label for failure messages only.
 * @property {string|string[]} [text] Assistant content, streamed as deltas.
 * @property {string|string[]} [reasoning] Reasoning content, streamed first.
 * @property {ScriptedToolCall[]} [toolCalls]
 * @property {string} [finishReason] Defaults to `tool_calls` when the turn
 *   carries calls, `stop` otherwise.
 * @property {number} [status] Answer with this HTTP status instead of a stream.
 * @property {string} [body] Error body for `status`.
 * @property {boolean} [hang] Stream a keep-alive comment forever: the turn ends
 *   only when the client aborts. This is how Stop and cancellation are tested.
 * @property {number} [delayMs] Wait before the first chunk.
 * @property {number} [chunkDelayMs] Wait between chunks.
 * @property {object} [usage] Verbatim `usage` object for the final chunk.
 */

/**
 * @typedef {object} RecordedRequest
 * @property {string} method
 * @property {string} path
 * @property {any} [body]
 * @property {boolean} [aborted] The client hung up before the stream ended.
 */

/**
 * @typedef {object} FakeProviderOptions
 * @property {ScriptedTurn[]} [turns] The script, consumed in order.
 * @property {boolean} [repeatLast] Keep answering with the last turn instead of
 *   failing once the script is exhausted.
 * @property {string} [model] Model id reported by /v1/models.
 * @property {number} [contextSize] n_ctx reported by /props.
 * @property {boolean} [supportsImages] Vision reported by /props and /v1/models.
 * @property {boolean} [props] Serve /props at all. A remote OpenAI-compatible
 *   catalog does not, and the host must cope with that.
 * @property {string} [apiKey] Require this bearer token; 401 without it.
 * @property {string} [host] Bind address; loopback by default.
 * @property {number} [port] 0 (the default) means an ephemeral port.
 * @property {(request: RecordedRequest) => void} [onRequest] Called as each
 *   request is recorded, for a caller that has to react rather than assert —
 *   the Extension Host E2E watches for the first probe from another process.
 */

/**
 * @typedef {object} FakeProvider
 * @property {number} port
 * @property {string} baseUrl Server root, e.g. http://127.0.0.1:51234
 * @property {string} apiBase OpenAI-compatible base, e.g. <baseUrl>/v1
 * @property {RecordedRequest[]} requests Every request, in arrival order.
 * @property {() => RecordedRequest[]} chatRequests Only the chat completions.
 * @property {() => number} remaining Scripted turns not yet handed out.
 * @property {(turns: ScriptedTurn[]) => void} rescript Replace the script.
 * @property {() => Promise<void>} close
 */

const JSON_HEADERS = { "content-type": "application/json" };

/**
 * Start one scripted endpoint on an ephemeral port.
 *
 * @param {FakeProviderOptions} [options]
 * @returns {Promise<FakeProvider>}
 */
export async function startFakeProvider(options = {}) {
  const {
    turns = [],
    repeatLast = false,
    model = "fake-model",
    contextSize = 32_768,
    supportsImages = false,
    props = true,
    apiKey,
    host = "127.0.0.1",
    port = 0,
    onRequest,
  } = options;

  /** @type {ScriptedTurn[]} */
  let script = [...turns];
  let nextTurn = 0;
  /** @type {RecordedRequest[]} */
  const requests = [];

  /** Keep the request and tell whoever is watching, in that order. */
  const record = (entry) => {
    requests.push(entry);
    onRequest?.(entry);
    return entry;
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (!response.headersSent) {
        response.writeHead(500, JSON_HEADERS);
      }
      response.end(JSON.stringify({ error: String(error) }));
    });
  });

  /**
   * @param {import("node:http").IncomingMessage} request
   * @param {import("node:http").ServerResponse} response
   */
  async function handle(request, response) {
    const url = new URL(request.url ?? "/", `http://${host}`);
    const path = url.pathname;

    if (apiKey !== undefined) {
      const authorization = request.headers.authorization;
      if (authorization !== `Bearer ${apiKey}`) {
        record({ method: request.method ?? "GET", path });
        response.writeHead(401, JSON_HEADERS);
        response.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
    }

    if (request.method === "GET" && path === "/v1/models") {
      record({ method: "GET", path });
      response.writeHead(200, JSON_HEADERS);
      response.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: model,
              object: "model",
              architecture: {
                input_modalities: supportsImages ? ["text", "image"] : ["text"],
              },
            },
          ],
          models: [
            {
              name: model,
              capabilities: supportsImages ? ["completion", "multimodal"] : ["completion"],
            },
          ],
        }),
      );
      return;
    }

    if (request.method === "GET" && path === "/props") {
      record({ method: "GET", path });
      if (!props) {
        response.writeHead(404, JSON_HEADERS);
        response.end(JSON.stringify({ error: "not found" }));
        return;
      }
      response.writeHead(200, JSON_HEADERS);
      response.end(
        JSON.stringify({
          default_generation_settings: { n_ctx: contextSize },
          modalities: { vision: supportsImages },
          chat_template_caps: { supports_tools: true, supports_tool_calls: true },
          build_info: "fake-provider/1",
          chat_template: "{{ fake }}",
        }),
      );
      return;
    }

    if (request.method === "GET" && path === "/health") {
      record({ method: "GET", path });
      response.writeHead(200, JSON_HEADERS);
      response.end(JSON.stringify({ status: "ok" }));
      return;
    }

    if (request.method === "POST" && path === "/v1/chat/completions") {
      const body = await readJson(request);
      const entry = /** @type {RecordedRequest} */ ({ method: "POST", path, body });
      record(entry);
      await streamTurn(request, response, entry);
      return;
    }

    record({ method: request.method ?? "GET", path });
    response.writeHead(404, JSON_HEADERS);
    response.end(JSON.stringify({ error: "not found" }));
  }

  /**
   * @param {import("node:http").IncomingMessage} request
   * @param {import("node:http").ServerResponse} response
   * @param {RecordedRequest} record
   */
  async function streamTurn(request, response, record) {
    const turn = takeTurn();
    if (turn === undefined) {
      response.writeHead(500, JSON_HEADERS);
      response.end(
        JSON.stringify({
          error: {
            message: `fake-provider: script exhausted after ${script.length} turn(s)`,
          },
        }),
      );
      return;
    }

    if (turn.status !== undefined) {
      response.writeHead(turn.status, JSON_HEADERS);
      response.end(turn.body ?? JSON.stringify({ error: { message: "fake failure" } }));
      return;
    }

    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    let clientGone = false;
    const markGone = () => {
      clientGone = true;
      record.aborted = true;
    };
    // The response's own close event is the one that fires when the connection
    // is torn down early — a cancelled generation, in the only form the server
    // can observe it. Watching the request instead misses it: that stream has
    // already ended, because the request body was read before the first token.
    response.on("close", () => {
      if (!response.writableEnded) markGone();
    });
    response.on("error", markGone);
    request.on("error", markGone);

    /** @param {object} chunk */
    const send = (chunk) => {
      if (clientGone) return false;
      return response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    if (turn.delayMs) await sleep(turn.delayMs);

    for (const piece of asChunks(turn.reasoning)) {
      if (clientGone) break;
      send(frame({ reasoning_content: piece }));
      if (turn.chunkDelayMs) await sleep(turn.chunkDelayMs);
    }
    for (const piece of asChunks(turn.text)) {
      if (clientGone) break;
      send(frame({ content: piece }));
      if (turn.chunkDelayMs) await sleep(turn.chunkDelayMs);
    }
    for (const [index, call] of (turn.toolCalls ?? []).entries()) {
      if (clientGone) break;
      const args =
        call.rawArguments ?? JSON.stringify(call.arguments ?? {});
      const fragments = call.splitAfter
        ? splitEvery(args, call.splitAfter)
        : [args];
      // The name and id ride the first fragment, exactly as llama-server sends
      // them; later fragments carry arguments only.
      send(
        frame({
          tool_calls: [
            {
              index,
              id: call.id ?? `call_${index}`,
              type: "function",
              function: { name: call.name, arguments: fragments[0] ?? "" },
            },
          ],
        }),
      );
      for (const fragment of fragments.slice(1)) {
        if (turn.chunkDelayMs) await sleep(turn.chunkDelayMs);
        if (clientGone) break;
        send(
          frame({
            tool_calls: [{ index, function: { arguments: fragment } }],
          }),
        );
      }
    }

    if (turn.hang) {
      // A generation that never finishes on its own. Keep-alive comments are
      // not SSE data, so the client sees a live but silent stream — the state
      // Stop and cancellation have to interrupt.
      while (!clientGone && !response.writableEnded && !response.destroyed) {
        response.write(": keep-alive\n\n");
        await sleep(25);
      }
      if (!response.destroyed) response.end();
      return;
    }

    if (clientGone) return;
    const finishReason =
      turn.finishReason ?? (turn.toolCalls?.length ? "tool_calls" : "stop");
    send({
      id: "fake",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: turn.usage ?? {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
      },
      timings: {
        prompt_n: 100,
        prompt_ms: 10,
        predicted_n: 20,
        predicted_ms: 20,
      },
    });
    if (!clientGone) response.write("data: [DONE]\n\n");
    response.end();
  }

  /** @param {object} delta */
  function frame(delta) {
    return {
      id: "fake",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
    };
  }

  function takeTurn() {
    if (nextTurn < script.length) return script[nextTurn++];
    if (repeatLast && script.length > 0) return script[script.length - 1];
    return undefined;
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(undefined));
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://${host}:${boundPort}`;

  return {
    port: boundPort,
    baseUrl,
    apiBase: `${baseUrl}/v1`,
    requests,
    chatRequests: () => requests.filter((entry) => entry.path === "/v1/chat/completions"),
    remaining: () => Math.max(script.length - nextTurn, 0),
    rescript: (next) => {
      script = [...next];
      nextTurn = 0;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve(undefined));
      }),
  };
}

/** @param {import("node:http").IncomingMessage} request */
async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return { unparsed: text };
  }
}

/** @param {string|string[]|undefined} value */
function asChunks(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value.filter((piece) => piece !== "") : value === "" ? [] : [value];
}

/**
 * @param {string} text
 * @param {number} size
 */
function splitEvery(text, size) {
  const parts = [];
  for (let index = 0; index < text.length; index += size) {
    parts.push(text.slice(index, index + size));
  }
  return parts.length > 0 ? parts : [""];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
