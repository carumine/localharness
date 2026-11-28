import { cp, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(appRoot, "..", "..");
const output = join(appRoot, "dist");

await mkdir(output, { recursive: true });
await Promise.all([
  build({
    entryPoints: [join(appRoot, "src", "main.ts")],
    outfile: join(output, "main.js"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    external: ["electron"],
    sourcemap: true,
    logLevel: "warning",
  }),
  // No preload: the window loads the browser's own page, which asks the main
  // process for nothing.
  build({
    entryPoints: [join(repositoryRoot, "apps", "web", "src", "page", "main.ts")],
    outfile: join(output, "client.js"),
    bundle: true,
    // Workspace packages bundled for the browser from their TypeScript source:
    // ESM, so esbuild can drop what the page does not use.
    conditions: ["source"],
    platform: "browser",
    target: "es2022",
    format: "iife",
    sourcemap: true,
    logLevel: "warning",
  }),
]);
await cp(
  join(repositoryRoot, "apps", "vscode-extension", "media", "icon.png"),
  join(output, "icon.png"),
);
await cp(
  join(repositoryRoot, "packages", "syntax-tree", "dist", "syntax-wasm"),
  join(output, "syntax-wasm"),
  { recursive: true, force: true },
);
await cp(join(repositoryRoot, "LICENSE"), join(output, "LOCALHARNESS-LICENSE"));
await cp(
  join(repositoryRoot, "THIRD_PARTY_NOTICES.md"),
  join(output, "THIRD_PARTY_NOTICES.md"),
);
