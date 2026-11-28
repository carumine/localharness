import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const extensionRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const destination = join(extensionRoot, "dist", "syntax-wasm");
await mkdir(destination, { recursive: true });
const syntaxPackage = join(extensionRoot, "..", "..", "packages", "syntax-tree");
const repositoryRoot = join(extensionRoot, "..", "..");
const { verifyVendoredWasm } = await import(
  new URL("../../../packages/syntax-tree/scripts/verify-vendored-wasm.mjs", import.meta.url)
);

// The manifest is the built @localharness/syntax-tree package (the root build
// compiles it before this extension), so this copy cannot drift from it.
const { SUPPORTED_GRAMMARS, VENDORED_GRAMMARS } = require(
  join(syntaxPackage, "dist", "index.js"),
);
await verifyVendoredWasm(syntaxPackage, VENDORED_GRAMMARS);

const grammarSource = (grammar) =>
  VENDORED_GRAMMARS.includes(grammar)
    ? join(syntaxPackage, "vendor", `tree-sitter-${grammar}.wasm`)
    : require.resolve(`tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`, {
        paths: [syntaxPackage],
      });

const assets = [
  [
    require.resolve("web-tree-sitter/tree-sitter.wasm", { paths: [syntaxPackage] }),
    "web-tree-sitter.wasm",
  ],
  ...SUPPORTED_GRAMMARS.map((grammar) => [
    grammarSource(grammar),
    `tree-sitter-${grammar}.wasm`,
  ]),
];
for (const [source, name] of assets) await copyFile(source, join(destination, name));
await copyFile(
  join(repositoryRoot, "THIRD_PARTY_NOTICES.md"),
  join(extensionRoot, "dist", "THIRD_PARTY_NOTICES.md"),
);
console.log(`Tree-sitter WASM assets (${assets.length}): ${destination}`);
