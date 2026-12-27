/**
 * Identity and collapse rules for duplicate calls inside one assistant
 * message. The orchestrator tests cover what the host then does with them.
 */

import { describe, expect, it } from "vitest";
import type { ToolCall } from "@localharness/protocol";
import {
  DEFAULT_MAX_TOOL_CALLS_PER_GENERATION,
  dedupeToolCalls,
  limitToolCalls,
  toolCallIdentity,
} from "../src/turn/duplicateCalls.js";

function call(id: string, name: string, rawArguments: string): ToolCall {
  return { id, type: "function", function: { name, arguments: rawArguments } };
}

describe("toolCallIdentity", () => {
  it("ignores property order at every depth", () => {
    expect(toolCallIdentity("read_file", '{"a":1,"b":2}')).toBe(
      toolCallIdentity("read_file", '{"b":2,"a":1}'),
    );
    expect(
      toolCallIdentity("run_command", '{"env":{"x":1,"y":2},"cmd":"ls"}'),
    ).toBe(toolCallIdentity("run_command", '{"cmd":"ls","env":{"y":2,"x":1}}'));
  });

  it("ignores insignificant whitespace", () => {
    expect(toolCallIdentity("read_file", '{ "path" : "a.ts" }')).toBe(
      toolCallIdentity("read_file", '{"path":"a.ts"}'),
    );
  });

  it("treats absent arguments and an empty object as the same call", () => {
    // Both reach the adapters as {}: parseToolArguments maps "" to {}.
    expect(toolCallIdentity("search_text", "")).toBe(
      toolCallIdentity("search_text", "{}"),
    );
  });

  it("keeps array order significant", () => {
    expect(toolCallIdentity("read_files", '{"paths":["a","b"]}')).not.toBe(
      toolCallIdentity("read_files", '{"paths":["b","a"]}'),
    );
  });

  it("separates different tools carrying the same arguments", () => {
    expect(toolCallIdentity("read_file", '{"path":"a.ts"}')).not.toBe(
      toolCallIdentity("delete_file", '{"path":"a.ts"}'),
    );
  });

  it("falls back to verbatim text for arguments it cannot parse", () => {
    expect(toolCallIdentity("read_file", "{oops")).toBe(
      toolCallIdentity("read_file", " {oops "),
    );
    expect(toolCallIdentity("read_file", "{oops")).not.toBe(
      toolCallIdentity("read_file", "{other"),
    );
    // A raw string must never collide with a canonical JSON rendering.
    expect(toolCallIdentity("read_file", "[1,2]")).not.toBe(
      toolCallIdentity("read_file", '{"0":1}'),
    );
  });
});

describe("dedupeToolCalls", () => {
  it("returns the input untouched when nothing repeats", () => {
    const calls = [
      call("c1", "read_file", '{"path":"a.ts"}'),
      call("c2", "read_file", '{"path":"b.ts"}'),
      call("c3", "search_text", "{}"),
    ];
    const deduped = dedupeToolCalls(calls);
    expect(deduped.calls).toBe(calls);
    expect(deduped.report).toBeUndefined();
  });

  it("collapses hundreds of exact copies into the first one", () => {
    const calls = Array.from({ length: 628 }, (_, index) =>
      call(`c${index}`, "search_text", "{}"),
    );
    const deduped = dedupeToolCalls(calls);

    expect(deduped.calls.map((entry) => entry.id)).toEqual(["c0"]);
    expect(deduped.report).toEqual({
      received: 628,
      unique: 1,
      dropped: 627,
      tools: ["search_text"],
    });
  });

  it("keeps the first occurrence of each identity in order", () => {
    const calls = [
      call("c1", "read_file", '{"path":"a.ts"}'),
      call("c2", "search_text", "{}"),
      call("c3", "read_file", '{"path":"a.ts"}'),
      call("c4", "read_file", '{"path":"b.ts"}'),
      call("c5", "search_text", "{}"),
    ];
    const deduped = dedupeToolCalls(calls);

    expect(deduped.calls.map((entry) => entry.id)).toEqual(["c1", "c2", "c4"]);
    expect(deduped.report).toEqual({
      received: 5,
      unique: 3,
      dropped: 2,
      tools: ["read_file", "search_text"],
    });
  });

  it("never collapses the same tool with different arguments", () => {
    const calls = Array.from({ length: 40 }, (_, index) =>
      call(`c${index}`, "read_file", `{"path":"f${index}.ts"}`),
    );
    expect(dedupeToolCalls(calls).calls).toHaveLength(40);
    expect(dedupeToolCalls(calls).report).toBeUndefined();
  });

  it("handles an empty tool_calls array", () => {
    expect(dedupeToolCalls([]).calls).toHaveLength(0);
    expect(dedupeToolCalls([]).report).toBeUndefined();
  });
});

describe("limitToolCalls", () => {
  const distinct = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      call(`c${index}`, "read_file", `{"path":"f${index}.ts"}`),
    );

  it("leaves a response below the limit untouched", () => {
    const calls = distinct(3);
    const limited = limitToolCalls(calls, 16);
    expect(limited.calls).toBe(calls);
    expect(limited.report).toBeUndefined();
  });

  it("leaves a response exactly at the limit untouched", () => {
    const calls = distinct(16);
    const limited = limitToolCalls(calls, 16);
    expect(limited.calls).toBe(calls);
    expect(limited.report).toBeUndefined();
  });

  it("keeps the first N in order and reports the rest", () => {
    const limited = limitToolCalls(distinct(100), 16);

    expect(limited.calls).toHaveLength(16);
    expect(limited.calls.map((entry) => entry.id)).toEqual(
      Array.from({ length: 16 }, (_, index) => `c${index}`),
    );
    expect(limited.report).toEqual({
      receivedUnique: 100,
      kept: 16,
      dropped: 84,
      limit: 16,
      tools: ["read_file"],
    });
  });

  it("names every tool that lost a call, in first-appearance order", () => {
    const calls = [
      call("c1", "read_file", '{"path":"a.ts"}'),
      call("c2", "grep", '{"q":"x"}'),
      call("c3", "run_command", '{"cmd":"ls"}'),
      call("c4", "grep", '{"q":"y"}'),
      call("c5", "read_file", '{"path":"b.ts"}'),
    ];
    expect(limitToolCalls(calls, 2).report).toMatchObject({
      dropped: 3,
      tools: ["run_command", "grep", "read_file"],
    });
  });

  it("defaults to a conservative ceiling", () => {
    expect(DEFAULT_MAX_TOOL_CALLS_PER_GENERATION).toBe(16);
  });

  // The two guards answer different questions and stay separately measurable:
  // a flood of copies must never show up as a truncation.
  it("runs after deduplication, so a flood of copies spends one slot", () => {
    const flood = Array.from({ length: 628 }, (_, index) =>
      call(`c${index}`, "search_text", "{}"),
    );
    const deduped = dedupeToolCalls(flood);

    expect(deduped.report?.dropped).toBe(627);
    expect(limitToolCalls(deduped.calls, 16).report).toBeUndefined();
  });
});
