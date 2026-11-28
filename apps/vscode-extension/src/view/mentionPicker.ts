/**
 * "Mention a project file…" in the composer's "+" menu: a searchable list of
 * the workspace's files (VS Code's own Quick Pick), returned as the same
 * workspace-relative paths the native picker yields, which the webview turns
 * into @ mentions. The VS Code calls are injected so the rules — what is
 * listed, what may come back — are testable without an editor.
 */

import { basename, dirname, isAbsolute, relative } from "node:path";

/** Folders whose files nobody mentions and that would drown the list. */
export const MENTION_EXCLUDE =
  "**/{node_modules,.git,dist,out,build,coverage,target,.venv,__pycache__}/**";

/** Upper bound on the listed files: the Quick Pick stays responsive. */
export const MENTION_MAX_FILES = 5_000;

export interface MentionQuickPickItem {
  label: string;
  description?: string;
  /** Workspace-relative path with forward slashes. */
  path: string;
}

export interface MentionPickerDeps {
  findFiles(exclude: string, maxResults: number): PromiseLike<readonly { fsPath: string }[]>;
  showQuickPick(
    items: MentionQuickPickItem[],
    options: { canPickMany: true; placeHolder: string; matchOnDescription: true },
  ): PromiseLike<readonly MentionQuickPickItem[] | undefined>;
}

/**
 * The workspace-relative form of a picked file, or undefined when it lies
 * outside the workspace (or is the workspace itself). Forward slashes on
 * every platform: the mention is the same on Windows and Linux.
 */
export function workspaceRelativePath(workspaceRoot: string, fsPath: string): string | undefined {
  const path = relative(workspaceRoot, fsPath);
  if (
    path === "" ||
    isAbsolute(path) ||
    path === ".." ||
    path.startsWith("../") ||
    path.startsWith("..\\")
  ) {
    return undefined;
  }
  return path.replaceAll("\\", "/");
}

export function mentionItems(
  workspaceRoot: string,
  files: readonly { fsPath: string }[],
): MentionQuickPickItem[] {
  return files
    .map((file) => workspaceRelativePath(workspaceRoot, file.fsPath))
    .filter((path): path is string => path !== undefined)
    .sort((a, b) => a.localeCompare(b))
    .map((path) => {
      const folder = dirname(path);
      return {
        label: basename(path),
        ...(folder === "." ? {} : { description: folder }),
        path,
      };
    });
}

/** Ask for one or more project files; [] when the user cancels. */
export async function pickMentionPaths(
  workspaceRoot: string,
  deps: MentionPickerDeps,
): Promise<string[]> {
  const files = await deps.findFiles(MENTION_EXCLUDE, MENTION_MAX_FILES);
  const picked = await deps.showQuickPick(mentionItems(workspaceRoot, files), {
    canPickMany: true,
    placeHolder: "Mention project files — type to search, Space to select, Enter to insert",
    matchOnDescription: true,
  });
  return (picked ?? []).map((item) => item.path);
}
