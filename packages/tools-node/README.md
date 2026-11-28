# @localharness/tools-node

Node implementations of the tools and their postcondition verifiers. The
internal structure follows the `analysis`, `chat`, `config`, `editing`,
`execution`, `filesystem`, `git`, `lsp`, `mcp` and `web` domains;
`src/index.ts` is the public API. MCP/LSP fixtures and scripted servers live
only in `tests/fixtures`.

Tests: `npm test -w @localharness/tools-node`. Details in
[ARCHITECTURE.md](../../ARCHITECTURE.md).
