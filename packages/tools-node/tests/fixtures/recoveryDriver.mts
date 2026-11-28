/**
 * The victim process of the crash-recovery tests: it builds a plan, commits
 * it, and kills itself at the point named on the command line. It lives as a
 * file rather than a generated string so that it is bundled from the same
 * sources the suite imports, and so a reader can run it by hand.
 *
 * Usage: node <bundle> <workspace> <plan> <fault-point> <fault-index>
 * The plan is a JSON list of steps, each one of
 *   { "write": path, "content": text }            create or replace a file
 *   { "delete": path }                            remove a file
 *   { "move": path, "to": path, "content": text } move a file, with new content
 * An index of -1 means "the first time this point is reached".
 */

import { relative, resolve } from "node:path";
import { resolveRealWithinWorkspace } from "../../src/common.js";
import { commitMutations } from "../../src/editing/patch/commit.js";
import { readState, type PlannedMutation } from "../../src/editing/patch/plan.js";

type Step =
  | { write: string; content: string }
  | { delete: string }
  | { move: string; to: string; content: string };

const [workspace, plan, point, rawIndex] = process.argv.slice(2);
const wanted = Number(rawIndex);

async function locate(path: string): Promise<{ path: string; absolute: string }> {
  const absolute = await resolveRealWithinWorkspace(workspace!, path);
  return { path: relative(resolve(workspace!), absolute).replaceAll("\\", "/"), absolute };
}

const mutations: PlannedMutation[] = [];
for (const step of JSON.parse(plan!) as Step[]) {
  if ("delete" in step) {
    const file = await locate(step.delete);
    mutations.push({
      operation: { type: "delete", path: file.path },
      sourcePath: file.path,
      sourceAbsolute: file.absolute,
      destinationPath: file.path,
      destinationAbsolute: file.absolute,
    });
  } else if ("move" in step) {
    const from = await locate(step.move);
    const to = await locate(step.to);
    mutations.push({
      operation: { type: "update", path: from.path, moveTo: to.path, chunks: [] },
      sourcePath: from.path,
      sourceAbsolute: from.absolute,
      destinationPath: to.path,
      destinationAbsolute: to.absolute,
      newContent: step.content,
    });
  } else {
    const file = await locate(step.write);
    const exists = (await readState(file.absolute)).kind === "file";
    mutations.push({
      operation: exists
        ? { type: "update", path: file.path, chunks: [] }
        : { type: "add", path: file.path, content: step.content },
      sourcePath: file.path,
      sourceAbsolute: file.absolute,
      destinationPath: file.path,
      destinationAbsolute: file.absolute,
      newContent: step.content,
    });
  }
}

await commitMutations(workspace!, mutations, (reached, index) => {
  if (reached === point && (wanted < 0 || index === wanted)) {
    // SIGKILL, not process.exit: no finally block, no flush, nothing. The
    // point of the exercise is the code that does not get to run.
    process.kill(process.pid, "SIGKILL");
  }
});
