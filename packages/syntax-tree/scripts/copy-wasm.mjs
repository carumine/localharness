import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyVendoredWasm } from "./verify-vendored-wasm.mjs";

const require = createRequire(import.meta.url);
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const destination = join(packageRoot, "dist", "syntax-wasm");
await mkdir(destination, { recursive: true });

// The manifest lives in the compiled package (tsc runs before this script),
// so the shipped asset list cannot drift from what the code declares.
const { SUPPORTED_GRAMMARS, VENDORED_GRAMMARS } = require(
  join(packageRoot, "dist", "index.js"),
);
await verifyVendoredWasm(packageRoot, VENDORED_GRAMMARS);

const grammarSource = (grammar) =>
  VENDORED_GRAMMARS.includes(grammar)
    ? join(packageRoot, "vendor", `tree-sitter-${grammar}.wasm`)
    : require.resolve(`tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`);

const assets = [
  [require.resolve("web-tree-sitter/tree-sitter.wasm"), "web-tree-sitter.wasm"],
  ...SUPPORTED_GRAMMARS.map((grammar) => [
    grammarSource(grammar),
    `tree-sitter-${grammar}.wasm`,
  ]),
];

for (const [source, name] of assets) {
  await copyFile(source, join(destination, name));
}
console.log(`Tree-sitter WASM assets (${assets.length}): ${destination}`);
