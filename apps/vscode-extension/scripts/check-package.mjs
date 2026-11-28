import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = join(extensionRoot, "..", "..");
const vsce = join(repositoryRoot, "node_modules", "@vscode", "vsce", "vsce");
const listed = execFileSync(
  process.execPath,
  [vsce, "ls", "--no-dependencies"],
  { cwd: extensionRoot, encoding: "utf8" },
)
  .split(/\r?\n/u)
  .map((entry) => entry.trim().replaceAll("\\", "/"))
  .filter(Boolean)
  .sort();

const grammars = [
  "bash", "c", "cpp", "c_sharp", "go", "java", "javascript", "kotlin",
  "lua", "php", "python", "ruby", "rust", "scala", "swift", "tsx",
  "typescript", "zig",
];
const expected = [
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "dist/THIRD_PARTY_NOTICES.md",
  "dist/extension.js",
  "dist/webview.js",
  "dist/syntax-wasm/web-tree-sitter.wasm",
  ...grammars.map((grammar) => `dist/syntax-wasm/tree-sitter-${grammar}.wasm`),
  "media/icon.png",
  "media/icon.svg",
  "package.json",
].sort();

if (JSON.stringify(listed) !== JSON.stringify(expected)) {
  const missing = expected.filter((entry) => !listed.includes(entry));
  const unexpected = listed.filter((entry) => !expected.includes(entry));
  throw new Error(
    `VSIX contents differ from the reviewed allow-list\nmissing: ${missing.join(", ") || "none"}\nunexpected: ${unexpected.join(", ") || "none"}`,
  );
}
console.log(`VSIX contents verified (${listed.length} files)`);
