#!/usr/bin/env node
/**
 * Public entry for the Tree-sitter cold/warm benchmark (KAT-TS-01).
 * Every cold sample runs in a fresh Node process; stdout carries only the
 * final JSON report while progress goes to stderr.
 * Options: --quick (2 cold samples instead of the measured default of 7).
 */
import { run } from "./tree-sitter-bench/controller.mjs";

run(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`[measure-tree-sitter] ${error.stack ?? String(error)}\n`);
  process.exitCode = 1;
});
