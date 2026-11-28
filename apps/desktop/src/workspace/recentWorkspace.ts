/**
 * The last workspace that actually opened, remembered between launches.
 *
 * A convenience used as the folder picker's default, never as an instruction
 * to leave normal-chat mode at startup. Every read is best-effort and returns
 * `undefined` rather than throwing.
 */
import { readFile, stat, writeFile } from "node:fs/promises";

/** Whether a path exists and is a directory; false for anything else, including an error. */
export async function readableDirectory(path: string | undefined): Promise<boolean> {
  if (!path) return false;
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The remembered workspace, if it is still usable.
 *
 * The stored path is re-checked against the filesystem before being offered:
 * the file records what was opened once, not what exists now, and restoring a
 * workspace that has been deleted would fail later and less clearly.
 */
export async function readRecentWorkspace(path: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    const workspace = (parsed as { workspace?: unknown }).workspace;
    return typeof workspace === "string" && await readableDirectory(workspace)
      ? workspace
      : undefined;
  } catch {
    return undefined;
  }
}

/** Record the workspace that just opened. Called only after a successful open. */
export async function writeRecentWorkspace(path: string, workspace: string): Promise<void> {
  await writeFile(path, `${JSON.stringify({ workspace }, null, 2)}\n`, "utf8");
}
