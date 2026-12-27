import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { PersistentPlan, latestPlanFromEvents } from "../src/plan.js";
import { Transcript } from "../src/transcript.js";

const firstPlan = {
  items: [
    { id: "inspect", title: "Inspect the current behavior", status: "done" },
    { id: "change", title: "Implement the change", status: "in_progress" },
    { id: "verify", title: "Run the full test suite", status: "pending" },
  ],
  explanation: "Initial plan",
} as const;

async function execute(plan: PersistentPlan, args: Record<string, unknown>) {
  const tool = plan.tool();
  const raw = await tool.execute(args);
  const verification = raw.error
    ? undefined
    : await tool.verify(args, raw);
  return { raw, verification };
}

describe("PersistentPlan", () => {
  it("persists a complete versioned snapshot and verifies the exact state", async () => {
    const transcript = new Transcript();
    const plan = new PersistentPlan(transcript);
    const { raw, verification } = await execute(plan, firstPlan);

    expect(raw.error).toBeUndefined();
    expect(verification).toMatchObject({ status: "success" });
    expect(plan.snapshot()).toEqual({ revision: 1, ...firstPlan });
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({ type: "plan_updated", revision: 1, ...firstPlan }),
    );
  });

  it("replaces rather than merges snapshots and increments revisions", async () => {
    const plan = new PersistentPlan(new Transcript());
    await execute(plan, firstPlan);
    await execute(plan, {
      items: [{ id: "verify", title: "Run tests", status: "done" }],
      explanation: "Only the surviving step remains",
    });
    expect(plan.snapshot()).toEqual({
      revision: 2,
      items: [{ id: "verify", title: "Run tests", status: "done" }],
      explanation: "Only the surviving step remains",
    });
  });

  it("has no reminder before the first plan is written", () => {
    const plan = new PersistentPlan(new Transcript());
    expect(plan.reminder()).toBeUndefined();
  });

  it("clears an obsolete plan with an empty snapshot", async () => {
    const plan = new PersistentPlan(new Transcript());
    await execute(plan, firstPlan);
    const result = await execute(plan, { items: [] });
    expect(result.verification?.details).toContain("cleared");
    expect(plan.snapshot()).toEqual({ revision: 2, items: [] });
    expect(plan.reminder()).toBe(
      "[Host plan revision 2 is empty; previous plan reminders no longer apply.]",
    );
  });

  it("renders a bounded host reminder with every current status", async () => {
    const plan = new PersistentPlan(new Transcript());
    await execute(plan, firstPlan);
    expect(plan.reminder()).toBe(
      [
        "[Host plan revision 1; update it with update_plan only after verified progress. Never resubmit unchanged items.]",
        "- [done] inspect: Inspect the current behavior",
        "- [in_progress] change: Implement the change",
        "- [pending] verify: Run the full test suite",
      ].join("\n"),
    );
  });

  it("rejects an unchanged plan without creating a fake revision", async () => {
    const transcript = new Transcript();
    const plan = new PersistentPlan(transcript);
    await execute(plan, firstPlan);

    const duplicate = await execute(plan, {
      ...firstPlan,
      explanation: "Different prose is not progress",
    });

    expect(duplicate.raw.error).toMatchObject({ code: "PLAN_UNCHANGED" });
    expect(duplicate.raw.error?.message).toContain("Do not repeat update_plan");
    expect(plan.snapshot()).toEqual({ revision: 1, ...firstPlan });
    expect(
      transcript.all().filter((event) => event.type === "plan_updated"),
    ).toHaveLength(1);
  });

  it("rejects non-array and oversized item collections atomically", async () => {
    const transcript = new Transcript();
    const plan = new PersistentPlan(transcript);
    expect((await execute(plan, { items: "no" })).raw.error?.code).toBe("INVALID_PLAN");
    expect(
      (
        await execute(plan, {
          items: Array.from({ length: 21 }, (_, index) => ({
            id: `s${index}`,
            title: `Step ${index}`,
            status: "pending",
          })),
        })
      ).raw.error?.message,
    ).toContain("at most 20");
    expect(plan.snapshot()).toEqual({ revision: 0, items: [] });
    expect(transcript.all()).toEqual([]);
  });

  it("rejects duplicate or malformed ids", async () => {
    const plan = new PersistentPlan(new Transcript());
    const duplicate = await execute(plan, {
      items: [
        { id: "same", title: "One", status: "pending" },
        { id: "same", title: "Two", status: "pending" },
      ],
    });
    expect(duplicate.raw.error?.message).toContain("duplicate plan id");
    const malformed = await execute(plan, {
      items: [{ id: "not valid!", title: "One", status: "pending" }],
    });
    expect(malformed.raw.error?.message).toContain("id is invalid");
  });

  it("rejects an empty title", async () => {
    const plan = new PersistentPlan(new Transcript());
    for (const title of ["", "   ", 7]) {
      const result = await execute(plan, {
        items: [{ id: "s1", title, status: "pending" }],
      });
      expect(result.raw.error?.code).toBe("INVALID_PLAN");
    }
  });

  // 21 of 212 plans in recorded transcripts were refused for
  // a title of 201 to 288 characters: a generation each, to say it shorter.
  it("cuts a long or multi-line title instead of refusing the plan", async () => {
    const transcript = new Transcript();
    const plan = new PersistentPlan(transcript);
    const long = `Wire the inference engine into DrawService ${"and cover every snap kind ".repeat(10)}`;
    const result = await execute(plan, {
      items: [
        { id: "s1", title: long, status: "in_progress" },
        { id: "s2", title: "line one\n  line two", status: "pending" },
        { id: "s3", title: "Already fine", status: "pending" },
      ],
    });

    expect(result.raw.error).toBeUndefined();
    const [first, second, third] = plan.snapshot().items;
    expect(first!.title.length).toBeGreaterThan(190);
    expect(first!.title.length).toBeLessThanOrEqual(200);
    expect(first!.title.endsWith("…")).toBe(true);
    expect(long.startsWith(first!.title.slice(0, -1))).toBe(true);
    expect(second!.title).toBe("line one line two");
    expect(third!.title).toBe("Already fine");
    // The model is told, so the plan it holds matches the one the host keeps.
    expect(result.raw.observations[0]?.message).toContain("2 title(s) were cut to one line of 200 characters");
    expect(plan.reminder()).not.toContain("\n  line two");
    expect((await plan.tool().verify({}, result.raw)).status).toBe("success");
  });

  it("recognises a resubmitted plan after its titles were cut", async () => {
    const plan = new PersistentPlan(new Transcript());
    const items = [{ id: "s1", title: "x".repeat(260), status: "pending" }];
    await execute(plan, { items });

    expect((await execute(plan, { items })).raw.error?.code).toBe("PLAN_UNCHANGED");
  });

  it("rejects invalid states and more than one in-progress item", async () => {
    const plan = new PersistentPlan(new Transcript());
    expect(
      (
        await execute(plan, {
          items: [{ id: "s1", title: "One", status: "blocked" }],
        })
      ).raw.error?.message,
    ).toContain("status is invalid");
    expect(
      (
        await execute(plan, {
          items: [
            { id: "s1", title: "One", status: "in_progress" },
            { id: "s2", title: "Two", status: "in_progress" },
          ],
        })
      ).raw.error?.message,
    ).toContain("at most one");
  });

  it("rejects unknown item keys and unsafe explanations", async () => {
    const plan = new PersistentPlan(new Transcript());
    expect(
      (
        await execute(plan, {
          items: [{ id: "s1", title: "One", status: "pending", percent: 50 }],
        })
      ).raw.error?.message,
    ).toContain("unknown key");
    expect(
      (
        await execute(plan, {
          items: [],
          explanation: "unsafe\nsecond line",
        })
      ).raw.error?.message,
    ).toContain("explanation");
  });

  it("defensively clones initial, returned and event snapshots", async () => {
    const initial = {
      revision: 4,
      items: [{ id: "s1", title: "Original", status: "pending" as const }],
    };
    const transcript = new Transcript();
    const plan = new PersistentPlan(transcript, initial);
    initial.items[0]!.title = "mutated outside";
    const snapshot = plan.snapshot();
    snapshot.items[0]!.title = "mutated return";
    expect(plan.snapshot().items[0]!.title).toBe("Original");

    await execute(plan, { items: [{ id: "s1", title: "Updated", status: "done" }] });
    const event = transcript.all()[0];
    if (event?.type !== "plan_updated") throw new Error("missing plan event");
    expect(event.items).not.toBe(plan.snapshot().items);
  });

  it("restores the highest valid revision and ignores malformed history", () => {
    const events = [
      {
        type: "plan_updated", seq: 0, timestamp: "t", revision: 2,
        items: [{ id: "s1", title: "Older", status: "pending" }],
      },
      {
        type: "plan_updated", seq: 1, timestamp: "t", revision: 1,
        items: [{ id: "s1", title: "Out of order", status: "done" }],
      },
      {
        type: "plan_updated", seq: 2, timestamp: "t", revision: 3,
        items: [{ id: "bad id", title: "Malformed", status: "pending" }],
      },
      {
        type: "plan_updated", seq: 3, timestamp: "t", revision: 4,
        items: [{ id: "s1", title: "Latest", status: "done" }],
      },
    ] as TranscriptEvent[];
    expect(latestPlanFromEvents(events)).toEqual({
      revision: 4,
      items: [{ id: "s1", title: "Latest", status: "done" }],
    });
  });

  it("returns no restored state when history has no valid plan", () => {
    expect(latestPlanFromEvents([])).toBeUndefined();
    expect(
      latestPlanFromEvents([
        {
          type: "plan_updated",
          seq: 0,
          timestamp: "t",
          revision: 0,
          items: [],
        },
      ]),
    ).toBeUndefined();
  });
});
