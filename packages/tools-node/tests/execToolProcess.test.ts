/**
 * The paths of `execToolProcess` that nothing else exercises: what a run
 * declares about the isolation it actually got, and what happens when the spawn
 * refuses synchronously.
 *
 * A refusal that reaches the caller as a crash instead of a result is worse than
 * a bug: it is a security decision arriving in a shape nobody handles. And a
 * declaration that does not match the real isolation is the specific lie this
 * product exists to avoid telling, so it is asserted rather than assumed.
 */

import { describe, expect, it } from "vitest";
import { execToolProcess } from "../src/execution/process/execToolProcess.js";

describe("execToolProcess: what a run declares about its own isolation", () => {
  it("runs host-filtered and says so", async () => {
    // node itself, so the case does not depend on which shell the platform has.
    const result = await execToolProcess(process.execPath, ["-e", "process.exit(7)"], {
      cwd: process.cwd(),
      timeoutMs: 30_000,
      maxOutputChars: 4_000,
    });

    expect(result.exitCode).toBe(7);
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBe(false);
    // There is no operating-system boundary in the product, so no run may claim
    // one: the descriptor is host-filtered, and every field says the same thing.
    expect(result.isolation.level).toBe("host-filtered");
    expect(result.isolation.backend).toBe("none");
    expect(result.isolation.sshPolicy).toBe("blocked");
  });

  it("reports a missing executable as exit -1 rather than throwing", async () => {
    const result = await execToolProcess("localharness-no-such-executable", [], {
      cwd: process.cwd(),
      timeoutMs: 30_000,
      maxOutputChars: 4_000,
    });
    expect(result.exitCode).toBe(-1);
    expect(result.stderr.length).toBeGreaterThan(0);
  });
});
