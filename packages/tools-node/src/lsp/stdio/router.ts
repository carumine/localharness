/**
 * Extension-based routing over several configured language servers, itself
 * an LspBridge. Diagnostics go to the server claiming the file's extension;
 * a file no configured server claims fails typed (LSP_NO_SERVER).
 */

import { extname } from "node:path";
import type {
  LspBridge,
  LspOperation,
  LspOperationResult,
  LspToolArguments,
} from "@localharness/lsp-bridge";

export interface RoutedLspServer {
  name: string;
  /** Extensions with leading dot, lowercase (".ts", ".tsx"). */
  extensions: readonly string[];
  bridge: LspBridge;
}

export class LspRouterBridge implements LspBridge {
  constructor(private readonly servers: readonly RoutedLspServer[]) {}

  async execute(
    operation: LspOperation,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationResult> {
    const extension = extname(args.file ?? "").toLowerCase();
    const server = this.servers.find((candidate) =>
      candidate.extensions.includes(extension),
    );
    if (!server) {
      return {
        success: false,
        operation,
        error: {
          code: "LSP_NO_SERVER",
          message:
            `no configured LSP server handles "${extension || "(no extension)"}" files; ` +
            `configured: ${this.servers
              .map((candidate) => `${candidate.name} (${candidate.extensions.join(" ")})`)
              .join(", ")}`,
        },
      };
    }
    return server.bridge.execute(operation, args, signal);
  }
}
