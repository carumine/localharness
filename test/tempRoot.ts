import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * One directory per workspace holding every temporary file its test run creates.
 *
 * Tests call `mkdtemp(join(tmpdir(), "localharness-<something>-"))` in 42 files,
 * each with its own prefix and most without cleanup, so a full run used to
 * scatter dozens of `localharness-*` directories directly in the system temp
 * directory and leave them there. The workspace key is required because npm
 * runs workspace scripts concurrently: a shared root lets one Vitest teardown
 * remove another workspace's live files on Windows.
 */
export function testTempRoot(): string {
  const workspaceKey = createHash("sha256")
    .update(process.cwd())
    .digest("hex")
    .slice(0, 12);
  return join(tmpdir(), `localharness-tests-${workspaceKey}`);
}

/** Creates the root before the workers start, and removes it when they finish. */
export async function setup(): Promise<void> {
  await mkdir(testTempRoot(), { recursive: true });
}

export async function teardown(): Promise<void> {
  // Windows can retain an empty child directory briefly after PowerShell/Git
  // exits (and antivirus indexing extends that window). Keep cleanup strict,
  // but give handle release a bounded 5.5 s linear-backoff window.
  await rm(testTempRoot(), {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}
