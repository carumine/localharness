/**
 * `localharness storage …` and the unlocking every CLI entry point shares.
 *
 *   storage init        create this device's key; shows the recovery key once
 *   storage status      keyring, profile setting and how many files are encrypted
 *   storage passwd      change the passphrase (the data is not rewritten)
 *   storage rotate      new active key; the old ones keep reading old files
 *   storage export-key  print a key in recovery form, to move it to another device
 *   storage import-key  add a key given in recovery form
 *
 * Passphrases come from the profile's `storage.keyEnv` variable when it is
 * set, otherwise from the terminal without echo. Nothing here prints one.
 */

import { open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LocalHarnessConfig } from "@localharness/core";
import {
  changePassphrase,
  createChatStorage,
  describeKeyring,
  exportKey,
  importKey,
  initKeyring,
  isEncryptedHeaderLine,
  keyringExists,
  loadGlobalConfig,
  memoryDatabasePath,
  migrateStorage,
  rotateKey,
  runsDirectory,
  StorageIntegrityError,
  transcriptsDirectory,
  unlockKeyring,
  type StorageKeys,
} from "@localharness/tools-node";
import type { StorageOptions } from "./options.js";
import type { SecretPrompt } from "./terminal/secret.js";

export interface StorageCommandIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  prompt: SecretPrompt;
  /** Default ~/.localharness/keyring.json; tests point it elsewhere. */
  keyringPath?: string;
}

const ATTEMPTS = 3;

/**
 * The keys a session needs, or undefined: encryption not required, no
 * keyring yet, or no passphrase given. Each case is reported on `stderr`;
 * the caller then runs with a locked store, which writes nothing.
 */
export async function unlockStorage(
  config: LocalHarnessConfig,
  io: Pick<StorageCommandIo, "stderr" | "env" | "keyringPath"> & { prompt?: SecretPrompt },
): Promise<StorageKeys | undefined> {
  if (config.storage?.encryption !== "required") return undefined;
  const path = io.keyringPath;
  if (!(await keyringExists(path))) {
    io.stderr.write(
      "storage: encryption is required but this device has no key yet — run `localharness storage init`; nothing will be written\n",
    );
    return undefined;
  }
  const keyEnv = config.storage.keyEnv;
  const fromEnv = keyEnv !== undefined && (io.env[keyEnv] ?? "") !== "";
  for (let attempt = 1; attempt <= (fromEnv ? 1 : ATTEMPTS); attempt++) {
    try {
      const keys = await unlockKeyring({
        ...(path ? { path } : {}),
        env: io.env,
        ...(keyEnv ? { keyEnv } : {}),
        ...(io.prompt ? { prompt: () => io.prompt!("Storage passphrase: ") } : {}),
      });
      if (keys === undefined) {
        io.stderr.write(
          `storage: no passphrase given${keyEnv ? ` (set ${keyEnv}, or run in a terminal)` : " (run in a terminal, or set storage.keyEnv)"}; nothing will be written\n`,
        );
      }
      return keys;
    } catch (error) {
      if (!(error instanceof StorageIntegrityError) || !/wrong passphrase/u.test(error.message) || fromEnv) {
        io.stderr.write(`storage: ${error instanceof Error ? error.message : String(error)}; nothing will be written\n`);
        return undefined;
      }
      io.stderr.write(`storage: wrong passphrase (${attempt}/${ATTEMPTS})\n`);
    }
  }
  io.stderr.write("storage: not unlocked; nothing will be written\n");
  return undefined;
}

/** True when the file opens an encrypted segment. */
export async function isEncryptedFile(path: string): Promise<boolean> {
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return isEncryptedHeaderLine(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await handle.close();
  }
}

async function passphraseTwice(io: StorageCommandIo, label: string): Promise<string | undefined> {
  const first = await io.prompt(`${label}: `);
  if (first === undefined) return undefined;
  const second = await io.prompt(`${label} (again): `);
  if (first !== second) {
    io.stderr.write("the two passphrases differ\n");
    return undefined;
  }
  return first;
}

async function currentPassphrase(io: StorageCommandIo, config: LocalHarnessConfig): Promise<string | undefined> {
  const keyEnv = config.storage?.keyEnv;
  const fromEnv = keyEnv ? io.env[keyEnv] : undefined;
  if (fromEnv) return fromEnv;
  return io.prompt("Storage passphrase: ");
}

async function countFiles(directory: string): Promise<{ plain: number; encrypted: number }> {
  const names = await readdir(directory).catch(() => [] as string[]);
  let plain = 0;
  let encrypted = 0;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    if (await isEncryptedFile(join(directory, name))) encrypted += 1;
    else plain += 1;
  }
  return { plain, encrypted };
}

export async function runStorageCommand(options: StorageOptions, io: StorageCommandIo): Promise<number> {
  const env = options.profile ? { ...io.env, LOCALHARNESS_PROFILE: options.profile } : io.env;
  const loaded = await loadGlobalConfig(env);
  const config = loaded.config;
  const path = io.keyringPath;
  const pathOption = path ? { path } : {};
  const say = (line: string) => io.stdout.write(`${line}\n`);
  try {
    switch (options.subcommand) {
      case "status": {
        const keyring = await describeKeyring(path);
        say(`profile ${loaded.name}: recording ${config.storage?.recording ?? "on"}, encryption ${config.storage?.encryption ?? "off"}${config.storage?.keyEnv ? `, passphrase from ${config.storage.keyEnv}` : ""}`);
        if (!keyring) say("keyring: none (localharness storage init creates it)");
        else {
          say(`keyring: ${keyring.path} · scrypt N=${keyring.kdf.N} r=${keyring.kdf.r} p=${keyring.kdf.p}`);
          for (const key of keyring.keys) {
            say(`  ${key.kid === keyring.active ? "*" : " "} ${key.kid} created ${key.created}`);
          }
        }
        const chats = await countFiles(transcriptsDirectory());
        const runs = await countFiles(runsDirectory());
        say(`transcripts: ${chats.encrypted} encrypted, ${chats.plain} plain · runs: ${runs.encrypted} encrypted, ${runs.plain} plain`);
        return 0;
      }
      case "init": {
        const keyEnv = config.storage?.keyEnv;
        const passphrase = (keyEnv ? env[keyEnv] : undefined) || (await passphraseTwice(io, "New storage passphrase"));
        if (!passphrase) {
          io.stderr.write("no passphrase: nothing created\n");
          return 1;
        }
        const created = await initKeyring(passphrase, pathOption);
        say(`keyring created: ${created.path} (key ${created.keys.active})`);
        say("");
        say("RECOVERY KEY — shown only now. Keep it in your password manager:");
        say(`  ${created.recoveryKey}`);
        say("Without the passphrase and without this key, encrypted chats cannot be read by anyone.");
        return 0;
      }
      case "passwd": {
        const current = await io.prompt("Current passphrase: ");
        if (!current) return 1;
        const next = await passphraseTwice(io, "New passphrase");
        if (!next) return 1;
        await changePassphrase(current, next, pathOption);
        say("passphrase changed; the encrypted files were not touched");
        return 0;
      }
      case "rotate": {
        const passphrase = await currentPassphrase(io, config);
        if (!passphrase) return 1;
        const keys = await rotateKey(passphrase, pathOption);
        say(`new active key ${keys.active}; ${keys.byKid.size - 1} older key(s) kept for reading`);
        say("Export the new key (storage export-key) to your password manager too.");
        return 0;
      }
      case "export-key": {
        const passphrase = await currentPassphrase(io, config);
        if (!passphrase) return 1;
        const keys = await unlockKeyring({ ...pathOption, prompt: async () => passphrase });
        if (!keys) return 1;
        say(exportKey(keys, options.kid ?? keys.active));
        return 0;
      }
      case "import-key": {
        const recovery = await io.prompt("Recovery key: ");
        if (!recovery) return 1;
        const passphrase = (await keyringExists(path))
          ? await currentPassphrase(io, config)
          : await passphraseTwice(io, "New storage passphrase");
        if (!passphrase) return 1;
        const keys = await importKey(recovery, passphrase, { ...pathOption, activate: options.activate });
        say(`key imported; active key ${keys.active}; ${keys.byKid.size} key(s) in the keyring`);
        return 0;
      }
      case "migrate": {
        const unlockConfig: LocalHarnessConfig = {
          ...config,
          storage: { recording: "on", ...config.storage, encryption: "required" },
        };
        const keys = await unlockStorage(unlockConfig, { stderr: io.stderr, env, prompt: io.prompt, ...(path ? { keyringPath: path } : {}) });
        if (!keys) return 1;
        const report = await migrateStorage({
          root: dirname(transcriptsDirectory()),
          ...(config.memory ? { memoryPath: memoryDatabasePath(config.memory, env) } : {}),
          keys,
          dryRun: options.dryRun,
          deletePlain: options.deletePlain,
        });
        for (const entry of report) {
          say(`${entry.action.padEnd(28)} ${entry.kind.padEnd(10)} ${entry.path}${entry.detail ? ` · ${entry.detail}` : ""}`);
        }
        const failed = report.filter((entry) => entry.action === "failed" || entry.action.startsWith("changed")).length;
        say(
          `${report.length} item(s)${options.dryRun ? " (dry run: nothing changed)" : ""}; ${failed} to look at` +
            (options.deletePlain || options.dryRun ? "" : "; plain originals kept (--delete-plain removes them once verified)"),
        );
        return failed === 0 ? 0 : 1;
      }
    }
  } catch (error) {
    io.stderr.write(`storage ${options.subcommand}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * The plain JSONL text of one chat or run file, decrypting it with this
 * device's key when it is encrypted. A number is the exit code of a failure
 * already reported on stderr: 2 unreadable or locked, 1 undecodable.
 */
export async function readPlainRecord(
  input: string,
  io: Pick<StorageCommandIo, "stdout" | "stderr" | "env" | "keyringPath"> & { prompt?: SecretPrompt },
): Promise<string | number> {
  const { readFile } = await import("node:fs/promises");
  let text: string;
  try {
    text = await readFile(input, "utf8");
  } catch (error) {
    io.stderr.write(`cannot read ${input}: ${String(error)}\n`);
    return 2;
  }
  if (!isEncryptedHeaderLine(text)) return text;
  const loaded = await loadGlobalConfig(io.env);
  const config: LocalHarnessConfig = {
    ...loaded.config,
    storage: { recording: "on", ...loaded.config.storage, encryption: "required" },
  };
  const keys = await unlockStorage(config, io);
  if (!keys) return 2;
  const purpose = (JSON.parse(text.slice(0, text.indexOf("\n"))) as { purpose?: string }).purpose;
  const storage = createChatStorage({ encryption: "required", keys });
  try {
    if (purpose === "run") return await storage.readRunText(input);
    return (await storage.readEvents(input)).map((event) => `${JSON.stringify(event)}\n`).join("");
  } catch (error) {
    io.stderr.write(`cannot decrypt ${input}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * `transcript export --input <file>`: an encrypted chat or run file, back to
 * plain JSONL on stdout. Reading a plain file prints it unchanged.
 */
export async function runTranscriptExport(
  input: string,
  io: Pick<StorageCommandIo, "stdout" | "stderr" | "env" | "keyringPath"> & { prompt?: SecretPrompt },
): Promise<number> {
  const text = await readPlainRecord(input, io);
  if (typeof text === "number") return text;
  io.stdout.write(text);
  return 0;
}
