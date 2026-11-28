/**
 * Background processes — the missing third of the terminal surface. A dev
 * server or a watcher cannot live inside run_command's one-shot timeout:
 * these tools start a process that keeps running between turns, page through
 * its bounded output, and stop it with a verified kill.
 *
 * The manager is HOST-owned (like the MCP runtime): processes survive chat
 * switches in the extension and die with the session in the CLI, never
 * orphaned — closeAll() reuses the same taskkill-tree discipline as
 * run_command. Output is captured in drop-oldest ring buffers with absolute
 * cursors, so a chatty server can neither exhaust host memory nor silently
 * lose the fact that output was dropped.
 *
 * Reading is not enough to WATCH a long run. read_process_output is a poll:
 * observing a test suite through it means burning one tool call (and one
 * loop-budget slot) per guess about when something interesting happened.
 * await_process_output closes that gap — it blocks inside a single call until
 * the host OBSERVES one of four things: the awaited text appeared, the process
 * exited, the output went quiet, or the wait ran out. The reason is always
 * reported, and an expectation that never came true fails the call: a wait
 * that gave up is never dressed up as a wait that succeeded.
 *
 * The parts live in ./process/: bounded capture (ringLog), the process
 * registry (manager), the blocking watch (watch) and the adapters (tools).
 */

export { RingLog } from "./process/ringLog.js";
export {
  BackgroundProcessManager,
  type BackgroundProcessOptions,
  type ProcessOutputEvent,
} from "./process/manager.js";
export type { AwaitReason } from "./process/watch.js";
export { createBackgroundProcessTools } from "./process/tools.js";
