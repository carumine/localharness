/**
 * Files whose content is a credential: environment files, keys and keystores,
 * the configuration files that carry a repository or cluster password.
 *
 * One list for every caller. The worker refuses them unconditionally; the
 * main agent read them without asking until `tools.sensitiveFiles` (both
 * found by a security review): a Maven
 * `settings.xml` with the Nexus password, a kubeconfig, a `.env`. Two lists
 * would drift, so the worker, the policy and the text search all ask here.
 *
 * Matched on the path as written, by its last one or two segments: no file is
 * opened. A guard on names cannot stop a model determined to read a file some
 * other way (a script, a copy under another name); it removes the obvious
 * path, and `terminalPolicy: ask` remains the barrier for the rest.
 */

import type { ToolCallRequest } from "@localharness/protocol";

/** Templates of an environment file: shared on purpose, they hold no value. */
const ENV_TEMPLATE = /^\.env\.(example|sample|template)$/iu;

/** `.env`, `.env.local`, `.env.production`, ... */
const ENV_FILE = /^\.env(\..+)?$/iu;

/** Exact file names, compared without regard to case. */
const NAMES: ReadonlySet<string> = new Set([
  // Maven: settings.xml holds the repository (Nexus) credentials, and
  // settings-security.xml the master password that decrypts them.
  "settings.xml",
  "settings-security.xml",
  "kubeconfig",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  // direnv: the exports of a project's environment, values included.
  ".envrc",
]);

/** Keys, certificates with their private key, Java keystores. */
const KEY_EXTENSION = /\.(pem|key|jks|p12|pfx|keystore|truststore|kubeconfig)$/iu;

/** SSH private keys and their public halves, named as ssh-keygen names them. */
const SSH_KEY = /^id_(rsa|dsa|ecdsa|ed25519)(\b|_|\.|$)/iu;

/**
 * A file named for a secret or a credential, when it is configuration or data
 * (`db-credentials.yml`, `k8s/secret.yaml`) rather than code: a
 * `SecretService.java` is source the agent has to read.
 */
const SECRET_NAME = /(secret|credential)/iu;
const DATA_EXTENSION = /(^[^.]*$|\.(ya?ml|json|properties|xml|txt|env|conf|cfg|ini|toml))$/iu;

/** True when the path names a file whose content is a credential. */
export function isSensitivePath(path: string): boolean {
  if (typeof path !== "string") return false;
  const segments = path.trim().replace(/[\\/]+$/u, "").split(/[\\/]+/u);
  const name = segments.at(-1) ?? "";
  if (name === "") return false;
  const parent = segments.at(-2) ?? "";
  if (parent.toLowerCase() === ".kube" && name.toLowerCase() === "config") return true;
  if (ENV_FILE.test(name)) return !ENV_TEMPLATE.test(name);
  const lower = name.toLowerCase();
  if (NAMES.has(lower)) return true;
  if (lower.startsWith("kubeconfig")) return true;
  if (KEY_EXTENSION.test(name)) return true;
  if (SSH_KEY.test(name)) return true;
  return SECRET_NAME.test(name) && DATA_EXTENSION.test(name);
}

/** The path arguments a file tool names, under the names the adapters use. */
export function requestPaths(request: ToolCallRequest): string[] {
  const args = (request.arguments ?? {}) as Record<string, unknown>;
  return [args.path, args.file, args.filePath, args.uri, ...(Array.isArray(args.paths) ? args.paths : [])].filter(
    (p): p is string => typeof p === "string",
  );
}

/**
 * Programs that print, copy or send a file named on their command line. The
 * obvious readers, not every program that can read: `mvn -s settings.xml`
 * uses the file without showing it, and stays allowed.
 */
const READERS: ReadonlySet<string> = new Set([
  "cat", "tac", "less", "more", "most", "head", "tail", "bat", "batcat", "nl", "view", "vi", "vim", "nano",
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "awk", "gawk", "cut", "sort", "uniq", "strings",
  "od", "xxd", "hexdump", "base64", "diff", "cmp", "jq", "yq", "cp", "mv", "ln", "rsync", "scp",
  "tar", "zip", "curl", "wget", "type", "get-content", "gc", "select-string", "sls", "copy-item",
  "findstr", "certutil", "keytool", "openssl",
]);

/** Shell punctuation that separates one command from the next. */
const SEPARATORS = /\|\||&&|[|;&\n\r`]|\$\(/u;

/** Strip quotes, an `@file`/`<file` prefix and an `--option=` head from one word. */
function wordPath(word: string): string {
  let text = word.replace(/^["'()]+|["'()]+$/gu, "");
  text = text.replace(/^--?[A-Za-z][\w-]*=/u, "");
  text = text.replace(/^[@<]+/u, "");
  return text.replace(/^["'()]+|["'()]+$/gu, "");
}

/** Argument zero reduced to a program name: no path, no `.exe`, no case. */
function programName(word: string): string {
  const base = wordPath(word).split(/[\\/]/u).pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/u, "");
}

/**
 * The sensitive file a command line would show, if any: a reader program and a
 * sensitive path in the same command, or a sensitive file fed on standard
 * input (`< .env`). Programs that use such a file without printing it
 * (`mvn -s settings.xml`, `kubectl --kubeconfig ...`) are not readers.
 */
export function sensitiveFileInCommand(commandLine: string): string | undefined {
  if (typeof commandLine !== "string" || commandLine.trim() === "") return undefined;
  for (const segment of commandLine.split(SEPARATORS)) {
    const words = segment.trim().split(/\s+/u).filter((word) => word !== "");
    if (words.length === 0) continue;
    // Input redirection hands the file to whatever program reads stdin.
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index]!;
      const target = word === "<" ? words[index + 1] : word.startsWith("<") ? word.slice(1) : undefined;
      if (target !== undefined && isSensitivePath(wordPath(target))) return wordPath(target);
    }
    const readsFiles = words.some((word) => READERS.has(programName(word)));
    if (!readsFiles) continue;
    const hit = words.map(wordPath).find((word) => word !== "" && isSensitivePath(word));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * The sensitive file a tool call would read, write or show, if any: a path
 * argument for the file tools, the command line for a terminal tool.
 */
export function sensitiveFileInRequest(
  request: ToolCallRequest,
  category: string | undefined,
): string | undefined {
  const named = requestPaths(request).find(isSensitivePath);
  if (named !== undefined) return named;
  if (category === "terminal") {
    const command = (request.arguments as Record<string, unknown> | undefined)?.command;
    if (typeof command === "string") return sensitiveFileInCommand(command);
  }
  return undefined;
}
