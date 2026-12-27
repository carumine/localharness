/**
 * Live diagnostics smoke: three real language servers, driven through the
 * same bridge a session uses for automatic correction.
 *
 * It is a script, not a test in the suite. Run it with `npm run smoke:lsp`,
 * which supplies the prerequisites through Docker.
 */

import { fileURLToPath } from "node:url";
import type { LspBridge, LspDiagnostic } from "@localharness/lsp-bridge";
import { connectLspServers } from "../../packages/tools-node/src/lsp/servers.js";

const WORKSPACE = fileURLToPath(new URL("./workspace/", import.meta.url));

/** The three server configurations used by this smoke. */
const SERVERS = {
  typescript: {
    command: "typescript-language-server",
    args: ["--stdio"],
    extensions: [".ts", ".tsx", ".js", ".jsx"],
  },
  python: { command: "pylsp", args: [], extensions: [".py"] },
  go: { command: "gopls", args: ["serve"], extensions: [".go"] },
};

interface Check {
  name: string;
  run: (bridge: LspBridge) => Promise<void>;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function diagnostics(
  bridge: LspBridge,
  file: string,
): Promise<LspDiagnostic[]> {
  const result = await bridge.execute("get_diagnostics", { file });
  assert(result.success, `diagnostics for ${file} failed: ${result.success ? "" : result.error.message}`);
  assert(result.data.providerState === "available", `no provider answered for ${file}`);
  return result.data.items;
}

/** Each fixture carries a deliberate error only a real analysis finds. */
const checks: Check[] = [
  {
    name: "typescript reports the deliberate type error",
    run: async (bridge) => {
      const items = await diagnostics(bridge, "greeter.ts");
      assert(
        items.some((item) => /not assignable|Argument of type/i.test(item.message)),
        `tsserver said nothing about the bad argument: ${JSON.stringify(items)}`,
      );
    },
  },
  {
    name: "python reports the undefined name",
    run: async (bridge) => {
      const items = await diagnostics(bridge, "shapes.py");
      assert(
        items.some((item) => /undefined name|missing_helper|E0602|F821/i.test(item.message)),
        `pylsp said nothing about the undefined name: ${JSON.stringify(items)}`,
      );
    },
  },
  {
    name: "go reports the deliberate type error",
    run: async (bridge) => {
      const items = await diagnostics(bridge, "counter.go");
      assert(
        items.some((item) => /cannot use|IncompatibleAssign|untyped string/i.test(item.message)),
        `gopls said nothing about the bad argument: ${JSON.stringify(items)}`,
      );
    },
  },
];

async function main(): Promise<void> {
  const runtime = await connectLspServers({ servers: SERVERS }, WORKSPACE, {});
  for (const line of runtime.summaries) process.stdout.write(`[lsp] ${line}\n`);
  if (runtime.failures.length > 0) {
    for (const failure of runtime.failures) {
      process.stderr.write(`[lsp] ${failure.server}: ${failure.reason}\n`);
    }
    await runtime.close();
    process.exitCode = 1;
    return;
  }
  assert(runtime.bridge, "no bridge was built even though every server started");

  let failed = 0;
  for (const check of checks) {
    try {
      await check.run(runtime.bridge);
      process.stdout.write(`  ok    ${check.name}\n`);
    } catch (error) {
      failed += 1;
      process.stdout.write(`  FAIL  ${check.name}\n        ${String(error)}\n`);
    }
  }

  await runtime.close();
  process.stdout.write(`\n${checks.length - failed}/${checks.length} live LSP checks passed\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
