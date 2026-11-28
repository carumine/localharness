/**
 * Live LSP smoke: three real language servers, driven through the same code
 * path a session uses.
 *
 * What this proves that the unit tests cannot: that `connectLspServers` starts
 * a real server, that the handshake completes, that routing by file extension
 * reaches the right one of the three, and that the answers coming back are the
 * server's own rather than a scripted double. A configured-but-not-installed
 * server is invisible from inside a session when it is not configured — and
 * this is the proof that when they *are* installed,
 * the wiring works end to end.
 *
 * It is a script, not a test in the suite, and that is deliberate. It needs
 * TypeScript, Python and Go present; inside the suite it could only skip, and
 * a skip reads as a pass. Run it with `npm run smoke:lsp`, which supplies the
 * prerequisites through Docker.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
// Straight at the sources, not at the package entry: the entry drags in the
// whole toolset (ripgrep, Tree-sitter grammars) for two functions, and the
// bundle has to stay a single self-contained file.
import { connectLspServers } from "../../packages/tools-node/src/lsp/servers.js";
import { createLspTools } from "../../packages/tools-node/src/lsp/tools.js";
import type { ToolAdapter } from "@localharness/protocol";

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
  run: (tools: Map<string, ToolAdapter>) => Promise<void>;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function call(
  tools: Map<string, ToolAdapter>,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const tool = tools.get(name);
  assert(tool, `tool ${name} was not registered`);
  const raw = await tool.execute(args);
  assert(!raw.error, `${name} failed: ${raw.error?.message}`);
  return raw.observations.map((observation) => observation.message).join("\n");
}

/**
 * Diagnostics are the one answer a server cannot fake cheaply: each fixture
 * carries a deliberate error only a real analysis of that language finds.
 */
const checks: Check[] = [
  {
    name: "typescript reports the deliberate type error",
    run: async (tools) => {
      const text = await call(tools, "get_diagnostics", { file: "greeter.ts" });
      assert(
        /not assignable|Argument of type/i.test(text),
        `tsserver said nothing about the bad argument: ${text}`,
      );
    },
  },
  {
    name: "typescript resolves a definition and its references",
    run: async (tools) => {
      const source = await readFile(`${WORKSPACE}greeter.ts`, "utf8");
      const line = source.split("\n").findIndex((row) => row.includes("greet(name).toUpperCase"));
      const definition = await call(tools, "get_definition", {
        file: "greeter.ts",
        line,
        character: source.split("\n")[line]!.indexOf("greet("),
      });
      assert(
        definition.includes("greeter.ts"),
        `definition did not point back into the file: ${definition}`,
      );
      const references = await call(tools, "get_references", {
        file: "greeter.ts",
        line,
        character: source.split("\n")[line]!.indexOf("greet("),
      });
      assert(
        references.includes("greeter.ts"),
        `references came back empty: ${references}`,
      );
    },
  },
  {
    name: "python reports the undefined name",
    run: async (tools) => {
      const text = await call(tools, "get_diagnostics", { file: "shapes.py" });
      assert(
        /undefined name|missing_helper|E0602|F821/i.test(text),
        `pylsp said nothing about the undefined name: ${text}`,
      );
    },
  },
  {
    name: "python lists the symbols it defines",
    run: async (tools) => {
      const text = await call(tools, "get_symbols", { file: "shapes.py" });
      assert(
        text.includes("area") && text.includes("total"),
        `pylsp did not list the module's functions: ${text}`,
      );
    },
  },
  {
    name: "go reports the deliberate type error",
    run: async (tools) => {
      const text = await call(tools, "get_diagnostics", { file: "counter.go" });
      assert(
        /cannot use|IncompatibleAssign|untyped string/i.test(text),
        `gopls said nothing about the bad argument: ${text}`,
      );
    },
  },
  {
    name: "go answers hover on its own declaration",
    run: async (tools) => {
      const source = await readFile(`${WORKSPACE}counter.go`, "utf8");
      const line = source.split("\n").findIndex((row) => row.startsWith("func Add("));
      const text = await call(tools, "get_hover", {
        file: "counter.go",
        line,
        character: source.split("\n")[line]!.indexOf("Add"),
      });
      assert(
        text.includes("Add"),
        `gopls returned no hover for its own function: ${text}`,
      );
    },
  },
];

async function main(): Promise<void> {
  const runtime = await connectLspServers({ servers: SERVERS }, WORKSPACE, {});
  for (const line of runtime.summaries) process.stdout.write(`[lsp] ${line}\n`);

  // A server that failed to start is the whole point of the exercise: report
  // it as a failure rather than running a shorter smoke and calling it green.
  if (runtime.failures.length > 0) {
    for (const failure of runtime.failures) {
      process.stderr.write(`[lsp] ${failure.server}: ${failure.reason}\n`);
    }
    await runtime.close();
    process.exitCode = 1;
    return;
  }
  assert(runtime.bridge, "no bridge was built even though every server started");

  const tools = new Map(
    createLspTools(WORKSPACE, runtime.bridge, { extended: true }).map((tool) => [
      tool.spec.name,
      tool,
    ]),
  );

  let failed = 0;
  for (const check of checks) {
    try {
      await check.run(tools);
      process.stdout.write(`  ok    ${check.name}\n`);
    } catch (error) {
      failed += 1;
      process.stdout.write(`  FAIL  ${check.name}\n        ${String(error)}\n`);
    }
  }

  await runtime.close();
  process.stdout.write(
    `\n${checks.length - failed}/${checks.length} live LSP checks passed\n`,
  );
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
