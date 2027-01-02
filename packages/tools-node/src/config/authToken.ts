/**
 * The shared token of `--auth-token-file` and `remote.authTokenFile`.
 *
 * Off by default. Without the option the host authenticates nobody, as it
 * always did, and the network is the only boundary. With it, every request —
 * the page, its script, the event stream, every action — must show the token
 * or a session cookie that was only handed out to someone who showed it.
 *
 * The token comes from a file, never from the command line, where `ps` and
 * shell history would keep it, and the file must be private to its owner. It
 * never reaches a log or an error message: what goes wrong is described by the
 * file's path and the rule it breaks, not by its content.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Short enough to type into a phone once, long enough not to be guessed. */
export const MIN_AUTH_TOKEN_CHARS = 24;

export class AuthTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthTokenError";
  }
}

/** Expand the `~` forms accepted in config.yaml, just as the web options do. */
function expandHome(path: string): string {
  const home = homedir();
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

/**
 * Read and check the token file.
 *
 * On POSIX the file must not be readable or writable by group or others: a
 * token any local account can read authenticates any local account. Windows
 * has no mode bits to check, so there the ACL of the profile directory is what
 * protects it. A `~` path is expanded here so both host and editor callers get
 * the same file and the same error path.
 */
export async function readAuthToken(path: string, flag = "--auth-token-file"): Promise<string> {
  const resolvedPath = expandHome(path);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(resolvedPath);
  } catch {
    throw new AuthTokenError(`${flag} ${resolvedPath} cannot be read`);
  }
  if (!info.isFile()) throw new AuthTokenError(`${flag} ${resolvedPath} is not a regular file`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new AuthTokenError(`${flag} ${resolvedPath} is accessible to other users; run chmod 600 on it`);
  }
  let contents: string;
  try {
    contents = await readFile(resolvedPath, "utf8");
  } catch {
    throw new AuthTokenError(`${flag} ${resolvedPath} cannot be read`);
  }
  const token = contents.trim();
  if (token.length < MIN_AUTH_TOKEN_CHARS) {
    throw new AuthTokenError(
      `${flag} ${resolvedPath} must hold at least ${MIN_AUTH_TOKEN_CHARS} characters (for example: openssl rand -base64 32)`,
    );
  }
  if (!/^[\x21-\x7e]+$/u.test(token)) {
    throw new AuthTokenError(`${flag} ${resolvedPath} must hold one line of printable characters, without spaces`);
  }
  return token;
}

/**
 * Constant-time comparison of a presented token with the real one.
 *
 * Both sides are hashed first, so the comparison runs over equal lengths and
 * leaks neither a prefix nor the length of the secret.
 */
export function tokenMatches(candidate: string | undefined, token: string): boolean {
  if (candidate === undefined || candidate === "") return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(token, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** The token of an `Authorization: Bearer <token>` header, if that is what it is. */
export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(header);
  return match?.[1];
}
