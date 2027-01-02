import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { QueuedLineInput } from "../src/chat/inputQueue.js";

describe("QueuedLineInput", () => {
  it("preserves every piped line that arrives before the first read", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new QueuedLineInput(input, output);

    input.end("inspect the workspace\n/exit\n");
    await new Promise<void>((resolve) => setImmediate(resolve));

    await expect(reader.read("you> ")).resolves.toBe("inspect the workspace");
    await expect(reader.read("you> ")).resolves.toBe("/exit");
    await expect(reader.read("you> ")).resolves.toBeUndefined();
    expect(output.read()?.toString()).toBe("you> you> you> ");
  });

  it("resolves a pending read as EOF when stdin closes", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new QueuedLineInput(input, output);

    const pending = reader.read("you> ");
    input.end();

    await expect(pending).resolves.toBeUndefined();
  });

  it("queues a non-answer and repeats the confirmation until yes", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new QueuedLineInput(input, output);

    const pending = reader.readFresh("Confirm? ");
    input.write("maybe\nyes\n");

    await expect(pending).resolves.toBe("yes");
    expect(reader.drain()).toEqual(["maybe"]);
    expect(output.read()?.toString()).toBe("Confirm? Confirm? ");
  });

  it("leaves a line queued before the prompt for the conversation", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new QueuedLineInput(input, output);

    input.write("already a message\n");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pending = reader.readFresh("Confirm? ");
    input.write("n\n");

    await expect(pending).resolves.toBe("n");
    expect(reader.drain()).toEqual(["already a message"]);
  });

  it("treats the first line after a partially typed line as a message", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new QueuedLineInput(input, output);

    input.write("already typed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pending = reader.readFresh("Confirm? ");
    input.write(" message\nno\n");

    await expect(pending).resolves.toBe("no");
    expect(reader.drain()).toEqual(["already typed message"]);
    expect(output.read()?.toString()).toBe("Confirm? Confirm? ");
  });

  it("accepts the recording prompt's Italian affirmative answers", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new QueuedLineInput(input, output);

    const pending = reader.readFresh("Record? ", ["y", "yes", "s", "si", "sì"]);
    input.write("SÌ\n");

    await expect(pending).resolves.toBe("SÌ");
  });

  it("does not apply fresh-confirmation filtering to piped reads", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new QueuedLineInput(input, output);

    input.end("maybe\nyes\n");
    await new Promise<void>((resolve) => setImmediate(resolve));

    await expect(reader.read("you> ")).resolves.toBe("maybe");
    await expect(reader.read("you> ")).resolves.toBe("yes");
  });
});
