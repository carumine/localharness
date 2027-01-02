import { describe, expect, it } from "vitest";
import { drainDuringTurnMessages } from "../src/chat/duringTurn.js";

function makeQueue(lines: readonly string[]) {
  const queued = [...lines];
  return {
    lines: queued,
    drain: () => queued.splice(0),
    prepend: (added: readonly string[]) => queued.unshift(...added),
  };
}

describe("drainDuringTurnMessages", () => {
  it("keeps a command and everything after it queued in order", async () => {
    const queue = makeQueue(["first", "/status", "second", "third"]);
    const composed: string[] = [];

    const messages = await drainDuringTurnMessages(queue, async (text) => {
      composed.push(text);
      return { text };
    });

    expect(composed).toEqual(["first"]);
    expect(messages).toEqual([{ text: "first" }]);
    expect(queue.lines).toEqual(["/status", "second", "third"]);
  });

  it("treats a double slash as message text", async () => {
    const queue = makeQueue(["//not a command"]);

    const messages = await drainDuringTurnMessages(queue, async (text) => ({ text }));

    expect(messages).toEqual([{ text: "/not a command" }]);
    expect(queue.lines).toEqual([]);
  });

  it("leaves a line typed during asynchronous composition for the next drain", async () => {
    const queue = makeQueue(["first"]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = drainDuringTurnMessages(queue, async (text) => {
      await gate;
      return { text };
    });
    queue.lines.push("typed while composing");
    release();

    await expect(pending).resolves.toEqual([{ text: "first" }]);
    expect(queue.lines).toEqual(["typed while composing"]);
    const next = await drainDuringTurnMessages(queue, async (text) => ({ text }));
    expect(next).toEqual([{ text: "typed while composing" }]);
  });

  it("prepends a command barrier ahead of lines that arrived during composition", async () => {
    const queue = makeQueue(["first", "/status", "second"]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = drainDuringTurnMessages(queue, async (text) => {
      await gate;
      return { text };
    });
    queue.lines.push("new message");
    release();

    await expect(pending).resolves.toEqual([{ text: "first" }]);
    expect(queue.lines).toEqual(["/status", "second", "new message"]);
  });
});
