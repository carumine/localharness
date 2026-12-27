import type {
  LspBridge,
  LspOperation,
  LspOperationResult,
  LspToolArguments,
} from "./types.js";

/** Deterministic diagnostics bridge for adapter and orchestrator tests. */
export class MockLspBridge implements LspBridge {
  constructor(
    private readonly handler?: (
      operation: LspOperation,
      args: LspToolArguments,
    ) => LspOperationResult | Promise<LspOperationResult>,
  ) {}

  async execute(
    operation: LspOperation,
    args: LspToolArguments,
  ): Promise<LspOperationResult> {
    if (this.handler) return this.handler(operation, args);
    return {
      success: true,
      operation,
      data: {
        items: [],
        total: 0,
        omittedExternal: 0,
        truncated: false,
      },
    };
  }
}
