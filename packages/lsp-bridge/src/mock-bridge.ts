import type {
  LspBridge,
  LspOperation,
  LspOperationFailure,
  LspOperationSuccess,
  LspRenameArguments,
  LspRenameResult,
  LspToolArguments,
} from "./types.js";

/**
 * What a test handler may fabricate: the WIDE (non-correlated) shapes, so
 * tests can pair any operation with any payload, including invalid ones.
 */
type MockResult =
  | LspOperationSuccess<LspOperation>
  | LspOperationFailure<LspOperation>;

/** Deterministic bridge for adapter and orchestrator contract tests. */
export class MockLspBridge implements LspBridge {
  constructor(
    private readonly handler?: (
      operation: LspOperation,
      args: LspToolArguments,
    ) => MockResult | Promise<MockResult>,
    private readonly renameHandler?: (
      args: LspRenameArguments,
    ) => LspRenameResult | Promise<LspRenameResult>,
  ) {}

  async execute<O extends LspOperation>(
    operation: O,
    args: LspToolArguments,
  ): Promise<LspOperationSuccess<O> | LspOperationFailure<O>> {
    // Tests intentionally fabricate results (including malformed ones), so
    // the handler's wide union is asserted into the caller's operation type.
    if (this.handler) {
      return (await this.handler(operation, args)) as
        | LspOperationSuccess<O>
        | LspOperationFailure<O>;
    }
    // An empty item list satisfies every operation's data shape.
    return {
      success: true,
      operation,
      data: {
        items: [],
        total: 0,
        omittedExternal: 0,
        truncated: false,
      },
    } as LspOperationSuccess<O>;
  }

  async prepareRename(args: LspRenameArguments): Promise<LspRenameResult> {
    if (this.renameHandler) return this.renameHandler(args);
    return {
      success: false,
      operation: "rename_symbol",
      error: {
        code: "LSP_RENAME_UNAVAILABLE",
        message: "mock bridge has no rename plan",
      },
    };
  }
}
