/**
 * `memory.codeIndex`, and the memory staying on this machine: there is no
 * memory server to point at, each device keeps its own store.
 */

import { describe, expect, it } from "vitest";
import { validateConfig } from "../src/config.js";

const memory = (body: Record<string, unknown>) => validateConfig({ memory: { enabled: true, ...body } }).memory;

describe("memory.codeIndex", () => {
  it("is off unless asked", () => {
    expect(memory({})?.codeIndex).toBeUndefined();
    expect(memory({ codeIndex: true })?.codeIndex).toBe(true);
    expect(memory({ codeIndex: false })?.codeIndex).toBeUndefined();
  });
});

describe("memory is local", () => {
  it("refuses a remote store or a shared scope key", () => {
    expect(() => memory({ remote: { apiBase: "http://memory-host:8090" } })).toThrow();
    expect(() => memory({ workspaceKey: "lab" })).toThrow();
  });
});
