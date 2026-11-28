/**
 * Scripted MCP server used by tests across the monorepo (the mock-bridge
 * precedent: test doubles live in the package that owns the contract). The
 * source is a self-contained CommonJS script; tests write it to a temp
 * directory and spawn it with process.execPath, so the client is exercised
 * against a REAL child process and real pipes, not an in-memory fake.
 *
 * Behavior modes (argv[2], default "normal"):
 *   normal          full handshake, two tools/list pages, working tools
 *   silent-init     never answers initialize (handshake timeout path)
 *   garbage         writes a non-JSON line to stdout (framing failure path)
 *   die-after-init  exits with code 3 right after the initialized notification
 *   server-request  sends a sampling request to the client after initialize
 *   bad-protocol    answers initialize with an unsupported protocol version
 *   string-ids      echoes every response id as a string (non-conformant)
 *   cursor-loop     tools/list repeats the same nextCursor forever
 *   die-on-call     exits with code 9 on every tools/call, before answering
 *   die-once        like die-on-call the FIRST run only: it drops a
 *                   "die-once.flag" marker in cwd, and a relaunch that finds
 *                   the marker behaves normally (supervisor recovery tests)
 *
 * Resources (every mode): mem://notes/alpha (text), mem://notes/binary
 * (blob-only, renders as a placeholder); any other uri errors (-32002).
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export const SCRIPTED_MCP_SERVER_SOURCE = String.raw`"use strict";
// Scripted MCP stdio server for LocalHarness tests. See scriptedServer.ts.
const readline = require("node:readline");
const mode = process.argv[2] || "normal";
const rl = readline.createInterface({ input: process.stdin });
function send(message) {
  if (mode === "string-ids" && typeof message.id === "number") {
    message = Object.assign({}, message, { id: String(message.id) });
  }
  process.stdout.write(JSON.stringify(message) + "\n");
}
if (mode === "garbage") {
  process.stdout.write("this line is not JSON\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};
  // Responses to server-initiated requests carry no method: ignore them.
  if (typeof method !== "string") return;
  if (method === "initialize") {
    if (mode === "silent-init") return;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion:
          mode === "bad-protocol" ? "1999-01-01" : params.protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "scripted-fixture", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized") {
    if (mode === "die-after-init") process.exit(3);
    if (mode === "server-request") {
      send({ jsonrpc: "2.0", id: 9001, method: "sampling/createMessage", params: {} });
    }
    return;
  }
  if (method === "tools/list") {
    if (!params.cursor) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "echo_text",
              description: "Echo the provided text back.",
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
            {
              name: "always_fails",
              description: "Always reports a tool-level failure.",
              inputSchema: { type: "object", properties: {} },
            },
          ],
          nextCursor: "page-2",
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "slow_wait",
              description: "Waits the given milliseconds before answering.",
              inputSchema: {
                type: "object",
                properties: { ms: { type: "number" } },
              },
            },
            {
              name: "big_output",
              description: "Returns a text block of the requested size.",
              inputSchema: {
                type: "object",
                properties: { chars: { type: "number" } },
              },
            },
          ],
          ...(mode === "cursor-loop" ? { nextCursor: "page-2" } : {}),
        },
      });
    }
    return;
  }
  if (method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        resources: [
          {
            uri: "mem://notes/alpha",
            name: "alpha",
            description: "fixture text resource",
            mimeType: "text/plain",
          },
          { uri: "mem://notes/binary", name: "blob" },
        ],
      },
    });
    return;
  }
  if (method === "resources/read") {
    const uri = String(params.uri);
    if (uri === "mem://notes/alpha") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "text/plain", text: "alpha resource text" }],
        },
      });
    } else if (uri === "mem://notes/binary") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            { uri, mimeType: "application/octet-stream", blob: "AAAA" },
          ],
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: "resource not found: " + uri },
      });
    }
    return;
  }
  if (method === "tools/call") {
    if (mode === "die-on-call") process.exit(9);
    if (mode === "die-once") {
      const fs = require("node:fs");
      const flag = require("node:path").join(process.cwd(), "die-once.flag");
      if (!fs.existsSync(flag)) {
        fs.writeFileSync(flag, "died");
        process.exit(9);
      }
    }
    const name = params.name;
    const args = params.arguments || {};
    // A progress notification with an unrequested token; clients drop it.
    send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: "t", progress: 1 },
    });
    // And one correlated to the caller's token, when the caller sent one.
    const meta = params._meta || {};
    if (typeof meta.progressToken === "string") {
      send({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken: meta.progressToken,
          progress: 1,
          total: 2,
          message: "halfway",
        },
      });
    }
    if (name === "echo_text") {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "echo: " + String(args.text) }] },
      });
    } else if (name === "always_fails") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "fixture failure: deliberate" }],
          isError: true,
        },
      });
    } else if (name === "slow_wait") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "waited" }] },
        });
      }, Number(args.ms) || 0);
    } else if (name === "big_output") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "x".repeat(Number(args.chars) || 0) }],
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "unknown tool " + String(name) },
      });
    }
    return;
  }
  if (id !== undefined && id !== null) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "method not found: " + method },
    });
  }
});
// Exit when the client closes stdin: the polite stdio shutdown signal.
rl.on("close", () => process.exit(0));
`;

/**
 * Write the scripted server into a directory and return its path, ready for
 * `spawn(process.execPath, [path, mode])`.
 */
export async function writeScriptedServer(directory: string): Promise<string> {
  const path = join(directory, "scripted-mcp-server.cjs");
  await writeFile(path, SCRIPTED_MCP_SERVER_SOURCE, "utf8");
  return path;
}
