/**
 * Scripted LSP server for diagnostics and doctor tests. It speaks real
 * Content-Length framing over stdio and is spawned with process.execPath.
 * It declares navigation capabilities for doctor compatibility, but only
 * implements diagnostics. argv[2] is the workspace root; argv[3] selects
 * normal, push, silent, slow-init, die-once or die-init behavior (die-init
 * cannot start until start-ok.flag exists in the root). A file named busy.ts
 * is answered after a while.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export const SCRIPTED_LSP_SERVER_SOURCE = String.raw`"use strict";
const path = require("node:path");
const root = process.argv[2] || process.cwd();
const mode = process.argv[3] || "normal";
const log = process.argv[4];
const pull = mode !== "push" && mode !== "silent";
function record(event, details = {}) {
  if (!log) return;
  require("node:fs").appendFileSync(log, JSON.stringify({ event, pid: process.pid, cwd: process.cwd(), ...details }) + "\n");
}
record("spawn");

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
const warning = () => ({
  message: "scripted warning",
  severity: 2,
  range: range(0, 0, 0, 5),
  source: "scripted-lsp",
  code: "W001",
});

function handle(msg) {
  const { id, method, params } = msg;
  if (typeof method !== "string") return;
  if (method === "initialize") {
    record("initialize", { rootUri: params.rootUri });
    if (mode === "die-init" && !require("node:fs").existsSync(path.join(root, "start-ok.flag"))) process.exit(3);
    const respond = () => send({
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
          ...(pull ? { diagnosticProvider: {} } : {}),
        },
        serverInfo: { name: "scripted-lsp", version: "1.0.0" },
      },
    });
    if (mode === "slow-init") setTimeout(respond, 300);
    else respond();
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
    if (mode !== "silent") {
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: params.textDocument.uri, diagnostics: [warning()] },
      });
    }
    return;
  }
  if (method === "textDocument/diagnostic") {
    if (mode === "die-once") {
      const fs = require("node:fs");
      const flag = path.join(root, "die-once.flag");
      if (!fs.existsSync(flag)) {
        fs.writeFileSync(flag, "died");
        process.exit(9);
      }
    }
    const respond = () => send({
      jsonrpc: "2.0",
      id,
      result: { kind: "full", items: [warning()] },
    });
    if (params.textDocument.uri.endsWith("slow.ts")) setTimeout(respond, 5000);
    else if (params.textDocument.uri.endsWith("busy.ts")) setTimeout(respond, 400);
    else respond();
    return;
  }
  if (method === "shutdown") {
    record("shutdown");
    send({ jsonrpc: "2.0", id, result: null });
    return;
  }
  if (method === "exit") {
    record("exit");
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
