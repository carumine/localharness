import type { WorkspaceWarning } from "@localharness/protocol";
import { describe, expect, it, vi } from "vitest";
import { Transcript } from "../src/transcript.js";
import { WarningGate } from "../src/turn/warningGate.js";

function warning(id: string): WorkspaceWarning {
  return {
    id,
    kind: "dangling_routes",
    severity: "blocking",
    message: `warning ${id}`,
    paths: [`${id}.ts`],
    subjects: [id],
  };
}

describe("WarningGate", () => {
  it("opens one event per warning identity at the current revision", () => {
    const transcript = new Transcript();
    const gate = new WarningGate({
      transcript,
      recheckWarnings: async (warnings) => warnings.map(({ id }) => id),
    });
    gate.advanceRevision();

    gate.open([warning("w1"), warning("w1")], "c1");

    expect(gate.blocking()).toHaveLength(1);
    expect(transcript.all()).toEqual([
      expect.objectContaining({
        type: "warning_opened",
        callId: "c1",
        revision: 1,
      }),
    ]);
  });

  it("resolves only identities the detector no longer reports", async () => {
    const transcript = new Transcript();
    const gate = new WarningGate({
      transcript,
      recheckWarnings: async () => ["w2"],
    });
    gate.open([warning("w1"), warning("w2")], "c1");

    await gate.recheck();

    expect(gate.blocking().map(({ warning }) => warning.id)).toEqual(["w2"]);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({ type: "warning_resolved", warningId: "w1" }),
    );
  });

  it("resolves nothing when the detector cannot run", async () => {
    const transcript = new Transcript();
    const gate = new WarningGate({
      transcript,
      recheckWarnings: async () => {
        throw new Error("detector unavailable");
      },
    });
    gate.open([warning("w1")], "c1");

    await gate.recheck();

    expect(gate.blocking()).toHaveLength(1);
    expect(
      transcript.all().some((event) => event.type === "warning_resolved"),
    ).toBe(false);
  });

  it("requires every warning to be acknowledged and records each decision", async () => {
    const transcript = new Transcript();
    const acknowledge = vi.fn(async (item: WorkspaceWarning) =>
      item.id === "w1" ? "accepted intentionally" : undefined,
    );
    const gate = new WarningGate({
      transcript,
      recheckWarnings: async (warnings) => warnings.map(({ id }) => id),
      acknowledgeWarning: acknowledge,
    });
    gate.open([warning("w1"), warning("w2")], "c1");

    expect(await gate.acknowledge(gate.blocking())).toBe(false);
    expect(acknowledge).toHaveBeenCalledTimes(2);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "warning_acknowledged",
        warningId: "w1",
        detail: "accepted intentionally",
      }),
    );
    expect(gate.blocking().map(({ warning }) => warning.id)).toEqual(["w2"]);
  });

  it("keeps warnings report-only when no detector recheck exists", () => {
    const transcript = new Transcript();
    const gate = new WarningGate({ transcript });

    gate.open([warning("w1")], "c1");

    expect(gate.blocking()).toEqual([]);
    expect(transcript.all()[0]).toMatchObject({ type: "warning_opened" });
  });
});
