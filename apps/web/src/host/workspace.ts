import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, parse, resolve } from "node:path";

/** A bad workspace root, reported before the host opens its listener. */
export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

/**
 * Expand the home shorthand accepted by the CLI and by webHost.workspace.
 * Other relative paths are resolved against the host's working directory.
 */
export function expandWorkspacePath(value: string, home: string = homedir()): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return resolve(home, value.slice(2));
  }
  return value;
}

/**
 * Resolve a project root and reject the roots that would give a remote client
 * access to the whole machine. realpath also makes a symlink and its target
 * identify the same project, and therefore the same chat history.
 */
export async function resolveWorkspaceDirectory(value: string): Promise<string> {
  const expanded = expandWorkspacePath(value);
  const candidate = resolve(expanded);
  let root: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    root = await realpath(candidate);
    info = await stat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkspaceError(`Workspace directory does not exist: ${value}`);
    }
    throw new WorkspaceError(`Cannot access workspace directory ${value}: ${(error as Error).message}`);
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError(`Workspace path is not a directory: ${value}`);
  }
  if (parse(root).root === root) {
    throw new WorkspaceError(`Refusing to use the filesystem root as the workspace: ${root}`);
  }
  try {
    const home = await realpath(homedir());
    if (root === home) {
      throw new WorkspaceError(`Refusing to use the home directory as the workspace: ${root}`);
    }
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    // A home that cannot be resolved is not a reason to reject an otherwise
    // valid project root.
  }
  return root;
}

/**
 * Stable, private chat namespace for one resolved project root.
 *
 * Transcripts of every web host still live in the shared, flat transcripts
 * directory. The root is an identity used by the chat store, not a directory
 * the tools may access: its basename is included in the JSONL suffix. The
 * hash is essential when two projects have the same basename, and resolving
 * symlinks first is what prevents two names for one project from splitting
 * its history.
 */
export function workspaceChatRoot(workspaceRoot: string): string {
  const name = basename(workspaceRoot) || "workspace";
  const hash = createHash("sha256").update(resolve(workspaceRoot)).digest("hex").slice(0, 16);
  // Keep the identity relative and independent of the caller's cwd: the chat
  // store uses its basename, and --resume-last must survive another cwd too.
  return join("web-workspaces", `${name}-${hash}`);
}
