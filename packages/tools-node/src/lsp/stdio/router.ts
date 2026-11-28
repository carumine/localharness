/**
 * Extension-based routing over several configured language servers, itself
 * an LspBridge: file-anchored operations go to the server claiming the
 * file's extension; workspace-symbol queries fan out to every server and
 * merge bounded. A file no configured server claims fails typed
 * (LSP_NO_SERVER) instead of returning an empty result that would read as
 * "symbol not found".
 */

import { extname } from "node:path";
import type {
  LspBridge,
  LspListResult,
  LspOperation,
  LspOperationDataMap,
  LspOperationFailure,
  LspOperationSuccess,
  LspSymbol,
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

  async execute<O extends LspOperation>(
    operation: O,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationSuccess<O> | LspOperationFailure<O>> {
    if (operation === "get_workspace_symbols") {
      return this.mergedWorkspaceSymbols(operation, args, signal);
    }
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

  /**
   * Fan out and merge. Per-server failures do not sink the whole query —
   * partial evidence with an honest providerState beats an all-or-nothing
   * error — but if EVERY server fails, the merged failure says so.
   */
  private async mergedWorkspaceSymbols<O extends LspOperation>(
    operation: O,
    args: LspToolArguments,
    signal?: AbortSignal,
  ): Promise<LspOperationSuccess<O> | LspOperationFailure<O>> {
    const limit = Math.min(Math.max(args.max_results ?? 50, 1), 200);
    const results = await Promise.all(
      this.servers.map((server) =>
        server.bridge.execute("get_workspace_symbols", args, signal),
      ),
    );
    const successes = results.filter(
      (result): result is LspOperationSuccess<"get_workspace_symbols"> =>
        result.success,
    );
    if (successes.length === 0) {
      const detail = results
        .map((result, index) =>
          result.success
            ? ""
            : `${this.servers[index]!.name}: ${result.error.code}`,
        )
        .filter((entry) => entry !== "")
        .join("; ");
      return {
        success: false,
        operation,
        error: {
          code: "LSP_ALL_SERVERS_FAILED",
          message: `every configured LSP server failed the query (${detail})`,
        },
      };
    }
    const items: LspSymbol[] = [];
    let total = 0;
    let omittedExternal = 0;
    let truncated = false;
    let anyAvailable = false;
    for (const result of successes) {
      items.push(...result.data.items);
      total += result.data.total;
      omittedExternal += result.data.omittedExternal;
      truncated = truncated || result.data.truncated;
      anyAvailable = anyAvailable || result.data.providerState === "available";
    }
    const merged: LspListResult<LspSymbol> = {
      items: items.slice(0, limit),
      total,
      omittedExternal,
      truncated: truncated || items.length > limit,
      providerState: anyAvailable ? "available" : "unknown",
    };
    return {
      success: true,
      operation,
      data: merged as LspOperationDataMap[O],
    };
  }
}
