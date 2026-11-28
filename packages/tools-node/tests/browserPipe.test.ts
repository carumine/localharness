/**
 * CDP over a pipe: NUL framing in both directions, correlation by id, deadlines,
 * events with their flat session id, and a close that rejects what is pending.
 */

import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { CdpConnection, CdpError, MAX_CDP_MESSAGE_BYTES, waitForEvent } from "../src/browser/cdp/pipe.js";

function pair() {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent: Array<Record<string, unknown>> = [];
  let pending = "";
  input.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    let end = pending.indexOf("\0");
    while (end !== -1) {
      sent.push(JSON.parse(pending.slice(0, end)) as Record<string, unknown>);
      pending = pending.slice(end + 1);
      end = pending.indexOf("\0");
    }
  });
  const cdp = new CdpConnection({ input, output });
  const reply = (message: Record<string, unknown>) => output.write(`${JSON.stringify(message)}\0`);
  return { cdp, sent, reply, output };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("CdpConnection", () => {
  it("frames commands with NUL and correlates answers by id, in any order", async () => {
    const { cdp, sent, reply } = pair();
    const first = cdp.send("Page.navigate", { url: "http://localhost:1/" });
    const second = cdp.send("Runtime.evaluate", { expression: "1" }, { sessionId: "S1" });
    await tick();
    expect(sent).toEqual([
      { id: 1, method: "Page.navigate", params: { url: "http://localhost:1/" } },
      { id: 2, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "S1" },
    ]);
    reply({ id: 2, result: { value: 1 } });
    reply({ id: 1, result: { frameId: "F" } });
    await expect(first).resolves.toEqual({ frameId: "F" });
    await expect(second).resolves.toEqual({ value: 1 });
  });

  it("reassembles a message split across chunks and splits several in one chunk", async () => {
    const { cdp, output } = pair();
    const a = cdp.send("A");
    const b = cdp.send("B");
    const text = `${JSON.stringify({ id: 1, result: { x: "é".repeat(10) } })}\0${JSON.stringify({ id: 2, result: {} })}\0`;
    const bytes = Buffer.from(text, "utf8");
    output.write(bytes.subarray(0, 7));
    output.write(bytes.subarray(7, 30));
    output.write(bytes.subarray(30));
    await expect(a).resolves.toEqual({ x: "é".repeat(10) });
    await expect(b).resolves.toEqual({});
  });

  it("rejects a remote error with the method name", async () => {
    const { cdp, reply } = pair();
    const call = cdp.send("DOM.focus");
    reply({ id: 1, error: { code: -32000, message: "Element is not focusable" } });
    await expect(call).rejects.toMatchObject({ code: "CDP_REMOTE", message: "DOM.focus: Element is not focusable" });
  });

  it("times out a call that gets no answer", async () => {
    const { cdp } = pair();
    await expect(cdp.send("Never", {}, { timeoutMs: 20 })).rejects.toMatchObject({ code: "CDP_TIMEOUT" });
  });

  it("delivers events with their session id and lets a listener go", async () => {
    const { cdp, reply } = pair();
    const seen: Array<[unknown, string | undefined]> = [];
    const off = cdp.on("Network.requestWillBeSent", (params, sessionId) => seen.push([params.requestId, sessionId]));
    reply({ method: "Network.requestWillBeSent", params: { requestId: "r1" }, sessionId: "S" });
    await tick();
    off();
    reply({ method: "Network.requestWillBeSent", params: { requestId: "r2" } });
    await tick();
    expect(seen).toEqual([["r1", "S"]]);
  });

  it("waits for one event with a predicate, or undefined after the deadline", async () => {
    const { cdp, reply } = pair();
    const waited = waitForEvent(cdp, "Page.loadEventFired", 1_000, (_p, s) => s === "S2");
    reply({ method: "Page.loadEventFired", params: { t: 1 }, sessionId: "S1" });
    reply({ method: "Page.loadEventFired", params: { t: 2 }, sessionId: "S2" });
    await expect(waited).resolves.toEqual({ t: 2 });
    await expect(waitForEvent(cdp, "Nothing", 10)).resolves.toBeUndefined();
  });

  it("rejects every pending call when the pipe ends, and every later call", async () => {
    const { cdp, output } = pair();
    const reasons: string[] = [];
    cdp.onClose((reason) => reasons.push(reason));
    const call = cdp.send("Page.reload");
    output.end();
    await expect(call).rejects.toBeInstanceOf(CdpError);
    await expect(call).rejects.toMatchObject({ code: "CDP_CLOSED" });
    await expect(cdp.send("Again")).rejects.toMatchObject({ code: "CDP_CLOSED" });
    expect(cdp.closed).toBe(true);
    expect(reasons).toEqual(["the browser closed the pipe"]);
  });

  it("closes on a message that is not JSON, or larger than the ceiling", async () => {
    const bad = pair();
    const call = bad.cdp.send("X");
    bad.output.write("not json\0");
    await expect(call).rejects.toMatchObject({ code: "CDP_CLOSED" });

    const big = pair();
    const pending = big.cdp.send("Y");
    big.output.write(Buffer.alloc(MAX_CDP_MESSAGE_BYTES + 1, 0x61));
    await expect(pending).rejects.toMatchObject({ code: "CDP_CLOSED" });
  });
});
