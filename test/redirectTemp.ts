import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { testTempRoot } from "./tempRoot.js";

/**
 * Points `os.tmpdir()` and `os.homedir()` at the workspace's temp root, inside
 * every worker.
 *
 * This runs as a vitest `setupFiles` module rather than in `globalSetup`
 * because the latter executes in the runner process: workers would not
 * reliably inherit the change, and it is the workers that call `mkdtemp`.
 *
 * `testTempRoot()` has no module-level path state, so calling it before these
 * variables change cannot nest a root on a later module evaluation.
 */
const root = testTempRoot();

// A worker may start before globalSetup's mkdir is visible, and a test that
// spawns a process inheriting these variables needs the directory to exist.
mkdirSync(root, { recursive: true });

// os.tmpdir() reads TEMP then TMP on Windows, TMPDIR elsewhere. Setting all
// three covers both, and child processes inherit them.
process.env.TEMP = root;
process.env.TMP = root;
process.env.TMPDIR = root;

// The same for the home directory. Journals, transcripts and run contracts
// live under `~/.localharness`, and a test that did not name its own home
// wrote them into the real one: a full run left ~140 empty patch-journal
// buckets and a stream of `chat-storage` transcripts behind, which then
// counted against the user's own retention cap. os.homedir() reads USERPROFILE
// on Windows and HOME elsewhere. A test that sets its own home still wins.
const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
