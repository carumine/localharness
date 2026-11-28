/**
 * `localharness memory ...`: this machine's memory store from the terminal.
 *
 *   memory import  load Markdown memories with a front matter (Claude Code's
 *                  format) into the profile's memory
 *   memory list    print the index of a workspace
 *   memory index   build or refresh the workspace's code index
 *
 * The profile decides where the store is, like in a session; `--db` names a
 * file directly.
 */

import { dirname, resolve } from "node:path";
import type { MemoryConfig } from "@localharness/core";
import {
  CodeIndex,
  codeIndexPath,
  LocalMemoryBackend,
  MemoryStore,
  httpEmbedder,
  importMemoryDirectory,
  loadGlobalConfig,
  memoryDatabasePath,
  openMemoryBackend,
  workspaceKey,
  type MemoryBackend,
  type StorageKeys,
} from "@localharness/tools-node";
import { CliUsageError, type MemoryOptions } from "./options.js";
import { unlockStorage } from "./storage.js";
import type { SecretPrompt } from "./terminal/secret.js";

export interface MemoryCommandIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  /** Asks the storage passphrase when the profile requires encryption. */
  prompt?: SecretPrompt;
}

/**
 * The keys of an encrypted profile, or undefined for a plain one. An
 * encrypted profile whose key cannot be unlocked stops the command: writing
 * its memory in plain text is exactly what the profile forbids.
 */
async function storageKeysOf(io: MemoryCommandIo, env: NodeJS.ProcessEnv): Promise<StorageKeys | undefined> {
  const loaded = await loadGlobalConfig(env);
  if (loaded.config.storage?.encryption !== "required") return undefined;
  const keys = await unlockStorage(loaded.config, { stderr: io.stderr, env, ...(io.prompt ? { prompt: io.prompt } : {}) });
  if (!keys) throw new CliUsageError(`profile "${loaded.name}" requires encrypted storage and the key is not unlocked`, "memory");
  return keys;
}

export async function runMemoryCommand(options: MemoryOptions, io: MemoryCommandIo): Promise<number> {
  const env = options.profile ? { ...io.env, LOCALHARNESS_PROFILE: options.profile } : io.env;
  switch (options.subcommand) {
    case "import":
      return importDir(options, io, env);
    case "list":
      return list(options, io, env);
    case "index":
      return indexCode(options, io, env);
    default:
      throw new CliUsageError("memory takes import, list or index", "memory");
  }
}

async function memoryConfigOf(env: NodeJS.ProcessEnv): Promise<MemoryConfig> {
  const loaded = await loadGlobalConfig(env);
  if (!loaded.config.memory) {
    throw new CliUsageError(`profile "${loaded.name}" has no memory: section; add one, or pass --db`, "memory");
  }
  return loaded.config.memory;
}

async function dbBackend(db: string): Promise<LocalMemoryBackend> {
  const path = resolve(db);
  return new LocalMemoryBackend(await MemoryStore.open(path), path);
}

async function openForProfile(
  options: MemoryOptions,
  env: NodeJS.ProcessEnv,
  io: MemoryCommandIo,
): Promise<{ backend: MemoryBackend; config?: MemoryConfig }> {
  if (options.db) return { backend: await dbBackend(options.db) };
  const config = await memoryConfigOf(env);
  const keys = await storageKeysOf(io, env);
  return { backend: await openMemoryBackend(config, env, keys ? { keys } : {}), config };
}

async function importDir(options: MemoryOptions, io: MemoryCommandIo, env: NodeJS.ProcessEnv): Promise<number> {
  if (!options.directory) throw new CliUsageError("memory import requires a directory", "memory");
  const { backend, config } = await openForProfile(options, env, io);
  try {
    const workspace = options.global
      ? undefined
      : workspaceKey(options.workspace ?? env.LOCALHARNESS_WORKSPACE ?? process.cwd());
    const report = await importMemoryDirectory(backend, resolve(options.directory), {
      ...(workspace ? { workspace } : {}),
      ...(options.kind ? { defaultKind: options.kind } : {}),
    });
    io.stdout.write(
      `imported into ${backend.location} (${workspace ? "workspace scope" : "global"}): ` +
        `${report.saved.length} saved, ${report.updated.length} updated, ${report.skipped.length} skipped\n`,
    );
    for (const name of report.saved) io.stdout.write(`  + ${name}\n`);
    for (const name of report.updated) io.stdout.write(`  ~ ${name}\n`);
    for (const why of report.skipped) io.stderr.write(`  skipped ${why}\n`);
    return 0;
  } finally {
    backend.close();
  }
}

async function list(options: MemoryOptions, io: MemoryCommandIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { backend, config } = await openForProfile(options, env, io);
  try {
    const workspace = workspaceKey(options.workspace ?? env.LOCALHARNESS_WORKSPACE ?? process.cwd());
    const records = await backend.list(workspace, { limit: 500 });
    io.stdout.write(`${backend.location} · ${records.length} memories (workspace ${workspace} and global)\n`);
    for (const record of records) {
      io.stdout.write(`- [${record.kind}${record.workspace === undefined ? ", global" : ""}] ${record.name}: ${record.description} (${record.updatedAt.slice(0, 10)})\n`);
    }
    return 0;
  } finally {
    backend.close();
  }
}

async function indexCode(options: MemoryOptions, io: MemoryCommandIo, env: NodeJS.ProcessEnv): Promise<number> {
  const config = await memoryConfigOf(env);
  const workspaceRoot = resolve(options.workspace ?? env.LOCALHARNESS_WORKSPACE ?? process.cwd());
  const key = workspaceKey(workspaceRoot);
  const directory = dirname(memoryDatabasePath(config, env));
  const keys = await storageKeysOf(io, env);
  const index = await CodeIndex.open(
    codeIndexPath(directory, key),
    workspaceRoot,
    config.embeddings ? httpEmbedder(config.embeddings, env) : undefined,
    keys ? { keys } : {},
  );
  try {
    const report = await index.refresh();
    const stats = index.stats();
    io.stdout.write(
      `${index.path}\n${workspaceRoot}: ${report.filesSeen} files seen, ${report.filesIndexed} indexed now, ${report.filesRemoved} removed; ` +
        `${stats.files} files and ${stats.chunks} chunks in the index${report.truncated ? " (file budget reached: the top of the tree only)" : ""}; ` +
        `${report.elapsedMs} ms; ${index.semantic ? "semantic + full-text" : "full-text"} search` +
        (config.codeIndex ? "" : "\nnote: memory.codeIndex is not set in this profile, so sessions do not offer codebase_search yet") +
        "\n",
    );
    return 0;
  } finally {
    index.close();
  }
}
