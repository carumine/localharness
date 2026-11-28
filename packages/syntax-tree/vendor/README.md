# Vendored grammar WASM binaries

## tree-sitter-swift.wasm

- Source: https://github.com/alex-pinkus/tree-sitter-swift (release `0.7.3`)
- Download: https://github.com/alex-pinkus/tree-sitter-swift/releases/download/0.7.3/tree-sitter-swift.wasm
- sha256: `0258a7ef17303a8079ffe0748b3583d59656b5c3e8653fca7b6451b3e6689eb2`
- License: MIT (same as the grammar repository)
- Language ABI: 15

Why vendored instead of `tree-sitter-wasms`: the swift binary shipped by
`tree-sitter-wasms@0.1.13` deterministically kills the host process on
Node 24 ("Fatal process out of memory: Zone" during V8 background tier-up
compilation of the module) even when it is the only grammar loaded. The
official release binary above parses the same sources without triggering
that compiler path. Re-check whenever `tree-sitter-wasms` publishes a new
version, and drop this vendor copy once its swift build stops crashing.

## tree-sitter-lua.wasm

- Source: https://github.com/tree-sitter-grammars/tree-sitter-lua (release `v0.5.0`)
- Download: https://github.com/tree-sitter-grammars/tree-sitter-lua/releases/download/v0.5.0/tree-sitter-lua.wasm
- sha256: `df08a1704e504c70b8dba4a3e6f8e0c99a4fb94e1b1693d2969f53141d09f0d4`
- License: MIT (same as the grammar repository)
- Language ABI: 15

Why vendored: the lua binary in `tree-sitter-wasms@0.1.13` (ABI 13) corrupts
its shared Language state under web-tree-sitter 0.25: the first parse is
correct, then EVERY later parse of scanner-free sources on the same loaded
Language yields bogus ERROR/MISSING nodes. The official ABI-15 build parses
the same corpus clean on repeated use. Note the grammars also differ: this
build exposes `function_declaration` instead of the old
`*_function_definition_statement` node types (DECLARATIONS in src/index.ts
matches the vendored build).
