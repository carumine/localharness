/**
 * Scripted LSP server for tests (the scripted-MCP precedent): a
 * self-contained CommonJS script speaking real Content-Length framing over
 * stdio, spawned with process.execPath so the client is exercised against
 * real pipes. argv[2] is the workspace root it builds file URIs from.
 *
 * Behavior highlights:
 *   - initialize: declares definition/references/hover/documentSymbol/
 *     workspaceSymbol; NO implementationProvider (capability-gap path) and
 *     NO diagnosticProvider (push path).
 *   - didOpen: publishes one warning diagnostic for the opened file.
 *   - definition: one in-workspace LocationLink plus one outside the root
 *     (omittedExternal path).
 *   - references on a file named "slow.ts": answers after 5 s (timeout path).
 *   - workspace/symbol with query "explode": JSON-RPC error (-32603).
 *   - after initialized: sends a workspace/configuration request to the
 *     client (server-initiated request path).
 *   - argv[3] mode "die-once": exits with code 9 on the first definition
 *     request, dropping a "die-once.flag" marker in the workspace; a
 *     relaunch that finds the marker behaves normally (supervisor tests).
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export const SCRIPTED_LSP_SERVER_SOURCE = String.raw`"use strict";
// Scripted LSP stdio server for LocalHarness tests. See scriptedServer.ts.
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const root = process.argv[2] || process.cwd();
const mode = process.argv[3] || "normal";
const uriOf = (p) => pathToFileURL(path.resolve(root, p)).toString();

let buffer = Buffer.alloc(0);
let expected = -1;
function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\r\n\r\n");
  process.stdout.write(body);
}
const range = (l1, c1, l2, c2) => ({
  start: { line: l1, character: c1 },
  end: { line: l2, character: c2 },
});

function handle(msg) {
  const { id, method, params } = msg;
  if (typeof method !== "string") return; // response to our own request
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
        },
        serverInfo: { name: "scripted-lsp", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "initialized") {
    send({
      jsonrpc: "2.0",
      id: 7001,
      method: "workspace/configuration",
      params: { items: [{ section: "anything" }] },
    });
    return;
  }
  if (method === "textDocument/didOpen") {
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri: params.textDocument.uri,
        diagnostics: [
          {
            message: "scripted warning",
            severity: 2,
            range: range(0, 0, 0, 5),
            source: "scripted-lsp",
            code: "W001",
          },
        ],
      },
    });
    return;
  }
  if (method === "textDocument/definition") {
    if (mode === "die-once") {
      const fs = require("node:fs");
      const flag = path.join(root, "die-once.flag");
      if (!fs.existsSync(flag)) {
        fs.writeFileSync(flag, "died");
        process.exit(9);
      }
    }
    send({
      jsonrpc: "2.0",
      id,
      result: [
        {
          targetUri: uriOf("lib/target.ts"),
          targetRange: range(3, 0, 5, 1),
          targetSelectionRange: range(3, 9, 3, 15),
        },
        { targetUri: uriOf("../outside/escape.ts"), targetRange: range(0, 0, 0, 1) },
      ],
    });
    return;
  }
  if (method === "textDocument/references") {
    const uri = params.textDocument.uri;
    const respond = () =>
      send({
        jsonrpc: "2.0",
        id,
        result: [
          { uri: uriOf("main.ts"), range: range(1, 2, 1, 8) },
          { uri: uriOf("lib/target.ts"), range: range(9, 0, 9, 6) },
        ],
      });
    if (uri.endsWith("slow.ts")) setTimeout(respond, 5000);
    else respond();
    return;
  }
  if (method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        contents: { kind: "markdown", value: "**greet** — scripted docs" },
        range: range(1, 2, 1, 8),
      },
    });
    return;
  }
  if (method === "textDocument/documentSymbol") {
    send({
      jsonrpc: "2.0",
      id,
      result: [
        {
          name: "Greeter",
          kind: 5,
          range: range(0, 0, 10, 1),
          selectionRange: range(0, 6, 0, 13),
          children: [
            {
              name: "greet",
              detail: "(name: string) => string",
              kind: 6,
              range: range(2, 2, 4, 3),
              selectionRange: range(2, 2, 2, 7),
            },
          ],
        },
      ],
    });
    return;
  }
  if (method === "workspace/symbol") {
    if (params.query === "explode") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: "scripted internal error" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: [
        {
          name: "Greeter",
          kind: 5,
          containerName: "greeter",
          location: { uri: uriOf("main.ts"), range: range(0, 6, 0, 13) },
        },
      ],
    });
    return;
  }
  if (method === "shutdown") {
    send({ jsonrpc: "2.0", id, result: null });
    return;
  }
  if (method === "exit") {
    process.exit(0);
  }
  if (id !== undefined && id !== null) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "method not found: " + method },
    });
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    if (expected === -1) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /content-length:\s*(\d+)/i.exec(header);
      buffer = buffer.subarray(headerEnd + 4);
      if (!match) continue;
      expected = Number(match[1]);
    }
    if (buffer.length < expected) return;
    const body = buffer.subarray(0, expected).toString("utf8");
    buffer = buffer.subarray(expected);
    expected = -1;
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      continue;
    }
    handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

/** Write the scripted LSP server into a directory and return its path. */
export async function writeScriptedLspServer(directory: string): Promise<string> {
  const path = join(directory, "scripted-lsp-server.cjs");
  await writeFile(path, SCRIPTED_LSP_SERVER_SOURCE, "utf8");
  return path;
}
