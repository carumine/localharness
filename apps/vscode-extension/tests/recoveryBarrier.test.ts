/**
 * The activation barrier: no session with authority over the workspace may
 * start before crash recovery has finished, a slow recovery cannot be
 * overtaken, and a failed recovery is reported — not swallowed — without
 * blocking activation.
 */

import { describe, expect, it } from "vitest";
import { runWorkspaceRecovery } from "../src/recoveryBarrier.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("the workspace recovery barrier", () => {
  it("starts the session only after recovery has finished", async () => {
    const events: string[] = [];
    const barrier = runWorkspaceRecovery(
      [{ name: "proj", fsPath: "/ws/proj" }],
      async () => {
        await delay(10);
        events.push("recovery-end");
        return undefined;
      },
      { info: () => {}, error: () => {} },
    );

    // The session side does exactly what the gated provider does: await the
    // barrier before it creates anything.
    const session = barrier.then(() => events.push("session-start"));
    expect(events).toEqual([]);
    await session;
    expect(events).toEqual(["recovery-end", "session-start"]);
  });

  it("cannot be overtaken by a session while recovery is slow", async () => {
    let recoveryEndedAt = 0;
    let sessionStartedAt = 0;
    const barrier = runWorkspaceRecovery(
      [{ name: "proj", fsPath: "/ws/proj" }],
      async () => {
        await delay(40);
        recoveryEndedAt = Date.now();
        return undefined;
      },
      { info: () => {}, error: () => {} },
    );

    await barrier.then(() => {
      sessionStartedAt = Date.now();
    });
    expect(recoveryEndedAt).toBeGreaterThan(0);
    expect(sessionStartedAt).toBeGreaterThanOrEqual(recoveryEndedAt);
  });

  it("reports a recovery failure instead of swallowing it", async () => {
    const infos: string[] = [];
    const errors: string[] = [];
    const barrier = runWorkspaceRecovery(
      [{ name: "proj", fsPath: "/ws/proj" }],
      async () => {
        throw new Error("journal directory unreadable");
      },
      {
        info: (message) => infos.push(message),
        error: (message) => errors.push(message),
      },
    );

    // The barrier still resolves: activation and the session proceed, the
    // diagnostic is visible, and the next start tries again.
    await barrier;
    expect(infos).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("proj");
    expect(errors[0]).toContain("journal directory unreadable");
  });

  it("surfaces a successful recovery message and keeps going on success", async () => {
    const infos: string[] = [];
    const errors: string[] = [];
    const seen: string[] = [];
    await runWorkspaceRecovery(
      [
        { name: "one", fsPath: "/ws/one" },
        { name: "two", fsPath: "/ws/two" },
      ],
      async (fsPath) => {
        seen.push(fsPath);
        return fsPath === "/ws/one" ? "Recovered 1 interrupted publication." : undefined;
      },
      {
        info: (message) => infos.push(message),
        error: (message) => errors.push(message),
      },
    );
    expect(seen).toEqual(["/ws/one", "/ws/two"]);
    expect(infos).toEqual(["Recovered 1 interrupted publication."]);
    expect(errors).toEqual([]);
  });
});
