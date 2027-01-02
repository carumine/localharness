/**
 * Deterministic project-root discovery for on-demand language servers.
 *
 * The function never launches a process or writes to disk. It only resolves
 * paths and probes marker files. A file is never allowed to select a root
 * above the workspace boundary, including when a symbolic link points away
 * from that boundary.
 */

import { existsSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

interface ProjectFamily {
  readonly signals: readonly string[];
}

const JAVA: ProjectFamily = {
  signals: ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
};
const JAVASCRIPT: ProjectFamily = {
  signals: ["tsconfig.json", "jsconfig.json", "package.json"],
};
const PYTHON: ProjectFamily = {
  signals: ["pyproject.toml", "setup.py", "setup.cfg", "pyrightconfig.json"],
};
const GO: ProjectFamily = { signals: ["go.mod"] };
const RUST: ProjectFamily = { signals: ["Cargo.toml"] };
const NATIVE: ProjectFamily = { signals: ["compile_commands.json"] };
const ALL: ProjectFamily = {
  signals: [...new Set([...JAVA.signals, ...JAVASCRIPT.signals, ...PYTHON.signals, ...GO.signals, ...RUST.signals, ...NATIVE.signals])],
};

const FAMILIES: Readonly<Record<string, ProjectFamily>> = {
  ".java": JAVA,
  ".js": JAVASCRIPT,
  ".jsx": JAVASCRIPT,
  ".mjs": JAVASCRIPT,
  ".cjs": JAVASCRIPT,
  ".ts": JAVASCRIPT,
  ".tsx": JAVASCRIPT,
  ".mts": JAVASCRIPT,
  ".cts": JAVASCRIPT,
  ".py": PYTHON,
  ".pyi": PYTHON,
  ".go": GO,
  ".rs": RUST,
  ".c": NATIVE,
  ".h": NATIVE,
  ".cc": NATIVE,
  ".cpp": NATIVE,
  ".cxx": NATIVE,
  ".hpp": NATIVE,
};

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function hasSignal(directory: string, family: ProjectFamily): boolean {
  return family.signals.some((signal) => existsSync(resolve(directory, signal)));
}

/**
 * Return the project root for `file`, bounded by `workspaceRoot`.
 *
 * The nearest marker of the file extension's family wins. While the immediate
 * parent has a marker of that same family, discovery continues upwards so a
 * Maven/Gradle module selects its multi-module parent. With no marker, the
 * nearest `.git` directory between the file and the workspace wins; otherwise
 * the file's own directory is used.
 */
export function projectRootFor(file: string, workspaceRoot: string): string {
  const workspace = resolve(workspaceRoot);
  const lexicalFile = isAbsolute(file) ? resolve(file) : resolve(workspace, file);
  if (!inside(workspace, lexicalFile)) return workspace;
  const realWorkspace = realPath(workspace);
  const realFile = realPath(lexicalFile);
  // A symlink may point outside the workspace. Keep discovery inside the
  // lexical workspace in that case rather than launching with an outside root.
  const bounded = inside(realWorkspace, realFile)
    ? { root: realWorkspace, file: realFile }
    : { root: workspace, file: lexicalFile };
  const extension = extname(bounded.file).toLowerCase();
  const family = FAMILIES[extension] ?? ALL;
  const directories: Array<{ directory: string; signal: boolean; git: boolean }> = [];
  let directory = dirname(bounded.file);
  for (;;) {
    directories.push({
      directory,
      signal: hasSignal(directory, family),
      git: existsSync(resolve(directory, ".git")),
    });
    if (directory === bounded.root) break;
    const parent = dirname(directory);
    // The loop is bounded by the workspace; this guard also covers unusual
    // platform path spellings without ever climbing above the boundary.
    if (parent === directory || !inside(bounded.root, parent)) break;
    directory = parent;
  }

  const firstSignal = directories.findIndex((entry) => entry.signal);
  if (firstSignal !== -1) {
    let selected = directories[firstSignal]!.directory;
    // Directories between the source file and the first marker are irrelevant.
    // Once a marker is found, only its immediate parent may extend the root;
    // a gap without a marker stops the climb (no skipping across modules).
    while (selected !== bounded.root) {
      const parent = dirname(selected);
      if (parent === selected || !inside(bounded.root, parent) || !hasSignal(parent, family)) break;
      selected = parent;
    }
    return selected;
  }
  const git = directories.findIndex((entry) => entry.git);
  return directories[git === -1 ? 0 : git]!.directory;
}
