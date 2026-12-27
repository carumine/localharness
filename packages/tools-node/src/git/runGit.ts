/**
 * The one way this package starts git: through the process supervisor seam,
 * bounded, and scoped to a single directory it has been told is a work tree.
 * It lives apart from the adapters so the modules that only need to ASK git a
 * question — which repositories a workspace is made of, what a command left
 * behind — do not have to import the tools that are built on the same call.
 */

import { execToolProcess } from "../execution/process/execToolProcess.js";

const GIT_TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface GitOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Shared with internal repository and automatic-commit code.
 *
 * The optional signal is the user's Stop: Node kills the git process when it
 * fires, and the callback then reports a non-zero exit like any other failure.
 * Callers that already checked the signal turn that into CANCELLED rather than
 * into a git error, so a stopped repository query is never read as a broken repo.
 *
 * The optional env is a narrow set of trusted host overrides layered over the
 * filtered inherited environment. Callers must not spread process.env into it:
 * doing so would deliberately re-introduce the credentials removed here.
 */
export async function runGit(
  workspaceRoot: string,
  args: readonly string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<GitOutput> {
  // Through the supervisor seam, like every other tool process. Git is not a
  // safe exception to that: a repository can point `core.fsmonitor`, an
  // external diff or a credential helper at an arbitrary program, so "git"
  // means "whatever this repository has arranged for git to run".
  //
  // `safe.directory` for THIS workspace, and for no other.
  //
  // Git refuses with `detected dubious ownership` when the repository owner
  // does not match the user running the command: without this option every internal
  // query would answer with an error while sitting inside a perfectly valid
  // repository.
  //
  // Git's check exists to stop a repository placed by someone else in a shared
  // directory from running its own hooks. Here the repository is the one the
  // user opened LocalHarness on, so declaring that single directory safe states
  // what we already know; `safe.directory=*` would state something else
  // entirely, and we do not do that.
  //
  // Passed as `-c` on the invocation, not written into a configuration: it
  // leaves no state behind and applies only to the command that carries it.
  //
  // Two more, because what the model can write must not become what git runs.
  // `core.fsmonitor=false`: the hook named there runs on every `git status`,
  // so a repository configuration written by anyone would turn an internal
  // query into a terminal. `safe.bareRepository=explicit`: the file tools
  // refuse `.git`, but a workspace that is not a repository could otherwise be
  // given `HEAD`, `config`, `objects/` and `refs/` and be discovered as a bare
  // repository whose configuration (a `filter.*.clean`, a `core.worktree`) git
  // then obeys. On the command line both outrank whatever the repository's own
  // configuration says (`safe.bareRepository` is not even read from there).
  const safeDirectory = workspaceRoot.replace(/\\/gu, "/");
  const result = await execToolProcess(
    "git",
    [
      "-c",
      `safe.directory=${safeDirectory}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "safe.bareRepository=explicit",
      ...args,
    ],
    {
      cwd: workspaceRoot,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputChars: MAX_BUFFER_BYTES,
      ...(signal ? { signal } : {}),
      ...(env ? { env } : {}),
    },
  );
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
}
