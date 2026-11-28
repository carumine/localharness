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
});
