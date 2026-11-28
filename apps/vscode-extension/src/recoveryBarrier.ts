/**
 * Crash recovery for interrupted patch publications, run once at activation
 * and turned into a barrier: no chat session may gain authority over the
 * workspace before the repair is finished, however slow it is.
 *
 * A failure never rejects — a failed recovery must cost the user a visible
 * diagnostic, not the whole extension — but it is never swallowed either:
 * the error is reported through the reporter the caller supplies, and the
 * pending journals stay on disk for the next start.
 */

export interface RecoveryFolder {
  name: string;
  fsPath: string;
}

export interface RecoveryReporter {
  info(message: string): void;
  error(message: string): void;
}

/**
 * Recover every folder, one after the other, and resolve when the last one
 * has been attempted. The returned promise is the barrier: awaiting it is
 * what keeps a session from overtaking the repair.
 */
export async function runWorkspaceRecovery(
  folders: readonly RecoveryFolder[],
  recoverFolder: (fsPath: string) => Promise<string | undefined>,
  reporter: RecoveryReporter,
): Promise<void> {
  for (const folder of folders) {
    try {
      const message = await recoverFolder(folder.fsPath);
      if (message !== undefined) reporter.info(message);
    } catch (error) {
      // Nothing was published on our behalf; the journals stay, the next
      // run tries again, and the user is told instead of left wondering.
      reporter.error(
        `LocalHarness: patch recovery failed for "${folder.name}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
