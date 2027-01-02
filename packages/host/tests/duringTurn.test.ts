import { describe, expect, it } from "vitest";
import {
  drainDuringTurnMessages,
  parseCompactCommand,
  parseRecordCommand,
  type QueuedChatMessage,
} from "../src/index.js";

const COMMANDS = ["help", "status", "memory", "new", "profile", "compact", "record", "diff"] as const;

function makeQueue(lines: readonly QueuedChatMessage[]) {
  const queued = [...lines];
  return {
    lines: queued,
    drain: () => queued.splice(0),
    prepend: (added: readonly QueuedChatMessage[]) => queued.unshift(...added),
  };
}

const ownCommand = (text: string): boolean =>
  parseRecordCommand(text) !== undefined || parseCompactCommand(text) !== undefined;

describe("during-turn queue", () => {
  it("delivers messages before a command and keeps the barrier in order", async () => {
    const queue = makeQueue([
      { text: "first" },
      { text: "/status" },
      { text: "second" },
      { text: "third" },
    ]);
    const composed: string[] = [];

    const messages = await drainDuringTurnMessages(
      queue,
      COMMANDS,
      ownCommand,
      async ({ text }) => {
        composed.push(text);
        return { text };
      },
    );

    expect(composed).toEqual(["first"]);
    expect(messages).toEqual([{ text: "first" }]);
    expect(queue.lines).toEqual([
      { text: "/status" },
      { text: "second" },
      { text: "third" },
    ]);
  });

  it("treats a double slash as message text", async () => {
    const queue = makeQueue([{ text: "//status" }]);

    const messages = await drainDuringTurnMessages(
      queue,
      COMMANDS,
      ownCommand,
      async ({ text }) => ({ text }),
    );

    expect(messages).toEqual([{ text: "/status" }]);
    expect(queue.lines).toEqual([]);
  });

  it("keeps the record and compact parsers as command barriers", async () => {
    for (const text of ["/record off", "/compact"]) {
      const queue = makeQueue([{ text }, { text: "after" }]);
      const messages = await drainDuringTurnMessages(
        queue,
        COMMANDS,
        ownCommand,
        async ({ text }) => ({ text }),
      );
      expect(messages).toEqual([]);
      expect(queue.lines.map((message) => message.text)).toEqual([text, "after"]);
    }
  });

  it("does not parse a command when images are attached", async () => {
    const queue = makeQueue([{ text: "/status", images: ["data:image/png;base64,AAAA"] }]);

    const messages = await drainDuringTurnMessages(
      queue,
      COMMANDS,
      ownCommand,
      async (message) => message,
    );

    expect(messages).toEqual([{ text: "/status", images: ["data:image/png;base64,AAAA"] }]);
    expect(queue.lines).toEqual([]);
  });

  it("keeps lines typed during asynchronous composition behind the barrier", async () => {
    const queue = makeQueue([{ text: "first" }, { text: "/status" }, { text: "second" }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = drainDuringTurnMessages(
      queue,
      COMMANDS,
      ownCommand,
      async ({ text }) => {
        await gate;
        return { text };
      },
    );
    queue.lines.push({ text: "new message" });
    release();

    await expect(pending).resolves.toEqual([{ text: "first" }]);
    expect(queue.lines.map((message) => message.text)).toEqual([
      "/status",
      "second",
      "new message",
    ]);
  });

  it("keeps a message that cannot be composed, with everything after it", async () => {
    const queue = makeQueue([{ text: "first" }, { text: "broken" }, { text: "last" }]);

    const messages = await drainDuringTurnMessages(
      queue,
      COMMANDS,
      ownCommand,
      async ({ text }) => {
        if (text === "broken") throw new Error("the resource is gone");
        return { text };
      },
    );

    expect(messages).toEqual([{ text: "first" }]);
    expect(queue.lines.map((message) => message.text)).toEqual(["broken", "last"]);
  });
});
